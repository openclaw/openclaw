import XCTest
@testable import OpenClawChatUI

final class ChatSubmittedAppContextTests: XCTestCase {
    @MainActor
    func testContextIconsUseOnlyEmbeddedRasterImages() {
        let pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4ryDwHwAFgAIvGuEDTwAAAABJRU5ErkJggg=="
        XCTAssertNotNil(ChatSubmittedAppContext.thumbnail("data:image/png;base64," + pixel))
        XCTAssertNil(ChatSubmittedAppContext.thumbnail("https://example.invalid/thumbnail.png"))
        XCTAssertNil(ChatSubmittedAppContext.thumbnail("data:image/png;base64,AQID"))
    }

    func testUnreadableContextDoesNotHideTheMessage() throws {
        for context in [["title": " "], ["title": String(repeating: "a", count: 201)], ["icon": "bad"]] {
            let input: [String: Any] = [
                "role": "user", "content": "Keep this text.", "__openclaw": ["id": "m1", "appContext": [context]],
            ]
            let data = try JSONSerialization.data(withJSONObject: input)
            let message = try JSONDecoder().decode(OpenClawChatMessage.self, from: data)
            XCTAssertEqual(message.content.compactMap(\.text), ["Keep this text."])
            XCTAssertEqual(message.transcriptMessageID, "m1")
            XCTAssertNil(message.sourceMetadata?.appContext)
        }
    }

    func testSavedAppReferencesStaySeparateFromTheMessage() throws {
        let json = #"""
        {"role":"user","content":"Compare these observations.","__openclaw":{"appContext":[
          {"title":"Morning log","icon":"data:image/png;base64,AQID"},{"title":"Evening log"}
        ]}}
        """#
        let message = try JSONDecoder().decode(OpenClawChatMessage.self, from: Data(json.utf8))
        XCTAssertEqual(message.content.compactMap(\.text), ["Compare these observations."])
        let encoded = try JSONEncoder().encode(message)
        let saved = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        let metadata = try XCTUnwrap(saved["__openclaw"] as? [String: Any])
        let references = try XCTUnwrap(metadata["appContext"] as? [[String: String]])
        XCTAssertEqual(references, [
            ["title": "Morning log", "icon": "data:image/png;base64,AQID"], ["title": "Evening log"],
        ])
    }
}
