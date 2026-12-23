import Testing
import UIKit
@testable import OpenClawChatUI

struct ChatCodeReaderTests {
    private let font = UIFont.monospacedSystemFont(ofSize: 13, weight: .regular)

    @Test func `selected text is the code as written`() {
        let code = "def main():\n\tparser.add(\"a/b\", c=f(x))\n    https://example.com/a,b\n"
        let text = ChatCodeReaderText(code: code, language: "python", font: self.font).value.string
        #expect(text != code)
        #expect(ChatCodeReaderText.withoutMarks(text) == code)
    }

    @Test func `zero-width spaces in the code stay in it`() {
        let code = "f(a\u{200B},b)\u{200B}\ng()"
        let text = ChatCodeReaderText(code: code, language: nil, font: self.font)
        #expect(!text.hasMarks)
        #expect(text.value.string == code)
    }

    @Test func `wrapped lines step in under their own indentation`() throws {
        let text = ChatCodeReaderText(code: "a\n    b\n", language: nil, font: self.font).value
        let styles = [0, 2].map { text.attribute(.paragraphStyle, at: $0, effectiveRange: nil) as? NSParagraphStyle }
        let outer = try #require(styles[0])
        let inner = try #require(styles[1])
        #expect(outer.firstLineHeadIndent == 0)
        #expect(inner.firstLineHeadIndent == 0)
        #expect(abs(inner.headIndent - 3 * outer.headIndent) < 0.01)
    }

    @Test func `a minified file is laid out in short paragraphs`() {
        let code = String(repeating: #"{"id":1,"name":"photo"},"#, count: 5000)
        let text = ChatCodeReaderText(code: code, language: "json", font: self.font).value.string
        let longest = text.split(separator: "\n").map(\.count).max() ?? 0
        #expect(longest < 3000)
        #expect(ChatCodeReaderText.withoutMarks(text) == code)
    }
}
