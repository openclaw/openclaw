import Foundation
import Testing
@testable import OpenClaw

@Suite(.serialized)
struct WebTypingDefaultsTests {
    @Test func `register defaults both substitutions off without overriding an explicit choice`() throws {
        let suiteName = "ai.openclaw.test.web-typing-defaults.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        #expect(defaults.object(forKey: WebTypingDefaults.quoteSubstitutionKey) == nil)
        #expect(defaults.object(forKey: WebTypingDefaults.dashSubstitutionKey) == nil)

        WebTypingDefaults.register(defaults: defaults)
        #expect(defaults.bool(forKey: WebTypingDefaults.quoteSubstitutionKey) == false)
        #expect(defaults.bool(forKey: WebTypingDefaults.dashSubstitutionKey) == false)

        // An explicit Substitutions-menu choice is stored as a real value and
        // must survive re-registering on the next launch.
        defaults.set(true, forKey: WebTypingDefaults.dashSubstitutionKey)
        WebTypingDefaults.register(defaults: defaults)
        #expect(defaults.bool(forKey: WebTypingDefaults.dashSubstitutionKey) == true)
        #expect(defaults.bool(forKey: WebTypingDefaults.quoteSubstitutionKey) == false)
    }
}
