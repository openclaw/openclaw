import Testing
@testable import OpenClawChatUI

struct ChatJSONRowTests {
    @Test func `preserves source order and exact values`() throws {
        let rows = try #require(ChatJSONRow.rows(for: #"{"key":3.400e-15,"key":[true,{"x":"z"}]}"#))
        #expect(rows.map(\.key) == ["key", "key"])
        #expect(rows[0].text == "3.400e-15")
        #expect(rows[1].children?[1].children?.first?.text == "z")
        #expect(ChatJSONRow.rows(for: #"["a\n\"b\"",""]"#)?.map(\.text) == ["a\n\"b\"", "\"\""])
    }

    @Test func `reads formatted JSON with whitespace between tokens`() throws {
        let source = """
        {
          "plan": "Field notes",
          "ready": true,
          "chapters": ["Weather", "Light"],
          "owner": { "name": "Mari", "id": 7 }
        }
        """
        let rows = try #require(ChatJSONRow.rows(for: source))
        #expect(rows.map(\.key) == ["plan", "ready", "chapters", "owner"])
        #expect(rows[0].value == #""Field notes""#)
        #expect(rows[2].children?.map(\.value) == [#""Weather""#, #""Light""#])
        #expect(rows[3].children?.map(\.key) == ["name", "id"])
        #expect(ChatJSONRow.rows(for: "[\t1,\r\n2 ]")?.map(\.value) == ["1", "2"])
    }

    @Test func `accepts 64 levels of nesting`() throws {
        let deepest = String(repeating: "[", count: 64) + "1" + String(repeating: "]", count: 64)
        var row = try #require(ChatJSONRow.rows(for: deepest)?.first)
        for _ in 0..<62 {
            row = try #require(row.children?.first)
        }
        #expect(row.children?.first?.value == "1")
    }

    @Test func `gives invalid or oversized blocks no tree`() {
        for source in [
            "[1,]",
            "[01]",
            "[\"]",
            "true",
            "[1,\u{00A0}2]",
            String(repeating: "[", count: 65) + String(repeating: "]", count: 65),
            String(repeating: " ", count: 400_000) + "[]",
        ] {
            #expect(ChatJSONRow.rows(for: source) == nil)
        }
    }
}
