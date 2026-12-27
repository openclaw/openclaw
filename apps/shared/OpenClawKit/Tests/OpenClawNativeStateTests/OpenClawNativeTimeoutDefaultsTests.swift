import Foundation
import OpenClawNativeState
import Testing

struct OpenClawNativeTimeoutDefaultsTests {
    @Test func `only positive representable whole milliseconds override a deadline`() throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        for value in [true, false, 0, -1, 0.25, Int64(Int32.max) + 1, "250"] as [Any] {
            defaults.set(["test": value], forKey: "timeouts")
            #expect(OpenClawNativeTimeoutDefaults.seconds("test", default: 0.75, defaults: defaults) == 0.75)
        }

        defaults.set(["test": 1501, "other": 1], forKey: "timeouts")
        defaults.set(["timeouts": ["other": Int(Int32.max)]], forKey: "com.apple.configuration.managed")
        #expect(OpenClawNativeTimeoutDefaults.seconds("test", default: 0.75, defaults: defaults) == 1.501)
        #expect(OpenClawNativeTimeoutDefaults.milliseconds("other", default: 5, defaults: defaults) == 2_147_483_647)
        #expect(OpenClawNativeTimeoutDefaults.overrideMilliseconds("missing", defaults: defaults) == nil)
    }
}
