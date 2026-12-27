import CoreFoundation
import Foundation

public enum OpenClawNativeTimeoutDefaults {
    public static var localPreferences: UserDefaults {
        #if os(iOS)
        if let group = Bundle.main.object(forInfoDictionaryKey: "OpenClawAppGroupIdentifier") as? String,
           !group.isEmpty, let shared = UserDefaults(suiteName: group)
        {
            return shared
        }
        #endif
        return .standard
    }

    public static func overrideMilliseconds(_ key: String, defaults: UserDefaults = .standard) -> Int? {
        let managed = defaults.dictionary(forKey: "com.apple.configuration.managed")?["timeouts"] as? [String: Any]
        let local = defaults.dictionary(forKey: "timeouts")?[key]
        let shared = defaults === UserDefaults.standard ? self.localPreferences : defaults
        guard let number = (managed?[key] ?? shared.dictionary(forKey: "timeouts")?[key] ?? local) as? NSNumber,
              CFGetTypeID(number) != CFBooleanGetTypeID(),
              let result = Int(exactly: number.doubleValue),
              result > 0, result <= Int(Int32.max)
        else { return nil }
        return result
    }

    public static func milliseconds(_ key: String, default fallback: Int, defaults: UserDefaults = .standard) -> Int {
        self.overrideMilliseconds(key, defaults: defaults) ?? fallback
    }

    public static func seconds(
        _ key: String, default fallback: TimeInterval, defaults: UserDefaults = .standard) -> TimeInterval
    {
        self.overrideMilliseconds(key, defaults: defaults).map { Double($0) / 1000 } ?? fallback
    }
}
