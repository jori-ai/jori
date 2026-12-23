//
//  TradeApproval.swift
//  Jori
//
//  Second-factor approval for trades placed by an installation's trading web
//  app (optional: on only when the build sets JORI_TRADE_APPROVAL_URL).
//
//  The trading web app sends an interactive push when a trade is pending. Tapping "Approve" makes this code sign a message with a
//  P-256 key held in this device's Secure Enclave — the private key never leaves
//  the enclave and signing is gated by Face ID. The signature is POSTed back to
//  the web app, which verifies it against the public key registered during
//  pairing and only then places the orders.
//
//  Nothing on the host (where Jori's server and any read-only brokerage key
//  live) can produce this signature, so a compromise there cannot move money.
//
//  Integration (see hooks at the bottom of this file):
//    1. Add this file to the Jori app target.
//    2. Register the notification category at launch.
//    3. Route the approve / deny actions in didReceive.
//

import Foundation
import Security
import LocalAuthentication
import UserNotifications

enum TradeApproval {

    // MARK: - Config

    /// Whether this build has trade approval at all (JORI_TRADE_APPROVAL_URL set).
    static var isEnabled: Bool { Install.tradeApprovalURL != nil }

    /// Base URL of the trading web app (the approval verifier).
    static var baseURL: URL { Install.tradeApprovalURL ?? URL(string: "https://trade-approval.invalid")! }

    /// The trading app's own name for its push kind, category and signing
    /// context (JORI_TRADE_APPROVAL_NAMESPACE; "trade" by default): kind
    /// `<ns>-trade-approval`, category `<NS>_TRADE_APPROVAL`, signed context
    /// `<ns>-approve.v1`. All three must match the trading app.
    private static var namespace: String { Install.tradeApprovalNamespace }

    /// APNs category that marks a trade-approval push (must match the trading
    /// app's approval category). The category has NO action buttons — approval
    /// only happens on the in-app review screen.
    static var category: String { "\(namespace.uppercased())_TRADE_APPROVAL" }

    /// Secure Enclave key tag + where we cache the server-assigned device id.
    private static let keyTag = Install.keyTag("tradeApprovalKey")
    private static let deviceIdKey = Install.key("tradeApproval.deviceId")
    private static let apnsTokenKey = Install.key("apnsDeviceToken") // already set by JoriApp

    // MARK: - Notification category

    /// Register the approval category WITHOUT action buttons. Tapping the
    /// notification (even with incidental Face ID) must never place trades — it
    /// only opens the in-app review screen, where the user sees the itemized
    /// transactions and approves with an explicit, Face-ID-gated button.
    /// Call once at launch, after setting the UNUserNotificationCenter delegate.
    static func registerNotificationCategory() {
        guard isEnabled else { return }
        let cat = UNNotificationCategory(
            identifier: category, actions: [],
            intentIdentifiers: [], options: [])
        let center = UNUserNotificationCenter.current()
        center.getNotificationCategories { existing in
            var merged = existing.filter { $0.identifier != category }
            merged.insert(cat)
            center.setNotificationCategories(merged)
        }
    }

    // MARK: - Parsed push

    struct OrderLine: Identifiable {
        let id = UUID()
        let side: String   // "BUY" | "SELL"
        let ticker: String
        let shares: Int
        let amount: Int
    }

    struct Request: Identifiable {
        var id: String { executionId }
        let executionId: String
        let orderHash: String
        let nonce: String
        let expiresAt: Int
        let summary: String
        let orders: [OrderLine]
        let moreCount: Int
    }

    private static func intify(_ v: Any?) -> Int {
        if let n = v as? Int { return n }
        if let d = v as? Double { return Int(d) }
        if let s = v as? String, let n = Int(s) { return n }
        return 0
    }

    /// Extract a trade-approval request from a push payload, or nil if it isn't one.
    static func parse(_ userInfo: [AnyHashable: Any]) -> Request? {
        guard isEnabled,
              (userInfo["kind"] as? String) == "\(namespace)-trade-approval",
              let executionId = userInfo["executionId"] as? String,
              let orderHash = userInfo["orderHash"] as? String,
              let nonce = userInfo["nonce"] as? String,
              let summary = userInfo["summary"] as? String
        else { return nil }
        // expiresAt may arrive as Int or String depending on APNs encoding.
        let expiresAt: Int
        if let n = userInfo["expiresAt"] as? Int { expiresAt = n }
        else if let s = userInfo["expiresAt"] as? String, let n = Int(s) { expiresAt = n }
        else { return nil }

        var lines: [OrderLine] = []
        if let arr = userInfo["orders"] as? [[String: Any]] {
            for o in arr {
                lines.append(OrderLine(
                    side: (o["side"] as? String) ?? "?",
                    ticker: (o["ticker"] as? String) ?? "?",
                    shares: intify(o["shares"]),
                    amount: intify(o["amount"])))
            }
        }

        return Request(executionId: executionId, orderHash: orderHash, nonce: nonce,
                       expiresAt: expiresAt, summary: summary,
                       orders: lines, moreCount: intify(userInfo["moreCount"]))
    }

    /// The exact byte string the trading app reconstructs and verifies.
    private static func message(for r: Request) -> Data {
        "\(namespace)-approve.v1\n\(r.executionId)\n\(r.orderHash)\n\(r.nonce)\n\(r.expiresAt)"
            .data(using: .utf8)!
    }

    // MARK: - Secure Enclave key

    /// Generate the enclave key if absent. Private-key use requires biometrics
    /// (Face ID) and the key is bound to this device. Returns the private key ref.
    @discardableResult
    private static func ensureKey() throws -> SecKey {
        if let existing = try loadKey() { return existing }

        var acError: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(
            kCFAllocatorDefault,
            kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            [.privateKeyUsage, .biometryCurrentSet],
            &acError
        ) else {
            throw error("access control", acError)
        }

        let attrs: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits as String: 256,
            kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
            kSecPrivateKeyAttrs as String: [
                kSecAttrIsPermanent as String: true,
                kSecAttrApplicationTag as String: keyTag,
                kSecAttrAccessControl as String: access,
            ],
        ]

        var error: Unmanaged<CFError>?
        guard let key = SecKeyCreateRandomKey(attrs as CFDictionary, &error) else {
            throw self.error("key generation", error)
        }
        return key
    }

    private static func loadKey() throws -> SecKey? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: keyTag,
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecReturnRef as String: true,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else {
            throw NSError(domain: "TradeApproval", code: Int(status),
                          userInfo: [NSLocalizedDescriptionKey: "Keychain load failed (\(status))"])
        }
        return (item as! SecKey)
    }

    /// Raw uncompressed P-256 public point (0x04||X||Y), base64 — the format the
    /// server's publicKeyFromRawP256() expects.
    private static func rawPublicKeyBase64(_ privateKey: SecKey) throws -> String {
        guard let pub = SecKeyCopyPublicKey(privateKey) else {
            throw NSError(domain: "TradeApproval", code: -1,
                          userInfo: [NSLocalizedDescriptionKey: "No public key"])
        }
        var error: Unmanaged<CFError>?
        guard let data = SecKeyCopyExternalRepresentation(pub, &error) as Data? else {
            throw self.error("export public key", error)
        }
        return data.base64EncodedString()
    }

    /// Sign with the enclave key. This call presents Face ID (uses the app's
    /// NSFaceIDUsageDescription). Returns an X9.62 DER ECDSA signature, which
    /// matches the server's default dsaEncoding.
    private static func sign(_ data: Data) throws -> Data {
        let key = try ensureKey()
        var error: Unmanaged<CFError>?
        guard let sig = SecKeyCreateSignature(
            key, .ecdsaSignatureMessageX962SHA256, data as CFData, &error
        ) as Data? else {
            throw self.error("sign", error)
        }
        return sig
    }

    /// Thrown when the Touch ID / Face ID prompt was dismissed (Cancel, Esc,
    /// or the system took it away). Nothing was signed, so nothing was placed.
    static let canceled = NSError(domain: "TradeApproval", code: 4990, userInfo: [
        NSLocalizedDescriptionKey: "\(biometryName) was canceled, so nothing was signed or placed."
    ])

    static var biometryName: String {
        #if os(macOS)
        return "Touch ID"
        #else
        return "Face ID"
        #endif
    }

    private static func error(_ what: String, _ e: Unmanaged<CFError>?) -> Error {
        let underlying = e?.takeRetainedValue()
        if let ns = underlying.map({ $0 as Error as NSError }),
           ns.domain == LAErrorDomain,
           [LAError.userCancel.rawValue, LAError.systemCancel.rawValue, LAError.appCancel.rawValue].contains(ns.code) {
            return canceled
        }
        return NSError(domain: "TradeApproval", code: -1, userInfo: [
            NSLocalizedDescriptionKey: "\(what) failed: \(underlying.map(String.init(describing:)) ?? "unknown")"
        ])
    }

    // MARK: - Pairing / registration

    static var isRegistered: Bool { UserDefaults.standard.string(forKey: deviceIdKey) != nil }

    /// Enroll this device: generate the enclave key and register its public key
    /// + APNs token with the web app, authorized by a one-time pairing code that
    /// the user copies from the dashboard.
    static func register(pairingCode: String, deviceName: String = UIDeviceName()) async throws {
        let key = try ensureKey()
        let publicKey = try rawPublicKeyBase64(key)
        guard let apnsToken = UserDefaults.standard.string(forKey: apnsTokenKey) else {
            throw NSError(domain: "TradeApproval", code: -1, userInfo: [
                NSLocalizedDescriptionKey: "No APNs token yet — open the app once with notifications enabled."
            ])
        }

        let body: [String: Any] = [
            "pairingCode": pairingCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased(),
            "name": deviceName,
            "publicKey": publicKey,
            "apnsToken": apnsToken,
        ]
        let json = try await post("/api/approval-devices/register", body: body)
        guard let deviceId = json["deviceId"] as? String else {
            throw NSError(domain: "TradeApproval", code: -1,
                          userInfo: [NSLocalizedDescriptionKey: "Registration returned no deviceId"])
        }
        UserDefaults.standard.set(deviceId, forKey: deviceIdKey)
        storeReadToken(json["readToken"] as? String)
    }

    // MARK: - Approve / deny

    /// Approve a pending execution: present Face ID, sign, POST. Throws on any
    /// failure (caller should surface to the user).
    static func approve(_ r: Request) async throws {
        let signature = try sign(message(for: r))
        _ = try await post("/api/orders/approve", body: [
            "executionId": r.executionId,
            "decision": "approve",
            "signature": signature.base64EncodedString(),
        ])
    }

    /// Deny a pending execution (no signature needed; knowledge of the random
    /// executionId is the capability).
    static func deny(_ r: Request) async throws {
        _ = try await post("/api/orders/approve", body: [
            "executionId": r.executionId,
            "decision": "deny",
        ])
    }

    /// Non-throwing wrappers for the notification-action handlers: run the call,
    /// then broadcast a result so the UI can confirm or show the error.
    static func handleApprove(_ r: Request) async {
        do {
            try await approve(r)
            postResult(success: true, message: "Trade approved · \(r.summary)")
        } catch {
            postResult(success: false, message: "Approval failed: \(error.localizedDescription)")
        }
    }

    static func handleDeny(_ r: Request) async {
        do {
            try await deny(r)
            postResult(success: true, message: "Trade denied")
        } catch {
            postResult(success: false, message: "Deny failed: \(error.localizedDescription)")
        }
    }

    private static func postResult(success: Bool, message: String) {
        NotificationCenter.default.post(
            name: .tradeApprovalResult, object: nil,
            userInfo: ["success": success, "message": message])
    }

    // MARK: - Waiting approvals (no push needed)
    //
    // The push is not the only way in (2026-11-06: a push that never reached
    // the phone left a trade waiting with nothing to approve it from). The app
    // asks the trading web app for approvals still waiting — on launch, on
    // foreground, and from Approvals › Pending approvals — and opens each in the
    // same review screen. The read token used here can only LIST them;
    // approving still signs the exact orders with the enclave key (Face ID).

    private static let readTokenService = Install.key("tradeApproval.readToken")

    private static func loadReadToken() -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: readTokenService,
            kSecReturnData as String: true,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private static func storeReadToken(_ token: String?) {
        let base: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: readTokenService,
        ]
        SecItemDelete(base as CFDictionary)
        guard let token, let data = token.data(using: .utf8) else { return }
        var add = base
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(add as CFDictionary, nil)
    }

    /// Sign "<ns>-read.v1\n<deviceId>\n<timestamp>" with the enclave key
    /// (presents Face ID) and trade it for a read token.
    private static func obtainReadToken(deviceId: String) async throws -> String {
        let timestamp = Int(Date().timeIntervalSince1970)
        let signature = try sign("\(namespace)-read.v1\n\(deviceId)\n\(timestamp)".data(using: .utf8)!)
        let json = try await post("/api/approval-devices/read-token", body: [
            "deviceId": deviceId,
            "timestamp": timestamp,
            "signature": signature.base64EncodedString(),
        ])
        guard let token = json["readToken"] as? String else {
            throw NSError(domain: "TradeApproval", code: -1,
                          userInfo: [NSLocalizedDescriptionKey: "No read token returned"])
        }
        storeReadToken(token)
        return token
    }

    /// A device paired before read tokens existed gets its first one without
    /// Face ID, by its id plus its own push token. Nil when the server wants
    /// the signed request instead (403).
    private static func bootstrapReadToken(deviceId: String) async -> String? {
        guard let apnsToken = UserDefaults.standard.string(forKey: apnsTokenKey),
              let json = try? await post("/api/approval-devices/read-token", body: [
                  "deviceId": deviceId,
                  "apnsToken": apnsToken,
              ]),
              let token = json["readToken"] as? String
        else { return nil }
        storeReadToken(token)
        return token
    }

    private static func listPending(deviceId: String, token: String) async throws -> [Request] {
        var body: [String: Any] = ["deviceId": deviceId, "readToken": token]
        // Lets the server replace a stale push token (reinstall, restore).
        if let apnsToken = UserDefaults.standard.string(forKey: apnsTokenKey) { body["apnsToken"] = apnsToken }
        let json = try await post("/api/approval-devices/pending", body: body)
        let entries = json["pending"] as? [[String: Any]] ?? []
        return entries.compactMap { entry in
            parse(Dictionary(uniqueKeysWithValues: entry.map { (AnyHashable($0.key), $0.value) }))
        }
    }

    /// Thrown by fetchPending(interactive: false) when the device has no read
    /// token and couldn't get one silently: the list then needs Face ID once.
    static let needsUnlock = NSError(domain: "TradeApproval", code: 4031, userInfo: [
        NSLocalizedDescriptionKey: "Unlock trade approvals with Face ID once to list them here."
    ])

    /// Approvals waiting for this user, newest first. Needs no Face ID: the
    /// read token comes from pairing or, for an older pairing, silently from
    /// bootstrapReadToken. Only if that is refused does it need the signed
    /// request — interactive: true allows that Face ID prompt; false throws
    /// `needsUnlock` instead.
    static func fetchPending(interactive: Bool) async throws -> [Request] {
        guard isEnabled, let deviceId = UserDefaults.standard.string(forKey: deviceIdKey) else { return [] }
        var token = loadReadToken()
        if token == nil { token = await bootstrapReadToken(deviceId: deviceId) }
        if token == nil {
            guard interactive else { throw needsUnlock }
            token = try await obtainReadToken(deviceId: deviceId)
        }
        do {
            return try await listPending(deviceId: deviceId, token: token!)
        } catch let error as NSError where error.code == 401 {
            // Token replaced or revoked: get a new one, if the user is here for it.
            storeReadToken(nil)
            guard interactive else { throw needsUnlock }
            let fresh = try await obtainReadToken(deviceId: deviceId)
            return try await listPending(deviceId: deviceId, token: fresh)
        }
    }

    // MARK: - Networking

    @discardableResult
    private static func post(_ path: String, body: [String: Any]) async throws -> [String: Any] {
        var req = URLRequest(url: baseURL.appendingPathComponent(path))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, resp) = try await URLSession.shared.data(for: req)
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            // A 409 from /api/orders/approve may carry only {status: "already_executed"}.
            let msg = (json["error"] as? String)
                ?? (json["status"] as? String).map { "Already \($0.replacingOccurrences(of: "already_", with: ""))" }
                ?? "HTTP error"
            let status = (resp as? HTTPURLResponse)?.statusCode ?? -1
            throw NSError(domain: "TradeApproval", code: status, userInfo: [NSLocalizedDescriptionKey: msg])
        }
        return json
    }
}

/// Approvals this app already settled or set aside in this run, so a late
/// push or the "still waiting?" check on foreground never brings one back.
///
/// 2026-12-10: after a trade was approved with Touch ID, the Touch ID panel
/// made the app inactive → active, which started the waiting-approvals check.
/// It read the list while the trade was still pending, and finished after the
/// sheet had closed, so the same (already approved) trade popped up again.
/// Keys are "trade-<id>", "purchase-<id>", "action-<id>".
@MainActor
enum ApprovalMemory {
    /// Approved or denied here: never surface again, hide from lists.
    private static var settled: Set<String> = []
    /// Closed without a decision: don't pop it up again by itself, but keep
    /// it in Approvals › Pending approvals.
    private static var closed: Set<String> = []

    static func settle(_ key: String) { settled.insert(key); closed.remove(key) }
    static func close(_ key: String) { closed.insert(key) }
    static func isSettled(_ key: String) -> Bool { settled.contains(key) }
    /// Whether opening it automatically (push, foreground check) is wrong.
    static func shouldSkipAutoOpen(_ key: String) -> Bool { settled.contains(key) || closed.contains(key) }
}

extension Notification.Name {
    /// Posted when an approval push is tapped without choosing an action — the
    /// app should surface the pending approval (object is a TradeApproval.Request).
    static let openTradeApproval = Notification.Name("openTradeApproval")
    /// Posted after an approve/deny completes; userInfo: ["success": Bool, "message": String].
    static let tradeApprovalResult = Notification.Name("tradeApprovalResult")
}

#if canImport(UIKit)
import UIKit
func UIDeviceName() -> String { UIDevice.current.name }
#else
func UIDeviceName() -> String { Host.current().localizedName ?? "Mac" }
#endif

// Wiring (already applied):
//   - JoriApp.swift (iOS AppDelegate): registerNotificationCategory() at launch;
//     approve/deny routed in userNotificationCenter(_:didReceive:).
//   - ContentView.swift: "Pair Trade Approval" menu item → TradeApprovalPairingView;
//     observer on .tradeApprovalResult shows the outcome.
// No new Info.plist URL scheme is required; reuses the existing push entitlement.
