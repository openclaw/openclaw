#if os(iOS)
import UIKit

/// The native color tokens shared by the iOS app and its extensions.
public enum OpenClawIOSBrand {
    public static let accent = UIColor(red: 205 / 255.0, green: 53 / 255.0, blue: 53 / 255.0, alpha: 1)
    /// On-state track color for iOS switches: crimson, deeper than the accent in light mode and brighter in dark mode.
    public static let switchOn = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 229 / 255.0, green: 75 / 255.0, blue: 90 / 255.0, alpha: 1)
            : UIColor(red: 200 / 255.0, green: 40 / 255.0, blue: 63 / 255.0, alpha: 1)
    }

    public static let danger = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 240 / 255.0, green: 133 / 255.0, blue: 122 / 255.0, alpha: 1)
            : UIColor(red: 185 / 255.0, green: 28 / 255.0, blue: 28 / 255.0, alpha: 1)
    }
}
#endif
