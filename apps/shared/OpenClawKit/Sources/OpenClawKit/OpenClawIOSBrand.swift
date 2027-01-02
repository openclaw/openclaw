#if os(iOS)
import UIKit

/// The app's palette roles, resolved from the Control UI theme in `OpenClawAppearanceStore`. Reading one inside a
/// SwiftUI body redraws that view when the theme changes. Danger stays fixed: red keeps its meaning in every theme.
public enum OpenClawIOSBrand {
    private static var colors: OpenClawThemeUIColors {
        OpenClawAppearanceStore.shared.colors
    }

    /// True in the app's own look: Claw without a chosen accent.
    public static var isNative: Bool {
        OpenClawAppearanceStore.shared.appearance.palette == .native
    }

    public static var canvas: UIColor {
        self.colors.canvas
    }

    public static var sidebarSurface: UIColor {
        self.colors.sidebarSurface
    }

    public static var raisedSurface: UIColor {
        self.colors.raisedSurface
    }

    public static var mutedSurface: UIColor {
        self.colors.mutedSurface
    }

    public static var selection: UIColor {
        self.colors.selection
    }

    public static var border: UIColor {
        self.colors.border
    }

    public static var strongText: UIColor {
        self.colors.strongText
    }

    public static var text: UIColor {
        self.colors.text
    }

    public static var secondaryText: UIColor {
        self.colors.secondaryText
    }

    public static var tertiaryText: UIColor {
        self.colors.tertiaryText
    }

    public static var accent: UIColor {
        self.colors.accent
    }

    /// Filled accent surfaces carry `accentFillForeground` content.
    public static var accentFill: UIColor {
        self.colors.accentFill
    }

    public static var accentFillForeground: UIColor {
        self.colors.accentFillForeground
    }

    public static var accentFillGlyph: UIColor {
        self.colors.accentFillGlyph
    }

    public static var stopGlyph: UIColor {
        self.colors.stopGlyph
    }

    public static var switchOn: UIColor {
        self.colors.switchOn
    }

    public static var prominentFill: UIColor {
        self.colors.prominentFill
    }

    public static var prominentForeground: UIColor {
        self.colors.prominentForeground
    }

    public static let danger = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 240 / 255.0, green: 133 / 255.0, blue: 122 / 255.0, alpha: 1)
            : UIColor(red: 185 / 255.0, green: 28 / 255.0, blue: 28 / 255.0, alpha: 1)
    }
}
#endif
