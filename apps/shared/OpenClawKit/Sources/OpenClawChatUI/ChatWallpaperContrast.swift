import Foundation
import OpenClawKit
#if canImport(UIKit)
import UIKit
#endif

/// Port of the Dashboard's `backgroundImageOpacityLimit`
/// (`ui/src/components/session-background-contrast.ts`). Finds the largest
/// artwork opacity at which every chat text color keeps at least
/// `minimumContrast` against any possible image pixel, bounded by `cap`.
///
/// The search blends the canvas toward pure black and pure white so it bounds
/// every pixel a photograph can contain rather than sampling one image, and
/// never demands more contrast than a text color already has on the plain
/// canvas (an imported palette below AA keeps its existing contrast).
enum ChatWallpaperContrast {
    /// Mirrors `BACKGROUND_IMAGE_OPACITY_CAP`: custom artwork never renders
    /// more opaque than this regardless of the palette.
    static let imageOpacityCap: Double = 0.32

    /// WCAG AA for body text.
    static let defaultMinimumContrast: Double = 4.5

    struct RGB: Equatable, Sendable {
        var red: Double
        var green: Double
        var blue: Double
        /// 0...255; 255 is opaque.
        var alpha: Double

        init(red: Double, green: Double, blue: Double, alpha: Double = 255) {
            self.red = red
            self.green = green
            self.blue = blue
            self.alpha = alpha
        }

        /// The surface pulled toward one channel extreme by `opacity`, the
        /// worst-case pixel under an artwork of that opacity.
        func blend(toward channel: Double, opacity: Double) -> RGB {
            RGB(
                red: self.red * (1 - opacity) + channel * opacity,
                green: self.green * (1 - opacity) + channel * opacity,
                blue: self.blue * (1 - opacity) + channel * opacity)
        }
    }

    /// WCAG relative luminance.
    static func luminance(_ color: RGB) -> Double {
        func linear(_ value: Double) -> Double {
            let channel = value / 255
            return channel <= 0.04045 ? channel / 12.92 : pow((channel + 0.055) / 1.055, 2.4)
        }
        return linear(color.red) * 0.2126 + linear(color.green) * 0.7152 + linear(color.blue) * 0.0722
    }

    /// WCAG contrast ratio.
    static func contrast(_ first: RGB, _ second: RGB) -> Double {
        let firstLuminance = self.luminance(first)
        let secondLuminance = self.luminance(second)
        return (max(firstLuminance, secondLuminance) + 0.05)
            / (min(firstLuminance, secondLuminance) + 0.05)
    }

    /// Foreground over background, honoring the foreground's alpha.
    static func composite(_ foreground: RGB, over background: RGB) -> RGB {
        let alpha = foreground.alpha / 255
        return RGB(
            red: foreground.red * alpha + background.red * (1 - alpha),
            green: foreground.green * alpha + background.green * (1 - alpha),
            blue: foreground.blue * alpha + background.blue * (1 - alpha))
    }

    static func preservesContrast(
        opacity: Double, surface: RGB, foregrounds: [RGB], minimumContrast: Double) -> Bool
    {
        foregrounds.allSatisfy { foreground in
            let target = min(minimumContrast, self.contrast(surface, self.composite(foreground, over: surface)))
            let darkest = surface.blend(toward: 0, opacity: opacity)
            let lightest = surface.blend(toward: 255, opacity: opacity)
            let low = self.luminance(darkest)
            let high = self.luminance(lightest)
            // Alpha text shifts with the image, so bound both of its ends too.
            let textLow = self.luminance(self.composite(foreground, over: darkest))
            let textHigh = self.luminance(self.composite(foreground, over: lightest))
            if textLow <= high && textHigh >= low { return target <= 1 }
            return textLow > high
                ? (textLow + 0.05) / (high + 0.05) >= target
                : (low + 0.05) / (textHigh + 0.05) >= target
        }
    }

    static func imageOpacityLimit(
        surface: RGB,
        foregrounds: [RGB],
        cap: Double = imageOpacityCap,
        minimumContrast: Double = defaultMinimumContrast) -> Double
    {
        guard !foregrounds.isEmpty else { return 0 }
        var low = 0.0
        var high = cap
        for _ in 0..<16 {
            let middle = (low + high) / 2
            if self.preservesContrast(
                opacity: middle, surface: surface, foregrounds: foregrounds, minimumContrast: minimumContrast)
            {
                low = middle
            } else {
                high = middle
            }
        }
        return low
    }
}

#if canImport(UIKit)
extension ChatWallpaperContrast {
    /// The chat palette for one appearance, resolved from the live brand
    /// colors so a palette change flows through without a second table.
    /// Mirrors the Dashboard's four protected tokens (text, strong text,
    /// muted, chat text): the tertiary label already sits below AA on the
    /// bare canvas and is decorative, so it is not a reading surface.
    static func palette(for style: UIUserInterfaceStyle) -> (surface: RGB, foregrounds: [RGB]) {
        let traits = UITraitCollection(userInterfaceStyle: style)
        func resolve(_ color: UIColor) -> RGB {
            var red: CGFloat = 0
            var green: CGFloat = 0
            var blue: CGFloat = 0
            var alpha: CGFloat = 0
            color.resolvedColor(with: traits).getRed(&red, green: &green, blue: &blue, alpha: &alpha)
            return RGB(red: red * 255, green: green * 255, blue: blue * 255, alpha: alpha * 255)
        }
        let surface = resolve(OpenClawIOSBrand.canvas)
        let foregrounds = [
            UIColor.label,
            OpenClawIOSBrand.strongText,
            OpenClawIOSBrand.text,
            OpenClawIOSBrand.secondaryText,
        ].map(resolve)
        return (surface, foregrounds)
    }

    /// Dashboard parity for a custom image: the palette limit, scaled by the
    /// person's visibility and reduced further in light mode.
    static func artworkOpacity(visibility: Double, for style: UIUserInterfaceStyle) -> Double {
        let (surface, foregrounds) = self.palette(for: style)
        let limit = self.imageOpacityLimit(surface: surface, foregrounds: foregrounds)
        return limit * visibility * (style == .light ? 0.65 : 1)
    }
}
#endif
