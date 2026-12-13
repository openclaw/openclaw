#if os(iOS)
import UIKit

/// The native color tokens shared by the iOS app and its extensions.
public enum OpenClawIOSBrand {
    public static let canvas = adaptive((247, 246, 245), (27, 27, 26))
    public static let raisedSurface = adaptive((251, 250, 250), (43, 43, 41))
    public static let mutedSurface = adaptive((239, 238, 237), (35, 35, 34))
    public static let border = adaptive((233, 232, 231), (50, 50, 49))
    public static let strongText = adaptive((32, 32, 30), (243, 243, 238))
    public static let text = adaptive((53, 53, 49), (221, 221, 215))
    public static let secondaryText = adaptive((94, 94, 88), (160, 159, 152))
    public static let tertiaryText = adaptive((139, 138, 132), (133, 132, 126))
    public static let accent = UIColor(red: 205 / 255.0, green: 53 / 255.0, blue: 53 / 255.0, alpha: 1)
    /// On-state track color for iOS switches: crimson, deeper than the accent in light mode and brighter in dark mode.
    public static let switchOn = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 229 / 255.0, green: 75 / 255.0, blue: 90 / 255.0, alpha: 1)
            : UIColor(red: 200 / 255.0, green: 40 / 255.0, blue: 63 / 255.0, alpha: 1)
    }

    /// Fill and label of a filled primary button (glass prominent, bordered prominent): ink, never the brand red.
    public static let prominentFill = adaptive((32, 32, 30), (243, 243, 238))
    public static let prominentForeground = adaptive((251, 250, 250), (27, 27, 26))

    public static let danger = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 240 / 255.0, green: 133 / 255.0, blue: 122 / 255.0, alpha: 1)
            : UIColor(red: 185 / 255.0, green: 28 / 255.0, blue: 28 / 255.0, alpha: 1)
    }

    private static func adaptive(_ light: (CGFloat, CGFloat, CGFloat), _ dark: (CGFloat, CGFloat, CGFloat)) -> UIColor {
        UIColor { traits in
            let rgb = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: rgb.0 / 255, green: rgb.1 / 255, blue: rgb.2 / 255, alpha: 1)
        }
    }
}
#endif
