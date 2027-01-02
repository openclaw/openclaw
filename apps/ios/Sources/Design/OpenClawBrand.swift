import Observation
import OpenClawChatUI
import OpenClawKit
import SwiftUI

enum AppAppearancePreference: String, CaseIterable, Identifiable {
    case system
    case light
    case dark

    static let storageKey = "appearance.preference"

    static var launchArgumentPreference: AppAppearancePreference? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let flagIndex = arguments.firstIndex(of: "--openclaw-appearance") else {
            return nil
        }
        let valueIndex = arguments.index(after: flagIndex)
        guard arguments.indices.contains(valueIndex) else { return nil }
        return AppAppearancePreference(rawValue: arguments[valueIndex].lowercased())
    }

    var id: String {
        self.rawValue
    }

    var colorScheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark: .dark
        }
    }
}

@MainActor
@Observable
final class AppAppearanceModel {
    private(set) var preference: AppAppearancePreference

    init(userDefaults: UserDefaults = .standard) {
        let storedPreference = userDefaults.string(forKey: AppAppearancePreference.storageKey)
            .flatMap(AppAppearancePreference.init(rawValue:))
        self.preference = AppAppearancePreference.launchArgumentPreference ?? storedPreference ?? .system
        if AppAppearancePreference.launchArgumentPreference != nil {
            userDefaults.set(self.preference.rawValue, forKey: AppAppearancePreference.storageKey)
        }
    }

    func select(_ preference: AppAppearancePreference, userDefaults: UserDefaults = .standard) {
        guard self.preference != preference else { return }
        userDefaults.set(preference.rawValue, forKey: AppAppearancePreference.storageKey)
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            self.preference = preference
        }
    }
}

enum OpenClawBrand {
    // Carapace semantic palette: these tokens are shared by voice surfaces that
    // need the web system's quieter ink/paper hierarchy in native SwiftUI.
    static let carapaceElevated = Color(red: 32 / 255.0, green: 32 / 255.0, blue: 36 / 255.0)
    static let carapaceCoral = Color(red: 245 / 255.0, green: 101 / 255.0, blue: 74 / 255.0)
    static let carapaceSea = Color(red: 79 / 255.0, green: 200 / 255.0, blue: 174 / 255.0)
    static var uiAccent: UIColor {
        OpenClawIOSBrand.accent
    }

    static var uiAccentFill: UIColor {
        OpenClawIOSBrand.accentFill
    }

    static var uiVoid: UIColor {
        OpenClawIOSBrand.canvas
    }

    static var uiObsidian: UIColor {
        OpenClawIOSBrand.raisedSurface
    }

    static var uiTextSecondary: UIColor {
        OpenClawIOSBrand.secondaryText
    }

    static let uiOK = adaptiveUIColor(light: (22, 101, 52), dark: (95, 191, 127))
    static let uiWarn = adaptiveUIColor(light: (146, 64, 14), dark: (245, 158, 11))
    static let uiDanger = OpenClawIOSBrand.danger
    static let uiInfo = adaptiveUIColor(light: (29, 78, 216), dark: (96, 165, 250))

    static var accent: Color {
        Color(uiColor: uiAccent)
    }

    /// The app's default tint is primary ink, so a system button, toolbar item, alert action, link, list label or
    /// selection mark that names no color stays neutral. The accent is opt-in: Talk, Send, Stop, switches
    /// (`switchOn`) and unread marks ask for it by name, and destructive or failed states ask for `danger`.
    static let uiDefaultTint = UIColor.label
    static let defaultTint = Color(uiColor: Self.uiDefaultTint)
    /// Filled primary buttons (glass prominent, bordered prominent, the onboarding primary action) use ink.
    static var prominentFill: Color {
        Color(uiColor: OpenClawIOSBrand.prominentFill)
    }

    static var prominentForeground: Color {
        Color(uiColor: OpenClawIOSBrand.prominentForeground)
    }

    static var switchOn: Color {
        Color(uiColor: OpenClawIOSBrand.switchOn)
    }

    static var accentFill: Color {
        Color(uiColor: uiAccentFill)
    }

    /// Content drawn on `accentFill`.
    static var accentFillForeground: Color {
        Color(uiColor: OpenClawIOSBrand.accentFillForeground)
    }

    static var canvas: Color {
        Color(uiColor: uiVoid)
    }

    static var surfaceRaised: Color {
        Color(uiColor: uiObsidian)
    }

    static var surfaceMuted: Color {
        Color(uiColor: OpenClawIOSBrand.mutedSurface)
    }

    static var sidebarSurface: Color {
        Color(uiColor: OpenClawIOSBrand.sidebarSurface)
    }

    static var selection: Color {
        Color(uiColor: OpenClawIOSBrand.selection)
    }

    static var border: Color {
        Color(uiColor: OpenClawIOSBrand.border)
    }

    static var textStrong: Color {
        Color(uiColor: OpenClawIOSBrand.strongText)
    }

    static var text: Color {
        Color(uiColor: OpenClawIOSBrand.text)
    }

    static var textSecondary: Color {
        Color(uiColor: uiTextSecondary)
    }

    static var textTertiary: Color {
        Color(uiColor: OpenClawIOSBrand.tertiaryText)
    }

    static let danger = Color(uiColor: Self.uiDanger)
    static let ok = Color(uiColor: Self.uiOK)
    static let warn = Color(uiColor: Self.uiWarn)
    static var activationCanvas: Color {
        canvas
    }

    static var activationSurface: Color {
        surfaceRaised
    }

    static var activationInsetSurface: Color {
        surfaceMuted
    }

    static var activationNeutralSurface: Color {
        surfaceRaised
    }

    static var activationNeutralInsetSurface: Color {
        surfaceMuted
    }

    static var activationNeutralStroke: Color {
        border
    }

    static var activationNeutralDivider: Color {
        border
    }

    static var activationPrimaryAction: Color {
        accentFill
    }

    /// Glyphs on `activationPrimaryGradient`.
    static var activationPrimaryActionText: Color {
        Color(uiColor: OpenClawIOSBrand.accentFillGlyph)
    }

    static var activationHairline: Color {
        border
    }

    static var activationGlow: Color {
        OpenClawIOSBrand.isNative ? self.nativeActivationGlow : self.accent
    }

    /// The authored waveform and onboarding colors of the app's own look; themes and chosen accents replace them.
    private static let nativeActivationGlow = Color(uiColor: adaptiveUIColor(
        light: (228, 78, 67),
        dark: (255, 111, 96)))
    fileprivate static let voiceWaveformAccent = Color(uiColor: adaptiveUIColor(
        light: (183, 56, 51),
        dark: (255, 107, 102)))
    private static let activationGradientAccent = Color(uiColor: adaptiveUIColor(
        light: (209, 54, 51),
        dark: (238, 82, 76)))

    static var sheetBackground: Color {
        canvas
    }

    static var activationCanvasGradient: LinearGradient {
        LinearGradient(
            colors: [
                activationCanvas,
                activationCanvas,
            ],
            startPoint: .topLeading,
            endPoint: .bottomTrailing)
    }

    static var activationInsetGradient: LinearGradient {
        LinearGradient(
            colors: [
                activationInsetSurface.opacity(0.94),
                activationInsetSurface,
                activationSurface.opacity(0.36),
            ],
            startPoint: .top,
            endPoint: .bottom)
    }

    static var activationNeutralGradient: LinearGradient {
        LinearGradient(
            colors: [
                activationNeutralInsetSurface,
                activationNeutralSurface,
            ],
            startPoint: .top,
            endPoint: .bottom)
    }

    static var activationPrimaryGradient: LinearGradient {
        LinearGradient(
            colors: OpenClawIOSBrand.isNative ? [
                Color(red: 1.0, green: 0.42, blue: 0.34),
                nativeActivationGlow,
                activationGradientAccent,
                Color(red: 0.66, green: 0.12, blue: 0.12),
            ] : [accentFill],
            startPoint: .topLeading,
            endPoint: .bottomTrailing)
    }

    private static func adaptiveUIColor(
        light: (red: CGFloat, green: CGFloat, blue: CGFloat),
        dark: (red: CGFloat, green: CGFloat, blue: CGFloat)) -> UIColor
    {
        UIColor { traits in
            let components = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(
                red: components.red / 255,
                green: components.green / 255,
                blue: components.blue / 255,
                alpha: 1)
        }
    }
}

extension TalkWaveformPalette {
    /// iOS app branding for shared voice contours. This lives with the palette
    /// owner so removing a presentation surface cannot remove the app theme.
    static var openClawBrand: TalkWaveformPalette {
        TalkWaveformPalette(
            active: OpenClawIOSBrand.isNative ? [
                OpenClawBrand.carapaceCoral,
                OpenClawBrand.carapaceSea,
                OpenClawBrand.voiceWaveformAccent,
            ] : [
                OpenClawBrand.accent,
                OpenClawBrand.accent.mix(with: OpenClawBrand.text, by: 0.4, in: .device),
            ],
            inactive: [
                Color(uiColor: .systemGray2),
                Color(uiColor: .systemGray3),
                Color(uiColor: .systemGray4),
            ])
    }
}

struct OpenClawActivationGlyph: View {
    let size: CGFloat
    var mood: OpenClawMascotMood = .idle
    /// Opt-in tap Easter eggs; leave off when the glyph sits inside a control.
    var interactive = false

    var body: some View {
        OpenClawMascotView(floats: false, mood: self.mood, interactive: self.interactive)
            .frame(width: self.size, height: self.size)
            .shadow(
                color: OpenClawBrand.activationGlow.opacity(0.18),
                radius: self.size * 0.12,
                x: 0,
                y: self.size * 0.05)
            .accessibilityHidden(true)
    }
}

extension View {
    func openClawSheetChrome() -> some View {
        self
            .openClawSheetHeaderEdge()
            .tint(.primary)
            .background {
                OpenClawBrand.sheetBackground
                    .ignoresSafeArea()
            }
    }

    func openClawCraftSurface(cornerRadius: CGFloat = 24) -> some View {
        self
            .background {
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(OpenClawBrand.activationSurface)
                    .shadow(
                        color: Color.black.opacity(0.07),
                        radius: 16,
                        x: 0,
                        y: 8)
            }
            .overlay(alignment: .top) {
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .stroke(Color.white.opacity(0.36), lineWidth: 0.5)
                    .blendMode(.plusLighter)
            }
            .overlay {
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .stroke(OpenClawBrand.activationHairline, lineWidth: 0.5)
            }
    }
}

/// Capsule surface shared by the branded button styles, using system
/// Liquid Glass (prominent is tinted).
/// No gradients, sheens, or shadows: they turn into a muddy halo on dark surfaces.
enum OpenClawButtonSurfaceKind {
    case prominent
    case secondary
}

private struct OpenClawButtonSurfaceModifier: ViewModifier {
    let kind: OpenClawButtonSurfaceKind
    let isEnabled: Bool

    private var isFilled: Bool {
        self.kind == .prominent && self.isEnabled
    }

    func body(content: Content) -> some View {
        content.glassEffect(self.glass, in: .capsule)
    }

    private var glass: Glass {
        self.isFilled ? .regular.tint(OpenClawBrand.prominentFill).interactive() : .regular.interactive(self.isEnabled)
    }
}

extension View {
    func openClawButtonSurface(
        _ kind: OpenClawButtonSurfaceKind,
        isEnabled: Bool) -> some View
    {
        self.modifier(OpenClawButtonSurfaceModifier(kind: kind, isEnabled: isEnabled))
    }

    /// System prominent button with the ink fill.
    func openClawProminentButton() -> some View {
        self.buttonStyle(.borderedProminent)
            .tint(OpenClawBrand.prominentFill)
            .foregroundStyle(OpenClawBrand.prominentForeground)
    }
}

struct OpenClawPrimaryActionButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled
    var height: CGFloat = 54

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(OpenClawType.subheadSemiBold)
            .foregroundStyle(self.isEnabled ? OpenClawBrand.prominentForeground : Color.secondary)
            // Spinners inside the label take the label color, not the tint, over the ink fill.
            .tint(self.isEnabled ? OpenClawBrand.prominentForeground : Color.secondary)
            .multilineTextAlignment(.center)
            .lineLimit(2)
            .minimumScaleFactor(0.8)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: self.height)
            .openClawButtonSurface(.prominent, isEnabled: self.isEnabled)
            .contentShape(Capsule(style: .continuous))
    }
}

struct OpenClawSecondaryActionButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled
    var height: CGFloat = 50

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(OpenClawType.subheadSemiBold)
            // Neutral ink: the accent belongs to the one primary action on the screen.
            .foregroundStyle(self.isEnabled ? Color.primary : Color.secondary)
            .multilineTextAlignment(.center)
            .lineLimit(2)
            .minimumScaleFactor(0.8)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: self.height)
            .openClawButtonSurface(.secondary, isEnabled: self.isEnabled)
            .contentShape(Capsule(style: .continuous))
    }
}
