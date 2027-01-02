import Foundation

/// One appearance of a theme as opaque `0xRRGGBB` sRGB values, named by the native role each color fills.
public struct OpenClawThemeColors: Equatable, Sendable, Codable {
    public var canvas: UInt32
    public var sidebarSurface: UInt32
    public var raisedSurface: UInt32
    public var mutedSurface: UInt32
    public var selection: UInt32
    public var border: UInt32
    public var strongText: UInt32
    public var text: UInt32
    public var secondaryText: UInt32
    public var tertiaryText: UInt32
    public var accent: UInt32
    public var accentFill: UInt32
    public var accentFillForeground: UInt32
    public var switchOn: UInt32

    public init(
        canvas: UInt32,
        sidebarSurface: UInt32,
        raisedSurface: UInt32,
        mutedSurface: UInt32,
        selection: UInt32,
        border: UInt32,
        strongText: UInt32,
        text: UInt32,
        secondaryText: UInt32,
        tertiaryText: UInt32,
        accent: UInt32,
        accentFill: UInt32,
        accentFillForeground: UInt32,
        switchOn: UInt32)
    {
        self.canvas = canvas
        self.sidebarSurface = sidebarSurface
        self.raisedSurface = raisedSurface
        self.mutedSurface = mutedSurface
        self.selection = selection
        self.border = border
        self.strongText = strongText
        self.text = text
        self.secondaryText = secondaryText
        self.tertiaryText = tertiaryText
        self.accent = accent
        self.accentFill = accentFill
        self.accentFillForeground = accentFillForeground
        self.switchOn = switchOn
    }

    /// `accentFillForeground`, or black or white when the theme's ink is under `contrast` on the fill:
    /// 4.5:1 for text, 3:1 for icons.
    public func accentFillInk(contrast: Double) -> UInt32 {
        let fill = Self.luminance(self.accentFill)
        if Self.contrast(Self.luminance(self.accentFillForeground), fill) >= contrast {
            return self.accentFillForeground
        }
        return Self.contrast(1, fill) >= Self.contrast(0, fill) ? 0xFFFFFF : 0x000000
    }

    /// The accent for a glyph on a 14% wash of itself, moved toward the text color until it reads at 3:1.
    public var accentGlyph: UInt32 {
        let surface = OpenClawCSSColor(rgb: self.raisedSurface)
        return Self.shifted(self.accent, toward: self.text) { glyph in
            glyph.mixed(with: surface, weight: 0.14)
        }
    }

    /// `switchOn`, darkened until the system's white switch thumb reads on it at 3:1.
    public var switchTrack: UInt32 {
        Self.shifted(self.switchOn, toward: 0x000000) { _ in .white }
    }

    /// `color` moved toward `target` in tenths until it has 3:1 against `other`.
    private static func shifted(
        _ color: UInt32,
        toward target: UInt32,
        against other: (OpenClawCSSColor) -> OpenClawCSSColor) -> UInt32
    {
        let target = OpenClawCSSColor(rgb: target)
        for share in stride(from: 0.0, to: 1, by: 0.1) {
            let shifted = target.mixed(with: OpenClawCSSColor(rgb: color), weight: share)
            if self.contrast(self.luminance(shifted.hex), self.luminance(other(shifted).hex)) >= 3 {
                return shifted.hex
            }
        }
        return target.hex
    }

    static func luminance(_ hex: UInt32) -> Double {
        func linear(_ shift: UInt32) -> Double {
            let channel = Double(hex >> shift & 0xFF) / 255
            return channel <= 0.04045 ? channel / 12.92 : pow((channel + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * linear(16) + 0.7152 * linear(8) + 0.0722 * linear(0)
    }

    static func contrast(_ first: Double, _ second: Double) -> Double {
        (max(first, second) + 0.05) / (min(first, second) + 0.05)
    }
}

/// A theme's light and dark colors. A theme that ships one appearance carries it in both, with `onlyMode` set.
public struct OpenClawThemePalette: Equatable, Sendable, Codable {
    public enum Mode: String, Sendable, Codable {
        case light
        case dark
    }

    public var light: OpenClawThemeColors
    public var dark: OpenClawThemeColors
    public var onlyMode: Mode?

    public init(light: OpenClawThemeColors, dark: OpenClawThemeColors, onlyMode: Mode? = nil) {
        self.light = light
        self.dark = dark
        self.onlyMode = onlyMode
    }

    public func colors(dark isDark: Bool) -> OpenClawThemeColors {
        isDark ? self.dark : self.light
    }

    /// The palette with the person's accent in place of the theme's.
    func accented(_ accent: UInt32) -> OpenClawThemePalette {
        var palette = self
        for mode in [\OpenClawThemePalette.light, \.dark] {
            palette[keyPath: mode].accent = accent
            palette[keyPath: mode].accentFill = accent
            palette[keyPath: mode].switchOn = accent
        }
        return palette
    }

    /// The iOS app's own palette: warm neutral surfaces with the brand red, for Claw and when no theme applies.
    public static let native = OpenClawThemePalette(
        light: OpenClawThemeColors(
            canvas: 0xF7F6F5,
            sidebarSurface: 0xF5F4F3,
            raisedSurface: 0xFBFAFA,
            mutedSurface: 0xEFEEED,
            selection: 0xE3E2E1,
            border: 0xE9E8E7,
            strongText: 0x20201E,
            text: 0x353531,
            secondaryText: 0x5E5E58,
            tertiaryText: 0x8B8A84,
            accent: 0xCD3535,
            accentFill: 0xCD3535,
            accentFillForeground: 0xFFFFFF,
            switchOn: 0xC8283F),
        dark: OpenClawThemeColors(
            canvas: 0x1B1B1A,
            sidebarSurface: 0x232322,
            raisedSurface: 0x2B2B29,
            mutedSurface: 0x232322,
            selection: 0x323231,
            border: 0x323231,
            strongText: 0xF3F3EE,
            text: 0xDDDDD7,
            secondaryText: 0xA09F98,
            tertiaryText: 0x85847E,
            accent: 0xCD3535,
            accentFill: 0xCD3535,
            accentFillForeground: 0xFFFFFF,
            switchOn: 0xE54B5A))

    /// Maps an imported or plugin theme definition (shadcn-style tokens) the way the Control UI does in
    /// `ui/src/app/theme-palette.ts`. Returns nil when a required color is missing or uses an unsupported space
    /// in either mode, so an unreadable mode never passes for one the theme does not ship.
    public static func custom(definition: [String: Any]) -> OpenClawThemePalette? {
        let modes = ["light", "dark"].map { definition[$0] as? [String: Any] }
        let colors = modes.map { $0.flatMap(Self.customColors(_:)) }
        guard zip(modes, colors).allSatisfy({ ($0 == nil) == ($1 == nil) }) else { return nil }
        switch (colors[0], colors[1]) {
        case let (light?, dark?): return OpenClawThemePalette(light: light, dark: dark)
        case let (light?, nil): return OpenClawThemePalette(light: light, dark: light, onlyMode: .light)
        case let (nil, dark?): return OpenClawThemePalette(light: dark, dark: dark, onlyMode: .dark)
        case (nil, nil): return nil
        }
    }

    private static func customColors(_ tokens: [String: Any]) -> OpenClawThemeColors? {
        func color(_ key: String) -> OpenClawCSSColor? {
            (tokens[key] as? String).flatMap(OpenClawCSSColor.init(css:))
        }
        guard let backgroundColor = color("background"),
              let foregroundColor = color("foreground"),
              let cardColor = color("card"),
              let mutedColor = color("muted"),
              let mutedForegroundColor = color("muted-foreground"),
              let borderColor = color("border"),
              let accentColor = color("accent"),
              let primaryColor = color("primary"),
              let primaryForegroundColor = color("primary-foreground")
        else { return nil }
        let background = backgroundColor.over(.white)
        let card = cardColor.over(background)
        let canvas = background.mixed(with: card, weight: 0.92)
        let foreground = foregroundColor.over(canvas)
        let muted = mutedColor.over(canvas)
        let primary = primaryColor.over(canvas)
        return OpenClawThemeColors(
            canvas: canvas.hex,
            sidebarSurface: background.hex,
            raisedSurface: card.hex,
            mutedSurface: muted.hex,
            selection: muted.mixed(with: foreground, weight: 0.9).hex,
            border: borderColor.over(canvas).hex,
            strongText: foreground.hex,
            text: foreground.hex,
            secondaryText: mutedForegroundColor.over(canvas).hex,
            tertiaryText: foreground.mixed(with: canvas, weight: 0.484).hex,
            accent: accentColor.over(canvas).hex,
            accentFill: primary.hex,
            accentFillForeground: primaryForegroundColor.over(primary).hex,
            switchOn: primary.hex)
    }
}

/// A CSS color in sRGB with straight alpha. Parses the color syntaxes the Gateway accepts for theme palettes
/// except `a98-rgb`, `prophoto-rgb` and `rec2020`; out-of-gamut results are clipped.
struct OpenClawCSSColor: Equatable {
    var red: Double
    var green: Double
    var blue: Double
    var alpha: Double

    static let white = OpenClawCSSColor(red: 1, green: 1, blue: 1, alpha: 1)

    init(red: Double, green: Double, blue: Double, alpha: Double = 1) {
        self.red = red
        self.green = green
        self.blue = blue
        self.alpha = alpha
    }

    init(rgb: UInt32) {
        self.init(
            red: Double(rgb >> 16 & 0xFF) / 255,
            green: Double(rgb >> 8 & 0xFF) / 255,
            blue: Double(rgb & 0xFF) / 255)
    }

    var hex: UInt32 {
        func channel(_ value: Double) -> UInt32 {
            UInt32((min(max(value, 0), 1) * 255).rounded())
        }
        return channel(self.red) << 16 | channel(self.green) << 8 | channel(self.blue)
    }

    func over(_ background: OpenClawCSSColor) -> OpenClawCSSColor {
        OpenClawCSSColor(
            red: self.red * self.alpha + background.red * (1 - self.alpha),
            green: self.green * self.alpha + background.green * (1 - self.alpha),
            blue: self.blue * self.alpha + background.blue * (1 - self.alpha))
    }

    /// `color-mix(in srgb, self weight, other)` for opaque colors.
    func mixed(with other: OpenClawCSSColor, weight: Double) -> OpenClawCSSColor {
        OpenClawCSSColor(
            red: self.red * weight + other.red * (1 - weight),
            green: self.green * weight + other.green * (1 - weight),
            blue: self.blue * weight + other.blue * (1 - weight))
    }

    init?(css raw: String) {
        let value = raw.trimmingCharacters(in: .whitespaces).lowercased()
        switch value {
        case "transparent": self.init(red: 0, green: 0, blue: 0, alpha: 0)
        case "black": self.init(red: 0, green: 0, blue: 0)
        case "white": self.init(red: 1, green: 1, blue: 1)
        default:
            if value.hasPrefix("#") {
                self.init(hex: value.dropFirst())
            } else {
                self.init(function: value)
            }
        }
    }

    private init?(hex: Substring) {
        let digits = hex.count <= 4 ? String(hex.flatMap { [$0, $0] }) : String(hex)
        guard [6, 8].contains(digits.count), let packed = UInt64(digits, radix: 16) else { return nil }
        let value = digits.count == 6 ? packed << 8 | 0xFF : packed
        self.init(
            red: Double(value >> 24 & 0xFF) / 255,
            green: Double(value >> 16 & 0xFF) / 255,
            blue: Double(value >> 8 & 0xFF) / 255,
            alpha: Double(value & 0xFF) / 255)
    }

    private init?(function value: String) {
        guard value.hasSuffix(")"), let open = value.firstIndex(of: "(") else { return nil }
        let name = String(value[..<open])
        let body = value[value.index(after: open)..<value.index(before: value.endIndex)]
        var parts = body.replacingOccurrences(of: ",", with: " ")
            .replacingOccurrences(of: "/", with: " / ")
            .split(separator: " ")
            .map(String.init)
        var alpha = 1.0
        if let slash = parts.firstIndex(of: "/") {
            guard slash == parts.count - 2, let parsed = Self.number(parts[slash + 1], percentScale: 1) else {
                return nil
            }
            alpha = parsed
            parts.removeSubrange(slash...)
        } else if parts.count == 4, ["rgb", "rgba", "hsl", "hsla"].contains(name) {
            guard let parsed = Self.number(parts[3], percentScale: 1) else { return nil }
            alpha = parsed
            parts.removeLast()
        }
        var space = name
        if name == "color" {
            guard parts.count == 4 else { return nil }
            space = parts.removeFirst()
        }
        guard parts.count == 3,
              let rgb = Self.srgb(space: space, components: parts),
              [rgb.0, rgb.1, rgb.2, alpha].allSatisfy(\.isFinite)
        else { return nil }
        self.init(red: rgb.0, green: rgb.1, blue: rgb.2, alpha: min(max(alpha, 0), 1))
    }

    private static func srgb(space: String, components c: [String]) -> (Double, Double, Double)? {
        switch space {
        case "rgb", "rgba":
            guard let r = number(c[0], percentScale: 255), let g = number(c[1], percentScale: 255),
                  let b = number(c[2], percentScale: 255) else { return nil }
            return (r / 255, g / 255, b / 255)
        case "hsl", "hsla":
            guard let h = hue(c[0]), let s = number(c[1], percentScale: 100),
                  let l = number(c[2], percentScale: 100) else { return nil }
            return self.hslToRGB(hue: h, saturation: s / 100, lightness: l / 100)
        case "oklab":
            guard let l = number(c[0], percentScale: 1), let a = number(c[1], percentScale: 0.4),
                  let b = number(c[2], percentScale: 0.4) else { return nil }
            return self.oklabToSRGB(l: l, a: a, b: b)
        case "oklch":
            guard let l = number(c[0], percentScale: 1), let chroma = number(c[1], percentScale: 0.4),
                  let h = hue(c[2]) else { return nil }
            let radians = h * .pi / 180
            return self.oklabToSRGB(l: l, a: chroma * cos(radians), b: chroma * sin(radians))
        case "lab":
            guard let l = number(c[0], percentScale: 100), let a = number(c[1], percentScale: 125),
                  let b = number(c[2], percentScale: 125) else { return nil }
            return self.labToSRGB(l: l, a: a, b: b)
        case "lch":
            guard let l = number(c[0], percentScale: 100), let chroma = number(c[1], percentScale: 150),
                  let h = hue(c[2]) else { return nil }
            let radians = h * .pi / 180
            return self.labToSRGB(l: l, a: chroma * cos(radians), b: chroma * sin(radians))
        case "srgb", "srgb-linear", "display-p3", "xyz", "xyz-d50", "xyz-d65":
            guard let x = number(c[0], percentScale: 1), let y = number(c[1], percentScale: 1),
                  let z = number(c[2], percentScale: 1) else { return nil }
            switch space {
            case "srgb": return (x, y, z)
            case "srgb-linear": return (self.gamma(x), self.gamma(y), self.gamma(z))
            case "display-p3":
                let xyz = self.multiply(self.displayP3ToXYZ, (self.linear(x), self.linear(y), self.linear(z)))
                return self.xyzD65ToSRGB(xyz)
            case "xyz-d50": return self.xyzD65ToSRGB(self.multiply(self.d50ToD65, (x, y, z)))
            default: return self.xyzD65ToSRGB((x, y, z))
            }
        default:
            return nil
        }
    }

    /// A component as a plain number, with `percentScale` as its value at 100%.
    private static func number(_ token: String, percentScale: Double) -> Double? {
        if token.hasSuffix("%") {
            return Double(token.dropLast()).map { $0 / 100 * percentScale }
        }
        return Double(token)
    }

    private static func hue(_ token: String) -> Double? {
        for (unit, scale) in [("grad", 0.9), ("turn", 360.0), ("rad", 180 / Double.pi), ("deg", 1.0)]
            where token.hasSuffix(unit)
        {
            return Double(token.dropLast(unit.count)).map { $0 * scale }
        }
        return Double(token)
    }

    private static func hslToRGB(hue: Double, saturation: Double, lightness: Double) -> (Double, Double, Double) {
        let h = (hue.truncatingRemainder(dividingBy: 360) + 360).truncatingRemainder(dividingBy: 360)
        func channel(_ n: Double) -> Double {
            let k = (n + h / 30).truncatingRemainder(dividingBy: 12)
            let a = saturation * min(lightness, 1 - lightness)
            return lightness - a * max(-1, min(k - 3, 9 - k, 1))
        }
        return (channel(0), channel(8), channel(4))
    }

    private static func oklabToSRGB(l: Double, a: Double, b: Double) -> (Double, Double, Double) {
        let lms = (
            pow(l + 0.3963377774 * a + 0.2158037573 * b, 3),
            pow(l - 0.1055613458 * a - 0.0638541728 * b, 3),
            pow(l - 0.0894841775 * a - 1.2914855480 * b, 3))
        let linearRGB = self.multiply([
            [4.0767416621, -3.3077115913, 0.2309699292],
            [-1.2684380046, 2.6097574011, -0.3413193965],
            [-0.0041960863, -0.7034186147, 1.7076147010],
        ], lms)
        return (self.gamma(linearRGB.0), self.gamma(linearRGB.1), self.gamma(linearRGB.2))
    }

    private static func labToSRGB(l: Double, a: Double, b: Double) -> (Double, Double, Double) {
        let epsilon = 216.0 / 24389, kappa = 24389.0 / 27
        let fy = (l + 16) / 116, fx = fy + a / 500, fz = fy - b / 200
        let xr = pow(fx, 3) > epsilon ? pow(fx, 3) : (116 * fx - 16) / kappa
        let yr = l > kappa * epsilon ? pow(fy, 3) : l / kappa
        let zr = pow(fz, 3) > epsilon ? pow(fz, 3) : (116 * fz - 16) / kappa
        let d50 = (xr * 0.3457 / 0.3585, yr, zr * (1 - 0.3457 - 0.3585) / 0.3585)
        return self.xyzD65ToSRGB(self.multiply(self.d50ToD65, d50))
    }

    private static func xyzD65ToSRGB(_ xyz: (Double, Double, Double)) -> (Double, Double, Double) {
        let rgb = self.multiply([
            [3.2409699419045226, -1.537383177570094, -0.4986107602930034],
            [-0.9692436362808796, 1.8759675015077202, 0.04155505740717559],
            [0.05563007969699366, -0.20397695888897652, 1.0569715142428786],
        ], xyz)
        return (self.gamma(rgb.0), self.gamma(rgb.1), self.gamma(rgb.2))
    }

    private static let d50ToD65: [[Double]] = [
        [0.955473421488075, -0.02309845494876471, 0.06325924320057072],
        [-0.0283697093338637, 1.0099953980813041, 0.021041441191917323],
        [0.012314014864481998, -0.020507649298898964, 1.330365926242124],
    ]

    private static let displayP3ToXYZ: [[Double]] = [
        [0.4865709486482162, 0.26566769316909306, 0.19821728523436247],
        [0.2289745640697488, 0.6917385218365064, 0.079286914093745],
        [0.0, 0.04511338185890264, 1.043944368900976],
    ]

    private static func multiply(_ m: [[Double]], _ v: (Double, Double, Double)) -> (Double, Double, Double) {
        (
            m[0][0] * v.0 + m[0][1] * v.1 + m[0][2] * v.2,
            m[1][0] * v.0 + m[1][1] * v.1 + m[1][2] * v.2,
            m[2][0] * v.0 + m[2][1] * v.1 + m[2][2] * v.2)
    }

    private static func linear(_ value: Double) -> Double {
        let magnitude = abs(value)
        let result = magnitude <= 0.04045 ? magnitude / 12.92 : pow((magnitude + 0.055) / 1.055, 2.4)
        return value < 0 ? -result : result
    }

    private static func gamma(_ value: Double) -> Double {
        let magnitude = abs(value)
        let result = magnitude <= 0.0031308 ? 12.92 * magnitude : 1.055 * pow(magnitude, 1 / 2.4) - 0.055
        return value < 0 ? -result : result
    }
}
