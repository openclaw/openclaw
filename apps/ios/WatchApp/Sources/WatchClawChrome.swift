import SwiftUI

enum WatchClawStyle {
    /// Foreground accent stays readable on the near-black watch surfaces.
    static let accent = Color(red: 1.0, green: 0.36, blue: 0.34)
    static let accentFill = Color(red: 0.776, green: 0.18, blue: 0.173)
    static let accentDeep = Color(red: 0.494, green: 0.063, blue: 0.082)
    static let background = Color(red: 0.0196, green: 0.0196, blue: 0.0275)
    static let surface = Color.white.opacity(0.06)
    static let surfaceRaised = Color.white.opacity(0.10)
    static let surfaceInset = Color.white.opacity(0.045)
    static let stroke = Color.white.opacity(0.12)
    static let strokeStrong = Color.white.opacity(0.22)
    static let warning = Color(red: 1.0, green: 0.70, blue: 0.25)
    static let success = Color(red: 0.29, green: 0.85, blue: 0.46)
    static let warningFill = Color(red: 0.541, green: 0.294, blue: 0.0)
    static let successFill = Color(red: 0.118, green: 0.478, blue: 0.235)
    // Legacy aliases kept so untouched call sites stay on the same palette.
    static let raised = surfaceRaised
    static let border = stroke
    static let brandGradient = LinearGradient(
        colors: [Self.accent, Self.accentDeep],
        startPoint: .topLeading,
        endPoint: .bottomTrailing)
    static let hotGradient = brandGradient
}

enum WatchPanelKind {
    case hero
    case standard
    case inset
    case pill
}

private struct WatchPanelModifier: ViewModifier {
    @Environment(\.isLuminanceReduced) private var isLuminanceReduced
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast

    let kind: WatchPanelKind
    let radius: CGFloat

    func body(content: Content) -> some View {
        Group {
            if self.kind == .pill {
                self.decorate(content, shape: Capsule(style: .continuous))
            } else {
                self.decorate(
                    content,
                    shape: RoundedRectangle(cornerRadius: self.radius, style: .continuous))
            }
        }
    }

    private func decorate<S: InsettableShape>(_ content: Content, shape: S) -> some View {
        content
            .background {
                ZStack {
                    shape.fill(Color.white.opacity(self.fillOpacity))
                    if self.usesMaterial {
                        shape.fill(.thinMaterial)
                    }
                    if !self.flattens {
                        shape.fill(
                            LinearGradient(
                                stops: [
                                    .init(color: .white.opacity(0.12), location: 0),
                                    .init(color: .white.opacity(0), location: 0.45),
                                ],
                                startPoint: .top,
                                endPoint: .bottom))
                    }
                }
            }
            .overlay {
                shape.strokeBorder(
                    LinearGradient(
                        colors: [
                            Color.white.opacity(self.contrast == .increased ? 0.35 : 0.26),
                            Color.white.opacity(0.04),
                        ],
                        startPoint: .top,
                        endPoint: .bottom),
                    lineWidth: 1)
            }
    }

    /// Materials are reserved for the few large surfaces; list rows stay flat
    /// so small watches do not pay for stacked backdrop blur.
    private var usesMaterial: Bool {
        (self.kind == .hero || self.kind == .pill) && !self.flattens
    }

    private var flattens: Bool {
        self.isLuminanceReduced || self.reduceTransparency
    }

    private var fillOpacity: Double {
        let base = switch self.kind {
        case .hero: 0.10
        case .standard: 0.06
        case .inset: 0.045
        case .pill: 0.08
        }
        return self.flattens ? base * 1.4 : base
    }
}

extension View {
    func watchPanel(_ kind: WatchPanelKind, radius: CGFloat = 22) -> some View {
        modifier(WatchPanelModifier(kind: kind, radius: radius))
    }
}

struct WatchClawBackdrop: View {
    var body: some View {
        ZStack {
            WatchClawStyle.background
            RadialGradient(
                colors: [
                    WatchClawStyle.accent.opacity(0.28),
                    WatchClawStyle.accent.opacity(0.06),
                    .clear,
                ],
                center: UnitPoint(x: 0.82, y: 0.06),
                startRadius: 0,
                endRadius: 220)
            RadialGradient(
                colors: [WatchClawStyle.accentDeep.opacity(0.22), .clear],
                center: UnitPoint(x: 0.12, y: 0.9),
                startRadius: 0,
                endRadius: 260)
            LinearGradient(
                colors: [.clear, Color.black.opacity(0.35)],
                startPoint: .center,
                endPoint: .bottom)
        }
        .ignoresSafeArea()
        .allowsHitTesting(false)
    }
}
