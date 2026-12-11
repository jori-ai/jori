import SwiftUI
import LocalAuthentication

struct LockScreen: View {
    /// The least time the lock screen stays up after asking for Face ID.
    private static let minimumShown: TimeInterval = 1.6
    @Binding var isUnlocked: Bool
    @Environment(\.scenePhase) private var scenePhase
    @State private var authFailed = false
    @State private var authenticating = false
    /// Bumped whenever the app goes to the background, so an unlock that was
    /// still waiting out `minimumShown` is dropped rather than landing later.
    @State private var attempt = 0

    private var biometryName: String {
        let context = LAContext()
        _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
        switch context.biometryType {
        case .faceID: return "Face ID"
        case .touchID: return "Touch ID"
        case .opticID: return "Optic ID"
        default: return "Passcode"
        }
    }

    private var biometrySymbol: String {
        switch biometryName {
        case "Face ID": return "faceid"
        case "Touch ID": return "touchid"
        case "Optic ID": return "opticid"
        default: return "lock.fill"
        }
    }

    var body: some View {
        // Laid out exactly like the splash (same orb, same name, same
        // places) so the hand-over from one to the other doesn't show; only
        // the Face ID controls are added, below the name.
        ZStack {
            JoriBackdrop()

            // Turns while Face ID runs: the splash opens a cold launch, but
            // coming back to the app opens straight on this.
            SpinningOrb(size: SplashView.markSize)

            Color.clear
                .frame(width: SplashView.markSize, height: SplashView.markSize)
                .overlay(alignment: .bottom) {
                    Text(Install.displayName)
                        .font(JoriTheme.display(44))
                        .fixedSize()
                        .offset(y: 72)
                }

            Group {
                if authenticating {
                    ProgressView()
                        .controlSize(.regular)
                } else if authFailed {
                    // Without this the only way back in was to leave the app
                    // and come back, which re-armed the prompt.
                    Button(action: authenticate) {
                        Label("Unlock with \(biometryName)", systemImage: biometrySymbol)
                            .fontWeight(.semibold)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .foregroundStyle(JoriTheme.iconDeep)
                    }
                    .controlSize(.large)
                    .prominentButtonStyle()
                    .buttonBorderShape(.capsule)
                    .keyboardShortcut(.defaultAction)
                    .transition(.scale(scale: 0.9).combined(with: .opacity))
                }
            }
            .frame(height: 56)
            // Centred under the name: half the orb, the name's drop, a gap
            // and half this row.
            .offset(y: SplashView.markSize / 2 + 72 + 24 + 28)
            .animation(.snappy, value: authenticating)
            .animation(.snappy, value: authFailed)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        // Centred on the whole screen like the splash and the launch image.
        .ignoresSafeArea()
        .foregroundStyle(.white)
        .tint(JoriTheme.eye)
        .environment(\.colorScheme, .dark)
        .sensoryFeedback(.error, trigger: authFailed) { _, failed in failed }
        .onAppear {
            authenticate()
        }
        .onChange(of: scenePhase) { _, newPhase in
            if newPhase == .background { attempt += 1 }
            if newPhase == .active && !isUnlocked && !authenticating {
                authenticate()
            }
        }
    }

    private func authenticate() {
        guard !authenticating else { return }
        authenticating = true

        let context = LAContext()
        var error: NSError?

        let policy: LAPolicy = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error)
            ? .deviceOwnerAuthenticationWithBiometrics
            : .deviceOwnerAuthentication

        let asked = Date()
        let thisAttempt = attempt
        context.evaluatePolicy(policy, localizedReason: "Unlock \(Install.displayName)") { success, _ in
            // Face ID often answers in well under a second; stay a moment
            // longer so the turning globe is seen rather than flashed.
            let wait = success ? max(0, Self.minimumShown - Date().timeIntervalSince(asked)) : 0
            DispatchQueue.main.asyncAfter(deadline: .now() + wait) {
                authenticating = false
                // Went to the background while waiting: stay locked, and
                // offer the unlock button in case the app is already back.
                guard !success || attempt == thisAttempt else {
                    authFailed = true
                    return
                }
                if success {
                    isUnlocked = true
                    authFailed = false
                } else {
                    authFailed = true
                }
            }
        }
    }
}
