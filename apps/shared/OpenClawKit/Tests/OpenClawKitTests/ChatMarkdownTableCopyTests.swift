import Testing
@testable import OpenClawChatUI

struct ChatMarkdownTableCopyTests {
    @Test func `copying a table returns Markdown that parses back to the same table`() throws {
        let markdown = """
        | Branch | Status | Duration |
        | :--- | :---: | ---: |
        | main | Passed | 6m 12s |
        | fix/a \\| b | Failed | 11m 40s |
        """
        let table = try #require(Self.table(in: markdown))
        #expect(table.rows[1][0] == "fix/a | b")
        #expect(table.copyText == """
        | Branch | Status | Duration |
        | --- | :---: | ---: |
        | main | Passed | 6m 12s |
        | fix/a \\| b | Failed | 11m 40s |
        """)
        let copied = try #require(Self.table(in: table.copyText))
        #expect(copied == table)
    }

    private static func table(in markdown: String) -> ChatMarkdownTable? {
        for block in ChatMarkdownBlockSegmenter.segments(markdown: markdown, isComplete: true) {
            if case let .table(table) = block { return table }
        }
        return nil
    }
}
