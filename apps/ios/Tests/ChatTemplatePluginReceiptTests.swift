import XCTest
@testable import OpenClawChatUI

final class ChatTemplatePluginReceiptTests: XCTestCase {
    func testOnlyValidAssistantReceiptsRemainVisibleAfterCacheRoundTrip() throws {
        let receipt: [String: String] = [
            "type": "template_plugin_install", "pluginId": "notes", "packageName": "notes",
            "displayName": "Calendar Notes", "status": "installed",
        ]
        let cases = [
            ("assistant", receipt, true),
            ("assistant", receipt.merging(["status": "error", "error": "Not available"]) { $1 }, true),
            ("assistant", receipt.merging(["status": "pending"]) { $1 }, false),
            ("assistant", receipt.filter { $0.key != "pluginId" }, false),
            ("assistant", receipt.merging(["official": "true"]) { $1 }, false),
            ("user", receipt, false),
        ]
        let decoder = JSONDecoder()
        let options: OpenClawChatDisplayOptions = []
        for (role, block, expected) in cases {
            let data = try JSONSerialization.data(withJSONObject: ["role": role, "content": [block]])
            let message = try decoder.decode(OpenClawChatMessage.self, from: data)
            let cached = try decoder.decode(OpenClawChatMessage.self, from: JSONEncoder().encode(message))
            XCTAssertEqual(options.isMessageVisible(message, activeRunIDs: []), expected)
            XCTAssertEqual(options.isMessageVisible(cached, activeRunIDs: []), expected)
            if expected {
                XCTAssertEqual(cached.content.first?.displayName, block["displayName"])
                XCTAssertEqual(cached.content.first?.status, block["status"])
                XCTAssertEqual(cached.content.first?.error, block["error"])
            }
        }
    }
}
