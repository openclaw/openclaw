import OpenClawKit
import SwiftUI
import Synchronization

extension EnvironmentValues {
    @Entry public var openClawChatDesktopLayout = false
}

#if os(macOS)
import AppKit
#else
import UIKit
#endif

#if os(macOS)
extension NSAppearance {
    fileprivate var isDarkAqua: Bool {
        self.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
    }
}
#endif

public enum OpenClawChatTheme {
    public static func desktopCanvas(in colorScheme: ColorScheme) -> Color {
        colorScheme == .dark
            ? Color(.sRGB, red: 14 / 255.0, green: 16 / 255.0, blue: 21 / 255.0)
            : Color(.sRGB, red: 250 / 255.0, green: 249 / 255.0, blue: 247 / 255.0)
    }

    public static func desktopComposer(in colorScheme: ColorScheme) -> Color {
        colorScheme == .dark
            ? Color(.sRGB, red: 25 / 255.0, green: 28 / 255.0, blue: 36 / 255.0)
            : .white
    }

    public static func desktopAccent(in colorScheme: ColorScheme) -> Color {
        colorScheme == .dark
            ? Color(.sRGB, red: 255 / 255.0, green: 92 / 255.0, blue: 92 / 255.0)
            : Color(.sRGB, red: 189 / 255.0, green: 69 / 255.0, blue: 49 / 255.0)
    }

    public static func desktopPrimary(in colorScheme: ColorScheme) -> Color {
        colorScheme == .dark
            ? Color(.sRGB, red: 209 / 255.0, green: 60 / 255.0, blue: 60 / 255.0)
            : self.desktopAccent(in: colorScheme)
    }

    public static func desktopText(in colorScheme: ColorScheme, contrast: ColorSchemeContrast) -> Color {
        if contrast == .increased {
            return colorScheme == .dark
                ? Color(.sRGB, red: 238 / 255.0, green: 239 / 255.0, blue: 241 / 255.0)
                : Color(.sRGB, red: 32 / 255.0, green: 33 / 255.0, blue: 36 / 255.0)
        }
        return colorScheme == .dark
            ? Color(.sRGB, red: 200 / 255.0, green: 200 / 255.0, blue: 204 / 255.0)
            : Color(.sRGB, red: 64 / 255.0, green: 60 / 255.0, blue: 53 / 255.0)
    }

    /// The user bubble: a muted accent tint over the canvas, like the web `--chat-participant-surface`
    /// (ui/src/lib/chat/participant-colors.ts:97-100). Bound the accent contribution so even its
    /// lightest/darkest extremes retain reading contrast for label-coloured text.
    static func userBubbleSurface(in colorScheme: ColorScheme, accent: Color?, author: ChatPeerAuthor? = nil) -> Color {
        switch author {
        case let .person(_, hue): return OpenClawChatParticipantColors.bubble(hue: hue, scheme: colorScheme)
        case .agent, .awaitingViewer, .unattributed: return self.assistantBubble
        case nil: break
        }
        #if os(iOS)
        let traits = UITraitCollection(userInterfaceStyle: colorScheme == .dark ? .dark : .light)
        return Color(uiColor: OpenClawIOSBrand.canvas.resolvedColor(with: traits))
            .mix(with: accent ?? Color(uiColor: OpenClawIOSBrand.accent), by: 0.15, in: .device)
        #else
        return self.desktopCanvas(in: colorScheme)
            .mix(with: accent ?? self.desktopAccent(in: colorScheme), by: 0.15, in: .device)
        #endif
    }

    #if !os(macOS)
    #if !os(iOS)
    private enum IOSPalette {
        static let lightCanvasTop = UIColor(red: 246 / 255.0, green: 247 / 255.0, blue: 249 / 255.0, alpha: 1)
        static let lightCanvasMiddle = UIColor(red: 250 / 255.0, green: 251 / 255.0, blue: 252 / 255.0, alpha: 1)
        static let lightCanvasBottom = UIColor.white
        static let lightAccent = UIColor(red: 220 / 255.0, green: 38 / 255.0, blue: 38 / 255.0, alpha: 1)
        static let darkCanvasTop = UIColor(red: 12 / 255.0, green: 13 / 255.0, blue: 15 / 255.0, alpha: 1)
        static let darkCanvasMiddle = UIColor(red: 7 / 255.0, green: 8 / 255.0, blue: 10 / 255.0, alpha: 1)
        static let darkCanvasBottom = UIColor(red: 4 / 255.0, green: 5 / 255.0, blue: 6 / 255.0, alpha: 1)
        static let darkPanel = UIColor(red: 10 / 255.0, green: 12 / 255.0, blue: 14 / 255.0, alpha: 1)
        static let darkPanelRaised = UIColor(red: 17 / 255.0, green: 18 / 255.0, blue: 21 / 255.0, alpha: 1)
        static let darkComposer = UIColor(red: 24 / 255.0, green: 25 / 255.0, blue: 28 / 255.0, alpha: 1)
        static let darkAccent = UIColor(red: 198 / 255.0, green: 49 / 255.0, blue: 42 / 255.0, alpha: 1)
    }
    #endif

    private static func adaptiveColor(
        light: UIColor,
        dark: UIColor) -> Color
    {
        Color(uiColor: UIColor { traits in
            (traits.userInterfaceStyle == .dark ? dark : light).resolvedColor(with: traits)
        })
    }
    #endif

    #if os(iOS)
    /// Cards and assistant bubbles: the muted surface in light mode and the raised surface in dark mode.
    private static var cardSurface: Color {
        self.adaptiveColor(light: OpenClawIOSBrand.mutedSurface, dark: OpenClawIOSBrand.raisedSurface)
    }

    private static func traits(_ scheme: ColorScheme) -> UITraitCollection {
        UITraitCollection(userInterfaceStyle: scheme == .dark ? .dark : .light)
    }
    #endif

    #if os(macOS)
    static func resolvedAssistantBubbleColor(for appearance: NSAppearance) -> NSColor {
        // NSColor semantic colors don't reliably resolve for arbitrary NSAppearance in SwiftPM.
        // Use explicit light/dark values so the bubble updates when the system appearance flips.
        appearance.isDarkAqua
            ? NSColor(calibratedWhite: 0.18, alpha: 0.88)
            : NSColor(calibratedWhite: 0.94, alpha: 0.92)
    }

    static let assistantBubbleDynamicNSColor = NSColor(
        name: NSColor.Name("OpenClawChatTheme.assistantBubble"),
        dynamicProvider: resolvedAssistantBubbleColor(for:))
    #endif

    @ViewBuilder
    static var background: some View {
        #if os(macOS)
        // Plain material so the chat reads as a native surface; the window
        // (or the anchored panel's effect view) supplies the vibrancy.
        Rectangle()
            .fill(.ultraThinMaterial)
        #elseif os(iOS)
        Color(uiColor: OpenClawIOSBrand.canvas)
        #else
        ZStack {
            LinearGradient(
                colors: [
                    self.adaptiveColor(
                        light: IOSPalette.lightCanvasTop,
                        dark: IOSPalette.darkCanvasTop),
                    self.adaptiveColor(
                        light: IOSPalette.lightCanvasMiddle,
                        dark: IOSPalette.darkCanvasMiddle),
                    self.adaptiveColor(
                        light: IOSPalette.lightCanvasBottom,
                        dark: IOSPalette.darkCanvasBottom),
                ],
                startPoint: .topLeading,
                endPoint: .bottomTrailing)
        }
        #endif
    }

    static var subtleCard: AnyShapeStyle {
        #if os(macOS)
        AnyShapeStyle(.ultraThinMaterial)
        #elseif os(iOS)
        AnyShapeStyle(self.cardSurface)
        #else
        AnyShapeStyle(self.adaptiveColor(light: .tertiarySystemBackground, dark: IOSPalette.darkPanelRaised))
        #endif
    }

    #if os(iOS)
    static var contentBlock: Color {
        Color(uiColor: OpenClawIOSBrand.mutedSurface)
    }
    #endif

    static var userBubble: Color {
        #if os(macOS)
        // Follow the user's system accent; hosts can still override per-view
        // with `userAccent` (e.g. the seam color in the desktop app).
        Color(nsColor: .controlAccentColor)
        #elseif os(iOS)
        Color(uiColor: OpenClawIOSBrand.accent)
        #else
        self.adaptiveColor(
            light: IOSPalette.lightAccent,
            dark: IOSPalette.darkAccent)
        #endif
    }

    static var accent: Color {
        self.userBubble
    }

    #if os(iOS)
    /// Filled primary buttons use ink, not the accent; Talk and Send keep the accent.
    static var prominentFill: Color {
        Color(uiColor: OpenClawIOSBrand.prominentFill)
    }

    static var prominentForeground: Color {
        Color(uiColor: OpenClawIOSBrand.prominentForeground)
    }

    #endif

    /// The Talk and Send disc: the person's accent on iOS, or the theme's.
    static var composerAction: Color {
        #if os(iOS)
        Color(uiColor: OpenClawIOSBrand.accentFill)
        #else
        self.accent
        #endif
    }

    /// Icons on `composerAction`: light or dark, whichever reads on that accent.
    static var composerActionInk: Color {
        #if os(iOS)
        Color(uiColor: OpenClawIOSBrand.accentFillGlyph)
        #else
        .white
        #endif
    }

    /// Unread marks use the accent on iOS, where the app's default tint is neutral ink; elsewhere they
    /// follow the tint.
    static var unreadMark: AnyShapeStyle {
        #if os(iOS)
        AnyShapeStyle(self.accent)
        #else
        AnyShapeStyle(.tint)
        #endif
    }

    static var danger: Color {
        #if os(macOS)
        Color(nsColor: .systemRed)
        #else
        Color(uiColor: .systemRed)
        #endif
    }

    static var muted: Color {
        #if os(iOS)
        Color(uiColor: OpenClawIOSBrand.secondaryText)
        #else
        .secondary
        #endif
    }

    #if os(iOS)
    struct MessageLinks {
        private var known: [ColorScheme: (accent: Color?, palette: OpenClawThemePalette, link: Color)] = [:]

        mutating func link(
            in scheme: ColorScheme,
            accent: Color?,
            palette: OpenClawThemePalette,
            search: () -> Color) -> Color
        {
            if let known = self.known[scheme], known.accent == accent, known.palette == palette { return known.link }
            let link = search()
            self.known[scheme] = (accent, palette, link)
            return link
        }
    }

    private static let messageLinks = Mutex(MessageLinks())

    static func messageLink(in scheme: ColorScheme, accent: Color?) -> Color {
        let palette = OpenClawAppearanceStore.shared.appearance.palette
        return self.messageLinks.withLock {
            $0.link(in: scheme, accent: accent, palette: palette) {
                self.readableMessageLink(in: scheme, accent: accent, palette: palette)
            }
        }
    }

    private static func readableMessageLink(
        in scheme: ColorScheme,
        accent: Color?,
        palette: OpenClawThemePalette) -> Color
    {
        let traits = self.traits(scheme)
        let ink = Color(uiColor: OpenClawIOSBrand.text.resolvedColor(with: traits))
        let isBrand = palette == .native && accent.map { UIColor($0) == OpenClawIOSBrand.accent } ?? true
        let base = isBrand && scheme == .dark ? self.desktopAccent(in: scheme) : accent ?? self.accent
        let surfaces = [
            self.userBubbleSurface(in: scheme, accent: accent),
            self.resourceSurface(in: scheme, accent: accent),
            Color(uiColor: (scheme == .dark ? OpenClawIOSBrand.raisedSurface : OpenClawIOSBrand.mutedSurface)
                .resolvedColor(with: traits)),
            OpenClawChatParticipantColors.lowestContrastBubble(scheme: scheme),
        ]
        var link = base
        for share in stride(from: 0.2, through: 0.95, by: 0.05) {
            link = base.mix(with: ink, by: share, in: .device)
            if surfaces.allSatisfy({ self.contrast(link, $0) >= 4.5 }) { break }
        }
        return link
    }

    static func resourceSurface(in scheme: ColorScheme, accent: Color?) -> Color {
        let surface = OpenClawIOSBrand.mutedSurface.resolvedColor(with: self.traits(scheme))
        return (scheme == .dark ? Color(uiColor: surface) : .white)
            .mix(with: accent ?? self.accent, by: scheme == .dark ? 0.08 : 0.1, in: .device)
    }

    private static func contrast(_ first: Color, _ second: Color) -> Double {
        let luminances = [self.relativeLuminance(of: first), self.relativeLuminance(of: second)].sorted()
        return (luminances[1] + 0.05) / (luminances[0] + 0.05)
    }

    static var placeholder: Color {
        Color(uiColor: OpenClawIOSBrand.tertiaryText)
    }

    static var switchOn: Color {
        Color(uiColor: OpenClawIOSBrand.switchOn)
    }
    #endif

    static var warning: Color {
        #if os(macOS)
        Color(nsColor: .systemOrange)
        #else
        Color(uiColor: .systemOrange)
        #endif
    }

    static var success: Color {
        #if os(macOS)
        Color(nsColor: .systemGreen)
        #else
        Color(uiColor: .systemGreen)
        #endif
    }

    static var assistantBubble: Color {
        #if os(macOS)
        Color(nsColor: self.assistantBubbleDynamicNSColor)
        #elseif os(iOS)
        self.cardSurface
        #else
        // Neutral raised surface for diagrams, notices and swarm rows on the white chat canvas.
        self.adaptiveColor(light: .systemGray5, dark: IOSPalette.darkPanelRaised)
        #endif
    }

    static var userText: Color {
        .white
    }

    /// Readable ink for text rendered on a host-supplied user accent. Mirrors the
    /// Control UI accent contract (ui/src/app/control-ui-presentation.ts): WCAG
    /// relative luminance, black/white reach equal contrast at 0.179. Without it,
    /// light accents like #fbbf24 render unreadable fixed-white user text.
    static func userText(on accent: Color?) -> Color {
        guard let accent else { return self.userText }
        return self.relativeLuminance(of: accent) > 0.179 ? .black : .white
    }

    static func relativeLuminance(of color: Color) -> Double {
        var red: CGFloat = 0
        var green: CGFloat = 0
        var blue: CGFloat = 0
        var alpha: CGFloat = 0
        #if os(macOS)
        guard let rgb = NSColor(color).usingColorSpace(.sRGB) else { return 0 }
        rgb.getRed(&red, green: &green, blue: &blue, alpha: &alpha)
        #else
        guard UIColor(color).getRed(&red, green: &green, blue: &blue, alpha: &alpha) else { return 0 }
        #endif
        func linear(_ channel: CGFloat) -> Double {
            let c = Double(channel)
            return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)
    }

    static var assistantText: Color {
        #if os(macOS)
        Color(nsColor: .labelColor)
        #elseif os(iOS)
        Color(uiColor: OpenClawIOSBrand.text)
        #else
        Color(uiColor: .label)
        #endif
    }

    #if os(iOS)
    /// The chat canvas for UIKit surfaces that sit on it (the image viewer).
    static var canvasUIColor: UIColor {
        OpenClawIOSBrand.canvas
    }
    #endif

    static var composerBackground: AnyShapeStyle {
        #if os(macOS)
        AnyShapeStyle(.ultraThinMaterial)
        #elseif os(iOS)
        AnyShapeStyle(Color(uiColor: OpenClawIOSBrand.canvas))
        #else
        AnyShapeStyle(self.adaptiveColor(light: .secondarySystemGroupedBackground, dark: IOSPalette.darkPanel))
        #endif
    }

    static var composerField: AnyShapeStyle {
        #if os(macOS)
        AnyShapeStyle(.thinMaterial)
        #elseif os(iOS)
        AnyShapeStyle(Color(uiColor: OpenClawIOSBrand.raisedSurface))
        #else
        AnyShapeStyle(self.adaptiveColor(light: .secondarySystemBackground, dark: IOSPalette.darkComposer))
        #endif
    }

    static var composerBorder: Color {
        #if os(macOS)
        Color(nsColor: .separatorColor).opacity(0.6)
        #elseif os(iOS)
        Color(uiColor: OpenClawIOSBrand.border)
        #else
        self.adaptiveColor(light: .separator, dark: UIColor.white.withAlphaComponent(0.14))
        #endif
    }

    static var divider: Color {
        #if os(iOS)
        Color(uiColor: OpenClawIOSBrand.border)
        #else
        Color.secondary.opacity(0.2)
        #endif
    }
}

enum OpenClawPlatformImageFactory {
    static func image(_ image: OpenClawPlatformImage) -> Image {
        #if os(macOS)
        Image(nsImage: image)
        #else
        Image(uiImage: image)
        #endif
    }
}
