import XCTest
@testable import OpenClawChatUI

@MainActor
final class ChatMarkdownReaderBlockKeyTests: XCTestCase {
    func testReaderKeyPreservesJoinedGraphemesAndBlockIdentity() {
        let prefix = String(repeating: "x", count: 47)
        let bodies = [
            "Short **paragraph**.",
            prefix + "🇧 🇷 Z",
            prefix + String(repeating: "🇧 🇷 ", count: 20),
            prefix + "👩\u{200D} 👩 Z",
            prefix + "\u{0600} A Z",
            prefix + "e\u{301} Z",
            " \u{2003}\u{00A0}",
        ]
        for body in bodies {
            for isComplete in [false, true] {
                let prose = ChatMarkdownProse(markdown: body, isComplete: isComplete, preparesReveal: false)
                let expected = String(String(prose.attributed.characters).filter { !$0.isWhitespace }.prefix(48))
                for (index, block) in [
                    (0, ChatMarkdownRenderedBlock.prose(prose)),
                    (4, ChatMarkdownRenderedBlock.heading(level: 2, prose: prose)),
                ] {
                    let key = ChatMarkdownRenderer.readerBlockKey(block, index: index)
                    XCTAssertEqual(
                        key.map { Array($0.utf8) },
                        expected.isEmpty ? nil : Array("\(index):\(expected)".utf8))
                }
            }
        }
        let flag = ChatMarkdownProse(markdown: prefix + "🇧 🇷 Z", isComplete: true, preparesReveal: false)
        XCTAssertEqual(
            ChatMarkdownRenderer.readerBlockKey(.prose(flag), index: 0).map { Array($0.utf8) },
            Array(("0:" + prefix + "🇧🇷").utf8))
        XCTAssertNil(ChatMarkdownRenderer.readerBlockKey(.thematicBreak, index: 0))
    }

    func testWarmCompletedSnapshotUsesSameReaderKey() throws {
        let body = "Opening paragraph. " + String(repeating: "Long \u{2003} response **text**. ", count: 1200)
        let input = ChatMarkdownPreparation.Input(text: body, isComplete: true, defaultDisclosureSummary: "Details")
        let completed = ChatCompletedMarkdownCache()
        _ = completed.snapshot(for: input) {
            ChatMarkdownRenderSnapshot(text: body, isComplete: true, defaultDisclosureSummary: "Details")
        }
        let warm = completed.snapshot(for: input) {
            XCTFail("The completed Markdown snapshot should be a cache hit")
            return ChatMarkdownRenderSnapshot(text: body, isComplete: true, defaultDisclosureSummary: "Details")
        }
        let block = try XCTUnwrap(warm.blocks.first)
        guard case let .prose(prose) = block else { return XCTFail("Expected a prose block") }
        let raw = String(prose.attributed.characters)
        XCTAssertGreaterThan(raw.count, 10000)
        let legacy = raw.filter { !$0.isWhitespace }.prefix(48)
        let key = ChatMarkdownRenderer.readerBlockKey(block, index: 3)
        XCTAssertEqual(key.map { Array($0.utf8) }, Array("3:\(legacy)".utf8))
    }
}
