//
//  DesignSystem.swift
//  Jori
//
//  The app's visual vocabulary, taken from the icon rather than from the stock
//  iMessage palette it used to borrow:
//
//    cobalt  — the hat band. The user's own voice: their bubbles, the tint.
//    staff   — the light at the top of the staff. Reserved for one meaning:
//              "Jori is waiting on you" (open questions, decisions, cards
//              that need Face ID, the thinking indicator). Because nothing
//              else is gold, gold always means "look here".
//    slate   — the hat itself. Jori's voice: the assistant bubble.
//    icon*, eye — the Jori icon's navy background and the mint of its eyes, used
//              only by the opening screens (launch, splash, sign-in, lock)
//              so the app opens on the icon itself.
//
//  Surfaces float on Liquid Glass where the OS has it (iOS 26 / macOS 26) and
//  fall back to system materials on older systems, through `glassSurface`.
//

import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

enum JoriTheme {
    static let cobalt = dynamic(light: 0x2F5BD3, dark: 0x4D7CF2)
    static let staff = dynamic(light: 0xD98E12, dark: 0xF5B63D)
    static let staffWash = dynamic(light: 0xFFF3D9, dark: 0x3A2D11)
    /// Gold dark enough to read as text on `staffWash` and on white.
    static let staffInk = dynamic(light: 0x8F5600, dark: 0xF5B63D)
    static let slate = dynamic(light: 0xEEF0F4, dark: 0x22252B)
    static let slateRaised = dynamic(light: 0xE3E6EC, dark: 0x2E323A)
    static let hairline = dynamic(light: 0xD7DBE3, dark: 0x3A3F49)
    static let confirmed = dynamic(light: 0x1F8F4E, dark: 0x3CCB7A)
    static let confirmedWash = dynamic(light: 0xDDF5E4, dark: 0x163D26)
    static let deny = dynamic(light: 0xD93A33, dark: 0xFF5F57)

    // The Jori icon's own colours, the same in light and dark: the midnight
    // indigo the orb sits on, as a soft diagonal (a touch lighter top-left,
    // deeper bottom-right), and the mint-cyan accent. Only the opening screens
    // (splash, sign-in, lock) use them, so they open on the icon itself.
    static let iconLight = Color(red: 0x1A / 255, green: 0x0A / 255, blue: 0x63 / 255)
    static let iconBlue = Color(red: 0x0B / 255, green: 0x01 / 255, blue: 0x46 / 255)   // = JoriBlue, the launch screen
    static let iconDeep = Color(red: 0x05 / 255, green: 0x00 / 255, blue: 0x2A / 255)
    static let eye = Color(red: 0x2A / 255, green: 0xF2 / 255, blue: 0xD4 / 255)

    static var canvas: Color {
        #if os(macOS)
        Color(nsColor: .textBackgroundColor)
        #else
        Color(UIColor.systemBackground)
        #endif
    }

    static var groupedCanvas: Color {
        #if os(macOS)
        Color(nsColor: .windowBackgroundColor)
        #else
        Color(UIColor.systemGroupedBackground)
        #endif
    }

    static var card: Color {
        #if os(macOS)
        Color(nsColor: .controlBackgroundColor)
        #else
        Color(UIColor.secondarySystemGroupedBackground)
        #endif
    }

    /// The wordmark and the few display moments (sign-in, lock, empty states)
    /// set in New York — the only serif in the app, so it reads as the name. kernel-guard-ok: New York is Apple's system serif typeface
    static func display(_ size: CGFloat, weight: Font.Weight = .semibold) -> Font {
        .system(size: size, weight: weight, design: .serif)
    }

    private static func dynamic(light: UInt32, dark: UInt32) -> Color {
        #if os(macOS)
        Color(nsColor: NSColor(name: nil) { appearance in
            let hex = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
            return NSColor(srgbRed: rgb(hex).0, green: rgb(hex).1, blue: rgb(hex).2, alpha: 1)
        })
        #else
        Color(UIColor { traits in
            let hex = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: rgb(hex).0, green: rgb(hex).1, blue: rgb(hex).2, alpha: 1)
        })
        #endif
    }

    private static func rgb(_ hex: UInt32) -> (CGFloat, CGFloat, CGFloat) {
        (CGFloat((hex >> 16) & 0xFF) / 255, CGFloat((hex >> 8) & 0xFF) / 255, CGFloat(hex & 0xFF) / 255)
    }
}

/// Corner radii, largest for the outermost thing. A bubble holds cards, a card
/// holds rows — each step in is a step smaller, so nesting never looks pinched.
enum Radius {
    static let bubble: CGFloat = 20
    /// The corner where consecutive bubbles from the same sender meet.
    static let joined: CGFloat = 6
    static let card: CGFloat = 16
    static let row: CGFloat = 12
    static let thumb: CGFloat = 8
}

// MARK: - Glass

extension View {
    /// Liquid Glass on iOS 26 / macOS 26, a system material elsewhere.
    @ViewBuilder
    func glassSurface<S: Shape>(in shape: S, tint: Color? = nil, interactive: Bool = false) -> some View {
        if #available(iOS 26.0, macOS 26.0, *) {
            self.glassEffect(GlassRecipe.make(tint: tint, interactive: interactive), in: shape)
        } else {
            self
                .background {
                    shape.fill(.regularMaterial)
                    if let tint { shape.fill(tint.opacity(0.18)) }
                }
                .overlay(shape.stroke(Color.primary.opacity(0.08), lineWidth: 0.5))
        }
    }

    /// The prominent action style: glass on new systems, bordered-prominent
    /// before — both pick up `.tint`.
    @ViewBuilder
    func prominentButtonStyle() -> some View {
        if #available(iOS 26.0, macOS 26.0, *) {
            self.buttonStyle(.glassProminent)
        } else {
            self.buttonStyle(.borderedProminent)
        }
    }

    @ViewBuilder
    func secondaryButtonStyle() -> some View {
        if #available(iOS 26.0, macOS 26.0, *) {
            self.buttonStyle(.glass)
        } else {
            self.buttonStyle(.bordered)
        }
    }
}

@available(iOS 26.0, macOS 26.0, *)
private enum GlassRecipe {
    static func make(tint: Color?, interactive: Bool) -> Glass {
        var glass = Glass.regular
        if let tint { glass = glass.tint(tint) }
        #if os(iOS)
        if interactive { glass = glass.interactive() }
        #endif
        return glass
    }
}

// MARK: - Pressable

/// Rows and cards you can tap: they give under the finger and lift under the
/// pointer, so every tappable surface answers before the action lands.
struct PressableStyle: ButtonStyle {
    var pressedScale: CGFloat = 0.97

    func makeBody(configuration: Configuration) -> some View {
        PressableBody(configuration: configuration, pressedScale: pressedScale)
    }
}

private struct PressableBody: View {
    let configuration: ButtonStyleConfiguration
    let pressedScale: CGFloat
    @State private var hovering = false
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        configuration.label
            .overlay {
                Color.primary
                    .opacity(configuration.isPressed ? 0.08 : (hovering && isEnabled ? 0.04 : 0))
                    .allowsHitTesting(false)
            }
            .scaleEffect(configuration.isPressed && !reduceMotion ? pressedScale : 1)
            .animation(.spring(response: 0.22, dampingFraction: 0.7), value: configuration.isPressed)
            .animation(.easeOut(duration: 0.12), value: hovering)
            .onHover { hovering = $0 }
    }
}

// MARK: - Staff light (thinking indicator)

/// Three dots that take the staff's gold in turn — Jori is working on it.
/// Static under Reduce Motion.
struct StaffLightDots: View {
    var dotSize: CGFloat = 7
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        if reduceMotion {
            dots(at: nil)
        } else {
            TimelineView(.animation(minimumInterval: 1 / 30)) { ctx in
                dots(at: ctx.date.timeIntervalSinceReferenceDate)
            }
        }
    }

    private func dots(at t: TimeInterval?) -> some View {
        HStack(spacing: dotSize * 0.6) {
            ForEach(0..<3, id: \.self) { i in
                let wave = t.map { max(0, sin(($0 * 4.2) - Double(i) * 0.9)) } ?? 0.35
                Circle()
                    .fill(Color.secondary.opacity(0.55))
                    .overlay(Circle().fill(JoriTheme.staff).opacity(wave))
                    .frame(width: dotSize, height: dotSize)
                    .scaleEffect(1 + 0.25 * wave)
                    .offset(y: -2.5 * wave)
            }
        }
        .accessibilityElement()
        .accessibilityLabel("\(Install.displayName) is thinking")
    }
}

// MARK: - Keyboard commands

/// Where the main window can point: a conversation with the team (one role or
/// a group, ConversationID) or Memory, the wiki.
enum Destination: Hashable {
    case conversation(String)
    case memory

    /// A generic name (the screen's own title comes from the team): used for
    /// the Go menu and to file hangs under the screen they happened on.
    var title: String {
        switch self {
        case .conversation(let id):
            if id == ConversationID.coordinator { return "Chat" }
            return ConversationID.isGroup(id) ? "Group" : "Conversation"
        case .memory: return "Memory"
        }
    }

    var symbol: String {
        switch self {
        case .conversation(let id): return ConversationID.isGroup(id) ? "person.3" : "bubble.left.and.bubble.right"
        case .memory: return "book.closed"
        }
    }

    var isConversation: Bool {
        if case .conversation = self { return true }
        return false
    }

    /// The Go menu: the coordinator's conversation and Memory.
    static let all: [Destination] = [.conversation(ConversationID.coordinator), .memory]
}

/// What the menu bar (Mac, and iPad with a keyboard) can ask the focused
/// window to do. ContentView publishes it with `focusedSceneValue`.
struct JoriActions {
    var current: Destination
    var go: (Destination) -> Void
    var jumpToLatest: () -> Void
    var replyToLatest: () -> Void
    var loadOlder: () -> Void
    var attachFile: () -> Void
    var focusComposer: () -> Void
    var memoryBack: () -> Void
    var memoryForward: () -> Void
    var memoryReload: () -> Void
}

/// Holds the window's current actions for the menu bar. One object for the
/// window's lifetime, published with `focusedSceneObject`, so the menu bar
/// re-reads it only when `actions` is reassigned (on navigation), not on
/// every redraw of the window.
@MainActor
final class CommandCenter: ObservableObject {
    @Published var actions: JoriActions?
}

struct JoriCommands: Commands {
    @FocusedObject private var commandCenter: CommandCenter?

    private var actions: JoriActions? { commandCenter?.actions }

    var body: some Commands {
        CommandMenu("Go") {
            ForEach(Array(Destination.all.enumerated()), id: \.offset) { index, destination in
                Button(destination.title) { actions?.go(destination) }
                    .keyboardShortcut(KeyEquivalent(Character("\(index + 1)")), modifiers: .command)
                    .disabled(actions == nil)
            }
        }
        CommandMenu("Conversation") {
            let inChat: Bool = actions?.current.isConversation ?? false
            // ⌘L, not ⌘N: ⌘N is File › New Window.
            Button("New Message") { actions?.focusComposer() }
                .keyboardShortcut("l", modifiers: .command)
                .disabled(!inChat)
            Button("Reply to Latest from \(Install.displayName)") { actions?.replyToLatest() }
                .keyboardShortcut("r", modifiers: .command)
                .disabled(!inChat)
            Button("Attach File…") { actions?.attachFile() }
                .keyboardShortcut("o", modifiers: .command)
                .disabled(!inChat)
            Divider()
            Button("Jump to Latest") { actions?.jumpToLatest() }
                .keyboardShortcut("j", modifiers: .command)
                .disabled(!inChat)
            Button("Load Older Messages") { actions?.loadOlder() }
                .keyboardShortcut("j", modifiers: [.command, .shift])
                .disabled(!inChat)
            Divider()
            let inMemory = actions?.current == .memory
            Button("Back") { actions?.memoryBack() }
                .keyboardShortcut("[", modifiers: .command)
                .disabled(!inMemory)
            Button("Forward") { actions?.memoryForward() }
                .keyboardShortcut("]", modifiers: .command)
                .disabled(!inMemory)
            Button("Reload Wiki") { actions?.memoryReload() }
                .keyboardShortcut("r", modifiers: [.command, .shift])
                .disabled(!inMemory)
        }
    }
}

// MARK: - Jori mark and the opening screens

/// The Jori orb with its warm coral glow behind it — the opening
/// image of the splash, sign-in and lock screens. The glow breathes slowly; it
/// holds still under Reduce Motion.
struct JoriMark: View {
    var size: CGFloat = 132
    /// Turn the orb like a globe, so the light inside it travels round. Only
    /// `SpinningOrb` asks for this; everywhere else, and under Reduce Motion,
    /// the orb is still.
    var turning = false
    /// The orb's coral-amber, matching the app icon.
    private static let glow = Color(red: 0xFF / 255, green: 0x8A / 255, blue: 0x5B / 255)
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var breathe = false

    var body: some View {
        Image("JoriOrb")
            .resizable()
            .scaledToFit()
            .overlay {
                if turning && !reduceMotion {
                    TurningGlobe()
                }
            }
            .frame(width: size, height: size)
            .background {
                // Centred on the orb.
                Circle()
                    .fill(RadialGradient(colors: [Self.glow.opacity(0.34), Self.glow.opacity(0.08), Self.glow.opacity(0)],
                                         center: UnitPoint(x: 0.5, y: 0.5),
                                         startRadius: 0,
                                         endRadius: size * 0.95))
                    .frame(width: size * 2, height: size * 2)
                    .scaleEffect(breathe ? 1.05 : 0.95)
                    .opacity(breathe ? 1 : 0.65)
            }
            .shadow(color: .black.opacity(0.35), radius: size * 0.08, y: size * 0.04)
            .accessibilityHidden(true)
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(.easeInOut(duration: 2.8).repeatForever(autoreverses: true)) {
                    breathe = true
                }
            }
    }
}

/// What turns inside the orb while the glass and its light stay put: three
/// veils of light — amber, coral and lilac — each lying part of the way round
/// the orb at its own height and depth, like the wave in the art. The orb
/// turns about its upright axis, the way a globe does, so each veil slides to
/// the right, narrows as it nears the edge and goes round the back — where it
/// still shows through the glass, dimmer and soft, travelling the other way —
/// before coming in again from the left. Each veil rises and falls along its
/// length and carries a bright crest, lit from the upper left like the art,
/// so there is always an edge to follow across the glass.
///
/// Over that, three touches of light that do not turn: a crisp glint where
/// the lamp reflects, a pale rim where the glass curves away, and a warm
/// patch low on the far side where the light comes out again.
///
/// Laid over the orb art (`JoriOrb`, also the launch image). At first it
/// draws nothing, so it takes over from the still launch image without a
/// jump; the veils and the drawn light fade in while it comes up to speed,
/// and it is plainly turning within half a second because the opening
/// screens are often up only briefly.
private struct TurningGlobe: View {
    /// Seconds per full turn once up to speed.
    private static let period: Double = 4
    /// Seconds to come up to speed from rest.
    private static let rampUp: Double = 0.3
    /// Seconds for the veils and the drawn light to fade in.
    private static let lightUp: Double = 0.4
    @State private var started: Date?
    #if os(iOS)
    @StateObject private var clock = FrameClock()
    #endif

    var body: some View {
        frames
            .allowsHitTesting(false)
            .onAppear {
                if started == nil { started = Self.handOver() }
                Self.onScreen += 1
            }
            .onDisappear {
                Self.onScreen -= 1
                Self.lastGone = Date()
            }
    }

    /// One turn shared by the opening screens: the splash hands over to the
    /// lock screen (or sign-in) with a cross-fade, and a globe that came up
    /// while another was still showing, or just after, carries on from the
    /// same angle rather than starting again from rest.
    @MainActor private static var sharedStart: Date?
    @MainActor private static var onScreen = 0
    @MainActor private static var lastGone: Date?

    @MainActor private static func handOver() -> Date {
        let now = Date()
        if let start = sharedStart,
           onScreen > 0 || lastGone.map({ now.timeIntervalSince($0) < 0.5 }) == true {
            return start
        }
        sharedStart = now
        return now
    }

    #if os(iOS)
    /// On iPhone the globe is on screen at the worst moments for SwiftUI's
    /// own animation timeline: the opening screens are built while the scene is
    /// still in the background (at launch, and when the app locks on leaving)
    /// and is then inactive under the Face ID sheet. A display link of our
    /// own keeps firing whenever the app is on screen, active or not.
    private var frames: some View {
        frame(at: clock.now)
            .onAppear { clock.start() }
            .onDisappear { clock.stop() }
    }
    #else
    private var frames: some View {
        TimelineView(.animation) { ctx in frame(at: ctx.date) }
    }
    #endif

    private func frame(at date: Date) -> some View {
        let elapsed = started.map { date.timeIntervalSince($0) } ?? 0
        let turned = Self.angle(after: elapsed)
        let lit = Self.eased(elapsed / Self.lightUp)
        return Canvas { context, canvasSize in
            Self.draw(in: &context, size: canvasSize, turn: turned, lit: lit)
        }
    }

    /// Radians turned after `t` seconds: speeds up evenly over `rampUp` (no
    /// jolt at the start), then keeps an even pace.
    private static func angle(after t: TimeInterval) -> Double {
        let t = max(0, t)
        let speed = 2 * Double.pi / period
        return t < rampUp ? speed * t * t / (2 * rampUp) : speed * (t - rampUp / 2)
    }

    /// 0 up to 1 as `value` goes from 0 to 1, starting and ending gently.
    private static func eased(_ value: Double) -> Double {
        let v = max(0, min(1, value))
        return v * v * (3 - 2 * v)
    }

    /// The orb's radius as a share of the image's width.
    private static let orbRadius: Double = 0.449
    /// The art's warm cream, its coral, its amber and the lilac of its top.
    private static let cream = Color(red: 0xFF / 255, green: 0xEC / 255, blue: 0xBA / 255)
    private static let coral = Color(red: 0xFF / 255, green: 0x6E / 255, blue: 0x5A / 255)
    private static let amber = Color(red: 0xFF / 255, green: 0xB3 / 255, blue: 0x4D / 255)
    private static let lilac = Color(red: 0xC4 / 255, green: 0x9B / 255, blue: 0xFF / 255)

    // How strongly each thing shows, 0...1.

    /// A veil seen through the glass from behind.
    private static let farVeilOpacity: Double = 0.42
    /// A veil in front, and the bright crest along its top.
    private static let nearVeilOpacity: Double = 0.42
    private static let crestOpacity: Double = 0.7
    private static let glintOpacity: Double = 0.9
    private static let rimOpacity: Double = 0.22
    private static let causticOpacity: Double = 0.2

    /// One veil, in radians on a sphere inside the orb: `lon` 0 faces the
    /// viewer before the orb turns and grows to the viewer's right, `lat`
    /// grows upward.
    private struct Veil {
        /// Where it starts, and how far round the orb it reaches from there.
        var lon: Double
        var span: Double
        /// The height of its middle, and how much it climbs (or, if negative,
        /// drops) from one end to the other.
        var lat: Double
        var tilt: Double
        /// How far it swings above and below that line along the way.
        var swing: Double
        var phase: Double
        /// Half its width at its widest; it tapers to a point at both ends.
        var halfWidth: Double
        /// How far out from the axis it lies, as a share of the orb's radius.
        var depth: Double
        var color: Color
    }

    /// Spread round the orb so that at every moment at least one veil is in
    /// front and one is behind. Each tilts and swings twice along its length,
    /// so its crest crosses the glass as a slanting wave and never as a
    /// single level curve.
    private static let veils: [Veil] = [
        Veil(lon: -2.9, span: 3.6, lat: -0.08, tilt: 0.50, swing: 0.12, phase: 0.6,
             halfWidth: 0.20, depth: 0.86, color: amber),
        Veil(lon: -0.5, span: 3.2, lat: 0.32, tilt: -0.44, swing: 0.10, phase: 2.4,
             halfWidth: 0.17, depth: 0.70, color: coral),
        Veil(lon: 1.9, span: 3.0, lat: 0.54, tilt: 0.30, swing: 0.08, phase: 4.2,
             halfWidth: 0.15, depth: 0.80, color: lilac),
    ]
    /// The straight pieces each veil is drawn in.
    private static let veilPieces = 36
    /// The crest: its half-width, and how far above the veil's middle it
    /// runs, both as shares of the veil's half-width at that place.
    private static let crestWidth: Double = 0.16
    private static let crestLift: Double = 0.78

    /// The orb as it sits in the canvas, turned by `turn` radians.
    private struct Globe {
        var midX: Double
        var midY: Double
        var radius: Double
        var turn: Double

        /// Where a point inside the orb shows, seen from straight ahead: it
        /// keeps its height and moves sideways with the sine of `seen`, its
        /// longitude from the viewer after the turn. That is what narrows
        /// things toward the edge, and it is the same on the far side, where
        /// the sine brings them back the other way.
        func point(seen: Double, lat: Double, depth: Double) -> CGPoint {
            CGPoint(x: midX + radius * depth * cos(lat) * sin(seen),
                    y: midY - radius * depth * sin(lat))
        }

        /// A point `inX`, `inY` radii from the centre (x right, y down).
        func place(_ inX: Double, _ inY: Double) -> CGPoint {
            CGPoint(x: midX + inX * radius, y: midY + inY * radius)
        }
    }

    /// The part of a veil that is on the near side of the orb, or on the far
    /// side if `far`, as a strip `width` of the veil's own width and raised
    /// by `lift` of it. A veil that straddles the edge is cut off there.
    private static func strip(of veil: Veil, on globe: Globe, far: Bool,
                              width: Double = 1, lift: Double = 0) -> Path {
        let quarter = Double.pi / 2
        let piece = veil.span / Double(veilPieces)
        // The side being drawn, as longitudes from the viewer.
        let from = far ? quarter : -quarter
        let to = from + Double.pi
        var path = Path()
        var upper: [CGPoint] = []
        var lower: [CGPoint] = []

        /// Adds the veil's two edges at `along` (0 at its start, 1 at its
        /// end), shown at longitude `seen` from the viewer.
        func addEdges(along: Double, seen: Double) {
            let full = veil.halfWidth * pow(max(0, sin(Double.pi * along)), 0.7)
            let middle = veil.lat + veil.tilt * (along - 0.5)
                + veil.swing * sin(4 * Double.pi * along + veil.phase)
                + lift * full
            let half = full * width
            upper.append(globe.point(seen: seen, lat: middle + half, depth: veil.depth))
            lower.append(globe.point(seen: seen, lat: middle - half, depth: veil.depth))
        }

        /// Closes the run of pieces gathered so far into one outline: along
        /// its upper edge, then back along its lower edge.
        func closeRun() {
            if upper.count > 1 {
                path.addLines(upper + lower.reversed())
                path.closeSubpath()
            }
            upper.removeAll(keepingCapacity: true)
            lower.removeAll(keepingCapacity: true)
        }

        for i in 0..<veilPieces {
            // The middle of this piece, as a longitude from the viewer
            // between a quarter turn to the left and three quarters round.
            let turned = veil.lon + piece * (Double(i) + 0.5) + globe.turn
            let seen = turned - 2 * Double.pi * ((turned + quarter) / (2 * Double.pi)).rounded(.down)
            if (seen >= quarter) != far {
                closeRun()
                continue
            }
            if upper.isEmpty {
                addEdges(along: Double(i) / Double(veilPieces),
                         seen: max(from, min(to, seen - piece / 2)))
            }
            addEdges(along: Double(i + 1) / Double(veilPieces),
                     seen: max(from, min(to, seen + piece / 2)))
        }
        closeRun()
        return path
    }

    /// Draws one frame: the orb turned by `turn` radians, with the veils and
    /// the drawn light at `lit` (0 none, 1 full) of their strength. From the
    /// back forward: the veils that are behind, through the glass; the veils
    /// in front; their crests; then the light on the glass.
    private static func draw(in context: inout GraphicsContext, size: CGSize, turn: Double, lit: Double) {
        guard lit > 0 else { return }
        let side = Double(min(size.width, size.height))
        let globe = Globe(midX: Double(size.width) / 2,
                          midY: Double(size.height) / 2,
                          radius: side * orbRadius,
                          turn: turn)
        // Just inside the art's own edge, so nothing drawn in the glass
        // spills onto its outline.
        let inner = globe.radius * 0.985
        let disc = Path(ellipseIn: CGRect(x: globe.midX - inner, y: globe.midY - inner,
                                          width: 2 * inner, height: 2 * inner))
        var glass = context
        glass.clip(to: disc)
        glass.blendMode = .plusLighter

        var behind = glass
        behind.opacity = farVeilOpacity * lit
        behind.addFilter(.blur(radius: CGFloat(side * 0.026)))
        behind.drawLayer { layer in
            for veil in veils {
                layer.fill(strip(of: veil, on: globe, far: true), with: .color(veil.color))
            }
        }

        var front = glass
        front.opacity = nearVeilOpacity * lit
        front.addFilter(.blur(radius: CGFloat(side * 0.012)))
        front.drawLayer { layer in
            for veil in veils {
                layer.fill(strip(of: veil, on: globe, far: false), with: .color(veil.color))
            }
        }

        // The lamp is up and to the left, as in the art: whatever crest is
        // nearest it is cream, the rest fall away to amber and coral.
        let lamplight = GraphicsContext.Shading.radialGradient(
            Gradient(stops: [
                Gradient.Stop(color: cream, location: 0),
                Gradient.Stop(color: amber.opacity(0.9), location: 0.45),
                Gradient.Stop(color: coral.opacity(0.45), location: 1),
            ]),
            center: globe.place(-0.42, -0.5),
            startRadius: 0,
            endRadius: CGFloat(2 * globe.radius))
        var crests = glass
        crests.opacity = crestOpacity * lit
        for veil in veils {
            crests.fill(strip(of: veil, on: globe, far: false, width: crestWidth, lift: crestLift),
                        with: lamplight)
        }

        // Where the light comes out again, low on the side away from the lamp.
        let caustic = GraphicsContext.Shading.radialGradient(
            Gradient(colors: [cream.opacity(causticOpacity * lit), amber.opacity(0)]),
            center: globe.place(0.44, 0.5),
            startRadius: 0,
            endRadius: CGFloat(0.55 * globe.radius))
        glass.fill(disc, with: caustic)

        // Glass seen edge-on reflects more: a pale rim that gathers at the edge.
        let rim = GraphicsContext.Shading.radialGradient(
            Gradient(stops: [
                Gradient.Stop(color: Color.white.opacity(0), location: 0.80),
                Gradient.Stop(color: Color.white.opacity(rimOpacity * 0.35 * lit), location: 0.93),
                Gradient.Stop(color: Color.white.opacity(rimOpacity * lit), location: 1),
            ]),
            center: globe.place(0, 0),
            startRadius: 0,
            endRadius: CGFloat(globe.radius))
        glass.fill(disc, with: rim)

        // The lamp itself, reflected: a small slanted lozenge in the art's
        // broad upper-left highlight.
        let lozenge = Path(ellipseIn: CGRect(x: -0.085 * globe.radius, y: -0.030 * globe.radius,
                                             width: 0.17 * globe.radius, height: 0.06 * globe.radius))
        let lampAt = globe.place(-0.50, -0.60)
        let glint = lozenge.applying(CGAffineTransform(translationX: lampAt.x, y: lampAt.y).rotated(by: -0.72))
        var spark = context
        spark.opacity = glintOpacity * lit
        spark.addFilter(.blur(radius: CGFloat(side * 0.006)))
        spark.fill(glint, with: .color(.white))
    }
}

#if os(iOS)
/// The time of each screen refresh, from a display link on the main run loop
/// (common modes, so it also fires during touches and scrolling). The link
/// stops while the app is suspended and picks up again by itself.
private final class FrameClock: NSObject, ObservableObject {
    @Published private(set) var now = Date()
    private var link: CADisplayLink?

    func start() {
        guard link == nil else { return }
        let link = CADisplayLink(target: self, selector: #selector(tick))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    /// The link holds on to the clock until it is stopped.
    func stop() {
        link?.invalidate()
        link = nil
    }

    @objc private func tick() {
        now = Date()
    }
}
#endif

/// The icon's background under every opening screen: the icon's midnight
/// indigo, a touch lighter at the top-left and deeper at the bottom-right. Its middle is the
/// launch screen's flat JoriBlue, so the system launch image hands over to the
/// splash without a seam behind the mark.
struct JoriBackdrop: View {
    var body: some View {
        LinearGradient(colors: [JoriTheme.iconLight, JoriTheme.iconBlue, JoriTheme.iconDeep],
                       startPoint: .topLeading,
                       endPoint: .bottomTrailing)
            .ignoresSafeArea()
    }
}

/// The launch splash, while the session is read from the Keychain. The orb
/// starts exactly where the launch screen drew it (centred, 160 pt), so launch,
/// splash and sign-in read as one moment; the name rises in underneath, and
/// the orb starts turning at once (see `SpinningOrb`).
struct SplashView: View {
    static let markSize: CGFloat = 160
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var shown = false

    var body: some View {
        ZStack {
            JoriBackdrop()
            SpinningOrb(size: Self.markSize)
            Color.clear
                .frame(width: Self.markSize, height: Self.markSize)
                .overlay(alignment: .bottom) {
                    Text(Install.displayName)
                        .font(JoriTheme.display(44))
                        .foregroundStyle(.white)
                        .fixedSize()
                        .offset(y: 72)
                        // Visible from the first frame: the splash often lasts
                        // only as long as the Keychain read (a fraction of a
                        // second on a Mac), and a delayed fade-in never showed
                        // the name at all. Only the small rise is animated.
                        .offset(y: shown || reduceMotion ? 0 : 8)
                }
        }
        // Centred on the whole screen, as iOS centres the launch image, so
        // the orb doesn't jump when the splash takes over from it.
        .ignoresSafeArea()
        .environment(\.colorScheme, .dark)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Install.displayName)
        .onAppear {
            withAnimation(.easeOut(duration: 0.3)) { shown = true }
        }
    }
}

/// The Jori orb turning in place about its upright axis, like a globe: the
/// veils of light inside it travel across, round the back — still showing
/// through the glass — and in again from the other side, while the glass and
/// the light on it stay put (see `TurningGlobe` for the pace and the light).
/// Under Reduce Motion it holds still.
struct SpinningOrb: View {
    var size: CGFloat = 132

    var body: some View {
        JoriMark(size: size, turning: true)
    }
}

// MARK: - Approval chrome

/// Time left on an approval request, as a capsule that turns gold in the last
/// minute and red when it runs out.
struct ExpiryCapsule: View {
    let secondsLeft: Int

    private var tint: Color {
        secondsLeft <= 0 ? JoriTheme.deny : (secondsLeft <= 60 ? JoriTheme.staffInk : .secondary)
    }

    var body: some View {
        Label {
            Text(secondsLeft <= 0
                 ? "Expired"
                 : "\(secondsLeft / 60):\(String(format: "%02d", secondsLeft % 60)) left")
                .monospacedDigit()
                .contentTransition(.numericText(countsDown: true))
        } icon: {
            Image(systemName: secondsLeft <= 0 ? "clock.badge.xmark" : "clock")
        }
        .font(.footnote.weight(.semibold))
        .foregroundStyle(tint)
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(Capsule().fill(tint.opacity(0.12)))
        .animation(.snappy, value: secondsLeft)
        .accessibilityLabel(secondsLeft <= 0 ? "Expired" : "\(secondsLeft / 60) minutes \(secondsLeft % 60) seconds left")
    }
}

/// The two ways out of a blocking approval: Deny, and the biometric approve.
struct ApprovalButtons: View {
    let approveTitle: String
    let approveSymbol: String
    let working: Bool
    let expired: Bool
    let onDeny: () -> Void
    let onApprove: () -> Void
    /// Close without deciding (the request stays waiting). Nil hides it.
    var onClose: (() -> Void)? = nil

    var body: some View {
        VStack(spacing: 10) {
        HStack(spacing: 12) {
            Button(role: .destructive, action: onDeny) {
                Text("Deny")
                    .font(.headline)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 6)
            }
            .controlSize(.large)
            .secondaryButtonStyle()
            .buttonBorderShape(.capsule)
            .tint(JoriTheme.deny)
            .disabled(working)

            Button(action: onApprove) {
                HStack(spacing: 8) {
                    if working {
                        ProgressView().controlSize(.small).tint(.white)
                    } else {
                        Image(systemName: approveSymbol)
                    }
                    Text(working ? "Approving…" : approveTitle)
                        .font(.headline)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 6)
            }
            .controlSize(.large)
            .prominentButtonStyle()
            .buttonBorderShape(.capsule)
            .tint(expired ? Color.gray : JoriTheme.confirmed)
            .disabled(working || expired)
            .keyboardShortcut(.defaultAction)
        }
        if let onClose {
            Button("Close without deciding", action: onClose)
                .font(.subheadline)
                .buttonStyle(.borderless)
                .foregroundStyle(.secondary)
                .disabled(working)
                .keyboardShortcut(.cancelAction)
        }
        }
        .animation(.snappy, value: working)
    }
}
