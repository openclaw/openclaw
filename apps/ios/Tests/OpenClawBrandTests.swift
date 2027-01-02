import OpenClawKit
import SwiftUI
import Testing
import UIKit
@testable import OpenClaw
@testable import OpenClawChatUI

struct OpenClawBrandTests {
    @Test @MainActor func `neutral app and chat colors keep their appearance values`() {
        let tokens: [(String, [UIColor], (CGFloat, CGFloat, CGFloat), (CGFloat, CGFloat, CGFloat))] = [
            ("canvas", [OpenClawBrand.uiVoid, OpenClawChatTheme.canvasUIColor], (247, 246, 245), (27, 27, 26)),
            ("raised", [OpenClawBrand.uiObsidian], (251, 250, 250), (43, 43, 41)),
            ("border", [
                UIColor(OpenClawBrand.border),
                UIColor(OpenClawChatTheme.composerBorder),
                UIColor(OpenClawChatTheme.divider),
            ], (233, 232, 231), (50, 50, 49)),
            (
                "text",
                [UIColor(OpenClawBrand.text), UIColor(OpenClawChatTheme.assistantText)],
                (53, 53, 49),
                (221, 221, 215)),
            (
                "secondary",
                [OpenClawBrand.uiTextSecondary, UIColor(OpenClawChatTheme.muted)],
                (94, 94, 88),
                (160, 159, 152)),
            (
                "tertiary",
                [UIColor(OpenClawBrand.textTertiary), UIColor(OpenClawChatTheme.placeholder)],
                (139, 138, 132),
                (133, 132, 126)),
            ("app muted", [UIColor(OpenClawBrand.surfaceMuted)], (239, 238, 237), (35, 35, 34)),
        ]
        // Resolve the same retained colors after each appearance transition.
        for style in [UIUserInterfaceStyle.light, .dark, .light] {
            let traits = UITraitCollection(userInterfaceStyle: style)
            for (name, colors, light, dark) in tokens {
                let expected = style == .dark ? dark : light
                for color in colors {
                    let actual = Self.rgbComponents(color, traits: traits)
                    #expect((actual.red * 255).rounded() == expected.0, "\(name) red in \(style)")
                    #expect((actual.green * 255).rounded() == expected.1, "\(name) green in \(style)")
                    #expect((actual.blue * 255).rounded() == expected.2, "\(name) blue in \(style)")
                    #expect(color.resolvedColor(with: traits).cgColor.alpha == 1, "\(name) alpha in \(style)")
                }
            }
        }
    }

    @Test @MainActor func `pageRow observes theme changes and updates its dark surface`() {
        defer { OpenClawAppearanceStore.shared.apply(.native) }
        let dark = UITraitCollection(userInterfaceStyle: .dark)
        OpenClawAppearanceStore.shared.apply(.resolve(themeID: "dash", definition: nil, fontUI: nil, fontChat: nil))
        var invalidated = false
        let mark = { @MainActor in invalidated = true }
        let dash = withObservationTracking { OpenClawBrand.pageRow } onChange: { MainActor.assumeIsolated { mark() } }
        OpenClawAppearanceStore.shared.apply(.resolve(themeID: "miami", definition: nil, fontUI: nil, fontChat: nil))
        #expect(invalidated)
        let miami = UIColor(OpenClawBrand.pageRow).resolvedColor(with: dark)
        #expect(UIColor(dash).resolvedColor(with: dark) != miami)
        #expect(miami == OpenClawIOSBrand.raisedSurface.resolvedColor(with: dark))
    }

    @Test(arguments: [UIUserInterfaceStyle.light, .dark])
    func `brand red is the same for tint and fill in either appearance`(style: UIUserInterfaceStyle) {
        let traits = UITraitCollection(userInterfaceStyle: style)
        for accent in [OpenClawBrand.uiAccent, OpenClawBrand.uiAccentFill] {
            let rgb = Self.rgbComponents(accent, traits: traits)
            #expect((rgb.red * 255).rounded() == 205)
            #expect((rgb.green * 255).rounded() == 53)
            #expect((rgb.blue * 255).rounded() == 53)
            #expect(Self.contrastRatio(accent, .white, traits: traits) >= 4.5)
            #expect(Self.contrastRatio(accent, OpenClawBrand.uiVoid, traits: traits) >= 3)
            if style == .light {
                for background in [UIColor.systemBackground, UIColor.secondarySystemBackground] {
                    #expect(Self.contrastRatio(accent, background, traits: traits) >= 4.5)
                }
            }
        }
    }

    @Test(arguments: [UIUserInterfaceStyle.light, .dark])
    func `default tint is neutral ink`(style: UIUserInterfaceStyle) {
        let traits = UITraitCollection(userInterfaceStyle: style)
        for tint in [OpenClawBrand.uiDefaultTint, UIColor(OpenClawBrand.defaultTint)] {
            let rgb = Self.rgbComponents(tint, traits: traits)
            // Achromatic: a control that names no color must never read as red.
            #expect(max(rgb.red, rgb.green, rgb.blue) - min(rgb.red, rgb.green, rgb.blue) < 0.02)
            for background in [OpenClawBrand.uiVoid, OpenClawBrand.uiObsidian] {
                #expect(Self.contrastRatio(tint, background, traits: traits) >= 7)
            }
        }
    }

    @Test(arguments: [UIUserInterfaceStyle.light, .dark])
    func `switch track when on is saturated red and meets contrast`(style: UIUserInterfaceStyle) {
        let traits = UITraitCollection(userInterfaceStyle: style)
        let track = OpenClawIOSBrand.switchOn
        let rgb = Self.rgbComponents(track, traits: traits)
        #expect(rgb.red > max(rgb.green, rgb.blue))
        #expect((rgb.red - min(rgb.green, rgb.blue)) / rgb.red >= 0.65)
        if style == .light {
            #expect(Self.contrastRatio(track, .white, traits: traits)
                > Self.contrastRatio(OpenClawBrand.uiAccent, .white, traits: traits))
        }
        #expect(Self.contrastRatio(track, .white, traits: traits) >= 3)
        #expect(Self.contrastRatio(track, .secondarySystemGroupedBackground, traits: traits) >= 3)
    }

    @Test func `semantic foreground colors meet text contrast in both appearances`() {
        let statusColors = [
            ("ok", OpenClawBrand.uiOK),
            ("warn", OpenClawBrand.uiWarn),
            ("danger", OpenClawBrand.uiDanger),
            ("info", OpenClawBrand.uiInfo),
        ]
        let backgrounds = [UIColor.systemBackground, UIColor.secondarySystemBackground]

        for style in [UIUserInterfaceStyle.light, .dark] {
            let traits = UITraitCollection(userInterfaceStyle: style)
            for (name, color) in statusColors {
                for background in backgrounds {
                    #expect(
                        Self.contrastRatio(color, background, traits: traits) >= 4.5,
                        "\(name) on system background in \(style)")
                }

                let tintedBackground = Self.composite(
                    color,
                    alpha: 0.10,
                    over: .secondarySystemGroupedBackground,
                    traits: traits)
                #expect(
                    Self.contrastRatio(color, tintedBackground, traits: traits) >= 4.5,
                    "\(name) on tinted background in \(style)")
            }
        }
    }

    private static func composite(
        _ foreground: UIColor,
        alpha: CGFloat,
        over background: UIColor,
        traits: UITraitCollection) -> UIColor
    {
        let foregroundComponents = Self.rgbComponents(foreground, traits: traits)
        let backgroundComponents = Self.rgbComponents(background, traits: traits)
        return UIColor(
            red: foregroundComponents.red * alpha + backgroundComponents.red * (1 - alpha),
            green: foregroundComponents.green * alpha + backgroundComponents.green * (1 - alpha),
            blue: foregroundComponents.blue * alpha + backgroundComponents.blue * (1 - alpha),
            alpha: 1)
    }

    private static func contrastRatio(
        _ foreground: UIColor,
        _ background: UIColor,
        traits: UITraitCollection) -> CGFloat
    {
        let foregroundLuminance = Self.relativeLuminance(foreground, traits: traits)
        let backgroundLuminance = Self.relativeLuminance(background, traits: traits)
        let lighter = max(foregroundLuminance, backgroundLuminance)
        let darker = min(foregroundLuminance, backgroundLuminance)
        return (lighter + 0.05) / (darker + 0.05)
    }

    private static func relativeLuminance(_ color: UIColor, traits: UITraitCollection) -> CGFloat {
        let components = Self.rgbComponents(color, traits: traits)

        func linearize(_ component: CGFloat) -> CGFloat {
            component <= 0.04045
                ? component / 12.92
                : pow((component + 0.055) / 1.055, 2.4)
        }

        return 0.2126 * linearize(components.red) + 0.7152 * linearize(components.green) +
            0.0722 * linearize(components.blue)
    }

    private static func rgbComponents(
        _ color: UIColor,
        traits: UITraitCollection) -> (red: CGFloat, green: CGFloat, blue: CGFloat)
    {
        let resolved = color.resolvedColor(with: traits)
        var red: CGFloat = 0
        var green: CGFloat = 0
        var blue: CGFloat = 0
        var alpha: CGFloat = 0
        guard resolved.getRed(&red, green: &green, blue: &blue, alpha: &alpha) else {
            return (0, 0, 0)
        }
        return (red, green, blue)
    }
}
