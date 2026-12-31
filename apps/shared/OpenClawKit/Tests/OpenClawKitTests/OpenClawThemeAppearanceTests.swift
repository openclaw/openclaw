import Foundation
import Testing
@testable import OpenClawKit

struct OpenClawThemeAppearanceTests {
    @Test func `claw keeps the native palette and faces`() {
        let appearance = OpenClawAppearance.resolve(themeID: "claw", definition: nil, fontUI: nil, fontChat: nil)
        #expect(appearance == .native)
    }

    @Test func `claw takes typeface overrides`() {
        let appearance = OpenClawAppearance.resolve(themeID: "claw", definition: nil, fontUI: "geist", fontChat: nil)
        #expect(appearance.palette == .native)
        #expect(appearance.typography.uiBody == OpenClawTypeface.geist.face)
        #expect(appearance.typography.uiDisplay == OpenClawTypeface.geist.face)
        #expect(appearance.typography.chatBody == .inter)
        #expect(appearance.typography.chatDisplay == .redHatDisplay)
    }

    @Test func `built-in themes use their palette and default faces`() {
        let appearance = OpenClawAppearance.resolve(themeID: "dash", definition: nil, fontUI: nil, fontChat: nil)
        #expect(appearance.palette == OpenClawThemePalette.builtins["dash"])
        #expect(appearance.typography.uiBody == OpenClawTypeface.dmSans.face)
        #expect(appearance.typography.chatBody == OpenClawTypeface.fraunces.face)
        #expect(appearance.palette.onlyMode == nil)
    }

    @Test func `typeface overrides replace theme defaults and unknown ids are ignored`() {
        let appearance = OpenClawAppearance.resolve(
            themeID: "tide", definition: nil, fontUI: "system", fontChat: "comic-sans")
        #expect(appearance.typography.uiBody == .system)
        #expect(appearance.typography.chatBody == OpenClawTypeface.ibmPlexSans.face)
    }

    @Test func `every built-in theme has a palette and default faces`() {
        let ids = [
            "claw", "knot", "dash", "absolutely", "tide", "beacon", "phosphor", "crt", "manuscript", "rose", "miami",
        ]
        #expect(Set(OpenClawThemePalette.builtins.keys) == Set(ids))
        #expect(Set(OpenClawThemeTypography.builtinDefaults.keys) == Set(ids))
    }

    @Test func `a chosen accent replaces the theme accent and leaves the rest of the theme`() throws {
        let tide = try #require(OpenClawThemePalette.builtins["tide"])
        let accented = OpenClawAppearance.resolve(
            themeID: "tide", definition: nil, accent: "#f5b942", fontUI: nil, fontChat: nil)
        for (colors, theme) in [(accented.palette.light, tide.light), (accented.palette.dark, tide.dark)] {
            #expect([colors.accent, colors.accentFill, colors.switchOn] == [0xF5B942, 0xF5B942, 0xF5B942])
            #expect(colors.canvas == theme.canvas)
            #expect(colors.text == theme.text)
        }
        #expect(accented.palette.light.accentFillInk(contrast: 3) == 0x000000)
    }

    @Test(arguments: [nil, "#f5b942", "#ffffff", "#000000", "#5b9cf6"])
    func `Send, Talk, Stop and switches stay readable in every theme`(accent: String?) {
        for id in OpenClawThemePalette.builtins.keys {
            let palette = OpenClawAppearance.resolve(
                themeID: id, definition: nil, accent: accent, fontUI: nil, fontChat: nil).palette
            for colors in [palette.light, palette.dark] {
                for minimum in [3, 4.5] {
                    #expect(Self.contrast(colors.accentFillInk(contrast: minimum), colors.accentFill) >= minimum)
                }
                let glyph = OpenClawCSSColor(rgb: colors.accentGlyph)
                let wash = glyph.mixed(with: OpenClawCSSColor(rgb: colors.raisedSurface), weight: 0.14)
                #expect(Self.contrast(glyph.hex, wash.hex) >= 3, "\(id)")
                #expect(Self.contrast(colors.switchTrack, 0xFFFFFF) >= 3, "\(id)")
            }
        }
    }

    @Test func `imported themes map shadcn tokens like the Control UI`() throws {
        let palette = try #require(OpenClawThemePalette.custom(definition: [
            "name": "Ocean",
            "light": Self.tokens(background: "#ffffff", card: "#ffffff", primary: "oklch(0.55 0.2 250)"),
            "dark": Self.tokens(background: "hsl(220 20% 10%)", card: "rgb(30 34 42)", primary: "#3b82f6"),
        ]))
        #expect(palette.onlyMode == nil)
        #expect(palette.light.canvas == 0xFFFFFF)
        #expect(palette.light.raisedSurface == 0xFFFFFF)
        #expect(palette.dark.sidebarSurface == 0x14181F)
        #expect(palette.dark.raisedSurface == 0x1E222A)
        #expect(palette.dark.accentFill == 0x3B82F6)
        #expect(palette.light.secondaryText == 0x6B7280)
    }

    @Test func `a theme with one appearance carries it in both`() throws {
        let palette = try #require(OpenClawThemePalette.custom(definition: [
            "dark": Self.tokens(background: "#000000", card: "#111111", primary: "#ffffff"),
        ]))
        #expect(palette.onlyMode == .dark)
        #expect(palette.light == palette.dark)
    }

    @Test func `a custom theme with overflowing colors falls back to native`() {
        let appearance = OpenClawAppearance.resolve(
            themeID: "user/overflow",
            definition: ["light": Self.tokens(background: "oklab(1e200 0 0)", card: "#fff", primary: "#000")],
            fontUI: nil,
            fontChat: nil)
        #expect(appearance.palette == .native)
    }

    @Test func `a custom theme with an unreadable appearance falls back to native`() {
        let appearance = OpenClawAppearance.resolve(
            themeID: "user/ocean",
            definition: [
                "light": Self.tokens(background: "#fff", card: "#fff", primary: "#000"),
                "dark": Self.tokens(background: "color(rec2020 0 0 0)", card: "#111", primary: "#fff"),
            ],
            fontUI: nil,
            fontChat: nil)
        #expect(appearance.palette == .native)
    }

    @Test(arguments: [
        ("#f00", 0xFF0000 as UInt32),
        ("#ff000080", 0xFF0000),
        ("rgb(255, 0, 0)", 0xFF0000),
        ("rgba(0 128 255 / 50%)", 0x0080FF),
        ("rgb(100% 0% 0%)", 0xFF0000),
        ("hsl(120, 100%, 50%)", 0x00FF00),
        ("hsl(0.5turn 100% 50%)", 0x00FFFF),
        ("oklch(0.6279554 0.2576833 29.2338851)", 0xFF0000),
        ("oklab(1 0 0)", 0xFFFFFF),
        ("lab(54.29 80.8 69.89)", 0xFF0000),
        ("lch(100% 0 0)", 0xFFFFFF),
        ("color(srgb 0 0 1)", 0x0000FF),
        ("color(display-p3 1 1 1)", 0xFFFFFF),
        ("white", 0xFFFFFF),
    ])
    func `parses Gateway theme colors`(css: String, hex: UInt32) throws {
        let parsed = try #require(OpenClawCSSColor(css: css)).hex
        for shift: UInt32 in [16, 8, 0] {
            let delta = abs(Int(parsed >> shift & 0xFF) - Int(hex >> shift & 0xFF))
            #expect(delta <= 1, "\(css) -> \(String(parsed, radix: 16))")
        }
    }

    @Test func `reads alpha`() throws {
        #expect(try #require(OpenClawCSSColor(css: "rgba(0, 0, 0, 0.25)")).alpha == 0.25)
        #expect(try #require(OpenClawCSSColor(css: "#00000080")).alpha == 128.0 / 255)
        #expect(try #require(OpenClawCSSColor(css: "transparent")).alpha == 0)
    }

    @Test(arguments: [
        "", "red", "color(a98-rgb 1 1 1)", "rgb(1 2)", "url(x)", "#12345", "oklab(1e200 0 0)", "lab(1e200 0 0)",
    ])
    func `rejects unsupported colors`(css: String) {
        #expect(OpenClawCSSColor(css: css) == nil)
    }

    private static func contrast(_ first: UInt32, _ second: UInt32) -> Double {
        OpenClawThemeColors.contrast(OpenClawThemeColors.luminance(first), OpenClawThemeColors.luminance(second))
    }

    private static func tokens(background: String, card: String, primary: String) -> [String: Any] {
        [
            "background": background, "foreground": "#111827", "card": card, "card-foreground": "#111827",
            "popover": card, "popover-foreground": "#111827", "primary": primary, "primary-foreground": "#ffffff",
            "secondary": "#f3f4f6", "secondary-foreground": "#111827", "muted": "#f3f4f6",
            "muted-foreground": "#6b7280", "accent": primary, "accent-foreground": "#ffffff",
            "destructive": "#ef4444", "destructive-foreground": "#ffffff", "border": "#e5e7eb",
            "input": "#e5e7eb", "ring": primary,
        ]
    }
}
