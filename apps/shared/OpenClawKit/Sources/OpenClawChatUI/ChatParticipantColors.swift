import SwiftUI

/// A person's colors in a shared chat, from the same identity hue as the web
/// (ui/src/lib/identity-avatar.ts, ui/src/lib/chat/participant-colors.ts): a quiet bubble over the
/// canvas, the name in a deeper tone of that hue, and initials on a solid disc.
public enum OpenClawChatParticipantColors {
    /// FNV-1a 32 over UTF-16 code units (src/shared/fnv1a.ts), modulo 360.
    public static func hue(for seed: String) -> Int {
        var hash: UInt32 = 0x811C_9DC5
        for unit in seed.trimmingCharacters(in: .whitespacesAndNewlines).utf16 {
            hash ^= UInt32(unit)
            hash = hash &* 0x0100_0193
        }
        return Int(hash % 360)
    }

    /// Up to two initials from the first two words (ui/src/lib/identity-avatar.ts).
    public static func initials(for name: String) -> String {
        let words = name.split(whereSeparator: \.isWhitespace).prefix(2)
        let initials = words.compactMap(\.first).map { String($0).uppercased() }.joined()
        return initials.isEmpty ? "?" : initials
    }

    public static func bubble(hue: Int, scheme: ColorScheme) -> Color {
        self.colors(hue: hue, scheme: scheme).bubble
    }

    #if os(iOS)
    static func lowestContrastBubble(scheme: ColorScheme) -> Color {
        scheme == .dark ? self.lightestDarkBubble : self.darkestLightBubble
    }

    private static let darkestLightBubble = Self.extremeBubble(scheme: .light)
    private static let lightestDarkBubble = Self.extremeBubble(scheme: .dark)

    private static func extremeBubble(scheme: ColorScheme) -> Color {
        (1..<360).reduce(self.bubble(hue: 0, scheme: scheme)) { current, hue in
            let next = self.bubble(hue: hue, scheme: scheme)
            let isDarker = OpenClawChatTheme.relativeLuminance(of: next) <
                OpenClawChatTheme.relativeLuminance(of: current)
            return isDarker == (scheme == .light) ? next : current
        }
    }
    #endif

    public static func name(hue: Int, scheme: ColorScheme) -> Color {
        self.colors(hue: hue, scheme: scheme).name
    }

    /// HSL(h, 48%, 42%) with white initials; darker only where white would read under 4.5:1.
    public static func initialsFill(hue: Int) -> Color {
        var lightness = 0.42
        while lightness > 0.2, Self.contrastWithWhite(Self.hsl(hue: Double(hue), s: 0.48, l: lightness)) < 4.6 {
            lightness -= 0.005
        }
        let (r, g, b) = Self.hsl(hue: Double(hue), s: 0.48, l: lightness)
        return Color(.sRGB, red: r, green: g, blue: b)
    }

    // MARK: - OKLCH

    private struct Oklch { var l, c, h: Double }

    private static let tones: [ColorScheme: (peerOffset: Double, nameL: Double, nameC: Double)] = [
        .light: (-0.035, 0.46, 0.07),
        .dark: (0.07, 0.79, 0.055),
    ]

    private static func colors(hue: Int, scheme: ColorScheme) -> (bubble: Color, name: Color) {
        let tone = self.tones[scheme] ?? self.tones[.light]!
        let h = self.identityOklchHue(Double(hue))
        let canvas = self.rgbToOklch(self.canvasRGB(scheme))
        let bubble = self.fitSrgb(Oklch(l: canvas.l + tone.peerOffset, c: 0.024, h: h))
        let name = self.fitSrgb(Oklch(l: tone.nameL, c: tone.nameC, h: h))
        return (self.color(bubble), self.color(name))
    }

    private static func canvasRGB(_ scheme: ColorScheme) -> (Double, Double, Double) {
        // OpenClawIOSBrand.canvas: (247, 246, 245) light, (27, 27, 26) dark.
        let channels: (Double, Double, Double) = scheme == .dark ? (27, 27, 26) : (247, 246, 245)
        return (channels.0 / 255, channels.1 / 255, channels.2 / 255)
    }

    private static func linear(_ c: Double) -> Double {
        c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
    }

    private static func encode(_ c: Double) -> Double {
        c <= 0.0031308 ? 12.92 * c : 1.055 * pow(c, 1 / 2.4) - 0.055
    }

    private static func rgbToOklch(_ rgb: (Double, Double, Double)) -> Oklch {
        let (r, g, b) = (self.linear(rgb.0), self.linear(rgb.1), self.linear(rgb.2))
        let l = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
        let m = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
        let s = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
        let a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
        let blue = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
        let c = (a * a + blue * blue).squareRoot()
        let h = c < 1e-7 ? 0 : (atan2(blue, a) * 180 / .pi + 360).truncatingRemainder(dividingBy: 360)
        return Oklch(l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, c: c, h: h)
    }

    private static func linearRGB(_ color: Oklch) -> (Double, Double, Double) {
        let a = color.c * cos(color.h * .pi / 180)
        let b = color.c * sin(color.h * .pi / 180)
        let ll = pow(color.l + 0.3963377774 * a + 0.2158037573 * b, 3)
        let mm = pow(color.l - 0.1055613458 * a - 0.0638541728 * b, 3)
        let ss = pow(color.l - 0.0894841775 * a - 1.291485548 * b, 3)
        return (
            4.0767416621 * ll - 3.3077115913 * mm + 0.2309699292 * ss,
            -1.2684380046 * ll + 2.6097574011 * mm - 0.3413193965 * ss,
            -0.0041960863 * ll - 0.7034186147 * mm + 1.707614701 * ss)
    }

    private static func isSrgb(_ color: Oklch) -> Bool {
        let (r, g, b) = self.linearRGB(color)
        return [r, g, b].allSatisfy { $0 >= 0 && $0 <= 1 }
    }

    /// Lowers chroma until the color fits sRGB, as the web does before the browser sees it.
    private static func fitSrgb(_ color: Oklch) -> Oklch {
        guard !self.isSrgb(color) else { return color }
        var low = 0.0
        var high = color.c
        for _ in 0..<32 {
            let c = (low + high) / 2
            if self.isSrgb(Oklch(l: color.l, c: c, h: color.h)) { low = c } else { high = c }
        }
        return Oklch(l: color.l, c: low, h: color.h)
    }

    private static func color(_ value: Oklch) -> Color {
        let (r, g, b) = self.linearRGB(value)
        return Color(.sRGB, red: self.encode(r), green: self.encode(g), blue: self.encode(b))
    }

    private static func hsl(hue: Double, s: Double, l: Double) -> (Double, Double, Double) {
        let amplitude = s * min(l, 1 - l)
        func channel(_ offset: Double) -> Double {
            let k = (offset + hue / 30).truncatingRemainder(dividingBy: 12)
            return l - amplitude * max(-1, min(k - 3, 9 - k, 1))
        }
        return (channel(0), channel(8), channel(4))
    }

    /// Avatar identity is HSL(h, 48%, 42%); HSL and OKLCH hue angles differ.
    private static func identityOklchHue(_ hue: Double) -> Double {
        self.rgbToOklch(self.hsl(hue: hue, s: 0.48, l: 0.42)).h
    }

    private static func contrastWithWhite(_ rgb: (Double, Double, Double)) -> Double {
        let luminance = 0.2126 * self.linear(rgb.0) + 0.7152 * self.linear(rgb.1) + 0.0722 * self.linear(rgb.2)
        return 1.05 / (luminance + 0.05)
    }
}

/// A person's initials on their identity color.
public struct OpenClawChatPersonInitials: View {
    let name: String
    let hue: Int
    var size: CGFloat = 30

    public init(name: String, hue: Int, size: CGFloat = 30) {
        self.name = name
        self.hue = hue
        self.size = size
    }

    public var body: some View {
        Text(verbatim: OpenClawChatParticipantColors.initials(for: self.name))
            .font(OpenClawChatTypography.avatarMark(diameter: self.size))
            .foregroundStyle(.white)
            .minimumScaleFactor(0.6)
            .frame(width: self.size, height: self.size)
            .background(Circle().fill(OpenClawChatParticipantColors.initialsFill(hue: self.hue)))
            .accessibilityHidden(true)
    }
}
