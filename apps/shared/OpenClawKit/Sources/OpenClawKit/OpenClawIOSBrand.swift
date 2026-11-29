#if os(iOS)
import UIKit

/// The native color tokens shared by the iOS app and its extensions.
public enum OpenClawIOSBrand {
    /// Neutral ink for the app tint, selection and filled primary controls. Red stays
    /// reserved for destructive actions, errors and failures (`danger`) and the mascot.
    public static let accent = UIColor.label

    /// Text and glyphs drawn on an `accent` fill.
    public static let onAccent = UIColor.systemBackground

    public static let danger = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 240 / 255.0, green: 133 / 255.0, blue: 122 / 255.0, alpha: 1)
            : UIColor(red: 185 / 255.0, green: 28 / 255.0, blue: 28 / 255.0, alpha: 1)
    }
}
#endif
