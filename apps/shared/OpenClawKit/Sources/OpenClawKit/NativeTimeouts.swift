import Foundation
import OpenClawNativeState

public enum NativeTimeouts {
    public static var localPreferences: UserDefaults {
        OpenClawNativeTimeoutDefaults.localPreferences
    }

    public static func overrideMilliseconds(_ key: String, defaults: UserDefaults = .standard) -> Int? {
        OpenClawNativeTimeoutDefaults.overrideMilliseconds(key, defaults: defaults)
    }

    public static func milliseconds(_ key: String, default fallback: Int, defaults: UserDefaults = .standard) -> Int {
        OpenClawNativeTimeoutDefaults.milliseconds(key, default: fallback, defaults: defaults)
    }

    public static func seconds(
        _ key: String, default fallback: TimeInterval, defaults: UserDefaults = .standard) -> TimeInterval
    {
        OpenClawNativeTimeoutDefaults.seconds(key, default: fallback, defaults: defaults)
    }
}
