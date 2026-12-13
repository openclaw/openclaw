import Testing
@testable import OpenClawChatUI

struct ChatJSONRowTests {
    @Test func `preserves source order and exact values`() throws {
        let rows = try #require(ChatJSONRow.rows(for: #"{"key":3.400e-15,"key":[true,{"x":"z"}]}"#))
        #expect(rows.map(\.key) == ["key", "key"])
        #expect(rows[0].value == "3.400e-15")
        #expect(rows[1].children?[1].children?.first?.value == #""z""#)
    }

    @Test func `accepts the deepest nesting the Control UI accepts`() throws {
        let deepest = String(repeating: "[", count: 64) + "1" + String(repeating: "]", count: 64)
        var row = try #require(ChatJSONRow.rows(for: deepest)?.first)
        for _ in 0..<62 {
            row = try #require(row.children?.first)
        }
        #expect(row.children?.first?.value == "1")
    }

    @Test func `leaves invalid or oversized blocks raw`() {
        for source in [
            "[1,]",
            "[01]",
            "[\"]",
            "true",
            String(repeating: "[", count: 65) + String(repeating: "]", count: 65),
            String(repeating: " ", count: 20000) + "[]",
        ] {
            #expect(ChatJSONRow.rows(for: source) == nil)
        }
    }
}
