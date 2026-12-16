import Foundation
import Testing
@testable import OpenClawChatUI

@Suite("ChatPluginRecommendationContent")
struct ChatPluginRecommendationContentTests {
    private func decode(_ json: String) throws -> OpenClawChatMessage {
        try JSONDecoder().decode(OpenClawChatMessage.self, from: Data(json.utf8))
    }

    private func roundTrip(_ message: OpenClawChatMessage) throws -> OpenClawChatMessage {
        try JSONDecoder().decode(OpenClawChatMessage.self, from: JSONEncoder().encode(message))
    }

    @Test func `messages stored before recommendations still load`() throws {
        let stored = try self.decode(#"""
        {"role":"assistant","timestamp":1,"content":[
          {"type":"text","text":"These plugins can help:"},
          {"type":"clawhub","id":"ch_github","name":"GitHub"}
        ]}
        """#)
        #expect(stored.content.count == 2)
        #expect(stored.content[0].text == "These plugins can help:")
        #expect(stored.content[1].pluginRecommendation == nil)
        #expect(try self.roundTrip(stored).content == stored.content)
    }

    @Test func `the recommendation kind survives the transcript cache`() throws {
        let message = try self.decode(#"""
        {"role":"assistant","timestamp":1,"content":[
          {"type":"clawhub","kind":"plugin","id":"ch_github","name":"GitHub"}
        ]}
        """#)
        let cached = try self.roundTrip(message)
        #expect(cached.content == message.content)
        let block = try #require(JSONSerialization.jsonObject(
            with: JSONEncoder().encode(cached.content[0])) as? [String: Any])
        #expect(block["kind"] as? String == "plugin")
        #if os(iOS)
        #expect(cached.content[0].pluginRecommendation?.id == "ch_github")
        #endif
    }

    @Test func `kind on other blocks is not kept`() throws {
        let message = try self.decode(#"""
        {"role":"assistant","timestamp":1,"content":[{"type":"text","text":"Hi","kind":"plugin"}]}
        """#)
        let block = try #require(JSONSerialization.jsonObject(
            with: JSONEncoder().encode(message.content[0])) as? [String: Any])
        #expect(block["kind"] == nil)
        #expect(message.content[0].text == "Hi")
    }
}
