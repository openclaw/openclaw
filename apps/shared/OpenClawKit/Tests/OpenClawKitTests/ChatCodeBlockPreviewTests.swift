import Testing
@testable import OpenClawChatUI

struct ChatCodeBlockPreviewTests {
    @Test func `long code preview keeps the first lines and the full copy source`() throws {
        let lines = ["import SwiftUI", "", "struct Example {", "", "", "", "    var first = 1"]
        let code = lines.joined(separator: "\n") + "\n" + String(repeating: "    var x = 1\n", count: 40)
        let block = ChatCodeBlock(language: "swift", code: code, isComplete: true)
        let preview = try #require(block.preview)
        #expect(preview.hiddenLines == 40)
        #expect(preview.block.code == lines.joined(separator: "\n"))
        #expect(preview.block.language == "swift")
        #expect(block.code == code)
        #expect(preview.block.preview == nil)
    }

    @Test func `short, streaming and prose blocks stay whole`() {
        let eight = (1...8).map { "line \($0)" }.joined(separator: "\n")
        let long = String(repeating: "line\n", count: 30)
        #expect(ChatCodeBlock(language: "swift", code: eight, isComplete: true).preview == nil)
        #expect(ChatCodeBlock(language: "swift", code: long, isComplete: false).preview == nil)
        for language in ["text", "md", "Markdown"] {
            #expect(ChatCodeBlock(language: language, code: long, isComplete: true).preview == nil)
        }
        #expect(ChatCodeBlock(language: nil, code: long, isComplete: true).preview?.hiddenLines == 23)
    }
}
