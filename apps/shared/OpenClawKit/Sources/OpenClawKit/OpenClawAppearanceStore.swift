import Foundation

/// The Control UI theme the app draws with: palette and faces.
public struct OpenClawAppearance: Equatable, Sendable {
    public var palette: OpenClawThemePalette
    public var typography: OpenClawThemeTypography

    public init(palette: OpenClawThemePalette, typography: OpenClawThemeTypography) {
        self.palette = palette
        self.typography = typography
    }

    public static let native = OpenClawAppearance(palette: .native, typography: .native)

    /// The appearance for a Control UI theme selection (`themes.get`), the accent chosen over it (`#rrggbb`, nil
    /// for the theme's own) and the person's typeface overrides.
    /// Claw keeps the app's native palette and faces; a custom theme whose colors cannot be read does too.
    public static func resolve(
        themeID: String,
        definition: [String: Any]?,
        accent: String? = nil,
        fontUI: String?,
        fontChat: String?) -> OpenClawAppearance
    {
        var appearance = self.themed(themeID: themeID, definition: definition, fontUI: fontUI, fontChat: fontChat)
        if let hex = GatewayUserPreferences.normalizedAccentHex(accent),
           let value = UInt32(hex.dropFirst(), radix: 16)
        {
            appearance.palette = appearance.palette.accented(value)
        }
        return appearance
    }

    private static func themed(
        themeID: String,
        definition: [String: Any]?,
        fontUI: String?,
        fontChat: String?) -> OpenClawAppearance
    {
        let ui = fontUI.flatMap(OpenClawTypeface.init(rawValue:))
        let chat = fontChat.flatMap(OpenClawTypeface.init(rawValue:))
        if themeID != "claw", let palette = OpenClawThemePalette.builtins[themeID] {
            let defaults = OpenClawThemeTypography.builtinDefaults[themeID]
            return OpenClawAppearance(
                palette: palette,
                typography: .resolve(defaults: defaults, ui: ui, chat: chat))
        }
        if themeID != "claw", let palette = definition.flatMap(OpenClawThemePalette.custom(definition:)) {
            return OpenClawAppearance(
                palette: palette,
                typography: .resolve(defaults: (ui: .system, chat: .system), ui: ui, chat: chat))
        }
        return OpenClawAppearance(palette: .native, typography: .resolve(defaults: nil, ui: ui, chat: chat))
    }
}

#if os(iOS)
import Observation
import Synchronization
import UIKit

/// Dynamic colors for the current palette; each resolves to its light or dark value from the trait collection.
public struct OpenClawThemeUIColors: Sendable {
    public let canvas: UIColor
    public let sidebarSurface: UIColor
    public let raisedSurface: UIColor
    public let mutedSurface: UIColor
    public let selection: UIColor
    public let border: UIColor
    public let strongText: UIColor
    public let text: UIColor
    public let secondaryText: UIColor
    public let tertiaryText: UIColor
    public let accent: UIColor
    public let accentFill: UIColor
    public let accentFillForeground: UIColor
    /// Icons on `accentFill`.
    public let accentFillGlyph: UIColor
    /// The composer's Stop square.
    public let stopGlyph: UIColor
    public let switchOn: UIColor
    /// Ink fill for primary buttons, and the label drawn on it.
    public let prominentFill: UIColor
    public let prominentForeground: UIColor

    init(_ palette: OpenClawThemePalette) {
        /// Both appearances are worked out once per theme; drawing only picks one.
        func dynamic(_ role: (OpenClawThemeColors) -> UInt32) -> UIColor {
            let light = Self.color(role(palette.light)), dark = Self.color(role(palette.dark))
            return UIColor { $0.userInterfaceStyle == .dark ? dark : light }
        }
        self.canvas = dynamic { $0.canvas }
        self.sidebarSurface = dynamic { $0.sidebarSurface }
        self.raisedSurface = dynamic { $0.raisedSurface }
        self.mutedSurface = dynamic { $0.mutedSurface }
        self.selection = dynamic { $0.selection }
        self.border = dynamic { $0.border }
        self.strongText = dynamic { $0.strongText }
        self.text = dynamic { $0.text }
        self.secondaryText = dynamic { $0.secondaryText }
        self.tertiaryText = dynamic { $0.tertiaryText }
        self.accent = dynamic { $0.accent }
        self.accentFill = dynamic { $0.accentFill }
        self.accentFillForeground = dynamic { $0.accentFillInk(contrast: 4.5) }
        self.accentFillGlyph = dynamic { $0.accentFillInk(contrast: 3) }
        // The app's own look keeps its red Stop.
        self.stopGlyph = palette == .native ? OpenClawIOSBrand.danger : dynamic { $0.accentGlyph }
        self.switchOn = dynamic { $0.switchTrack }
        self.prominentFill = dynamic { $0.strongText }
        // The lightest surface in light mode and the darkest in dark mode, for the most contrast on ink.
        self.prominentForeground = UIColor { traits in
            let isDark = traits.userInterfaceStyle == .dark
            let colors = palette.colors(dark: isDark)
            return Self.color(isDark ? colors.canvas : colors.raisedSurface)
        }
    }

    static func color(_ hex: UInt32) -> UIColor {
        UIColor(
            red: CGFloat(hex >> 16 & 0xFF) / 255,
            green: CGFloat(hex >> 8 & 0xFF) / 255,
            blue: CGFloat(hex & 0xFF) / 255,
            alpha: 1)
    }
}

/// Holds the appearance for the whole process. Reading `appearance` or `colors` inside a SwiftUI body
/// registers an Observation dependency, so views redraw when the Control UI theme changes. Each change builds
/// new `UIColor` instances, so a redrawn view never reuses a color resolved from the previous palette.
public final class OpenClawAppearanceStore: Observable, Sendable {
    public static let shared = OpenClawAppearanceStore()

    private struct State: Sendable {
        var appearance: OpenClawAppearance
        var colors: OpenClawThemeUIColors
    }

    private let registrar = ObservationRegistrar()
    private let state: Mutex<State>

    public init(_ appearance: OpenClawAppearance = .native) {
        self.state = Mutex(State(appearance: appearance, colors: OpenClawThemeUIColors(appearance.palette)))
    }

    public var appearance: OpenClawAppearance {
        self.registrar.access(self, keyPath: \.appearance)
        return self.state.withLock { $0.appearance }
    }

    public var colors: OpenClawThemeUIColors {
        self.registrar.access(self, keyPath: \.appearance)
        return self.state.withLock { $0.colors }
    }

    public var typography: OpenClawThemeTypography {
        self.appearance.typography
    }

    /// Publishes a new appearance; returns false when nothing changed.
    @discardableResult
    public func apply(_ appearance: OpenClawAppearance) -> Bool {
        guard self.state.withLock({ $0.appearance != appearance }) else { return false }
        let typography = appearance.typography
        for face in [typography.uiBody, typography.uiDisplay, typography.chatBody, typography.chatDisplay] {
            _ = face.registeredPostScriptName
        }
        let colors = OpenClawThemeUIColors(appearance.palette)
        self.registrar.withMutation(of: self, keyPath: \.appearance) {
            self.state.withLock { $0 = State(appearance: appearance, colors: colors) }
        }
        return true
    }
}
#endif
