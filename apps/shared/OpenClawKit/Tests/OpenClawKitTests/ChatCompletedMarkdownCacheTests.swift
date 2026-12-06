import Foundation
import Testing
@testable import OpenClawChatUI

struct ChatCompletedMarkdownCacheTests {
    @Test @MainActor func `remounts share only matching completed markdown`() {
        let cache = ChatCompletedMarkdownCache()
        let source = """
        <details>

        See [guide](https://example.org).

        </details>

        ~~~swift
        let value = 1
        """
        func mount(_ complete: Bool, _ label: String) -> ChatMarkdownRenderSnapshot {
            ChatMarkdownPreparation().snapshot(
                text: source, isComplete: complete, defaultDisclosureSummary: label, completed: cache)
        }
        for (complete, summary) in [(true, "Details"), (false, "Details"), (true, "Más"), (true, "Details")] {
            let snapshot = mount(complete, summary)
            guard case let .disclosure(disclosure) = snapshot.blocks.first,
                  case let .prose(prose) = disclosure.blocks.first,
                  case let .code(code) = snapshot.blocks.last
            else {
                Issue.record("Expected a disclosure and an unclosed fence")
                return
            }
            #expect(String(disclosure.summary.attributed.characters) == summary)
            #expect(prose.attributed.runs.contains { $0.link?.absoluteString == "https://example.org" })
            #expect(code.isComplete == complete)
        }
        // A new row really installed its result in the transcript, not just its own retained preparation.
        _ = cache.snapshot(for: .init(text: source, isComplete: true, defaultDisclosureSummary: "Más")) {
            Issue.record("Remounted rows must reuse the already-prepared localized document")
            return ChatMarkdownRenderSnapshot(blocks: [])
        }
    }

    @Test @MainActor func `spelling stays byte exact in retained and remounted rows`() {
        let cache = ChatCompletedMarkdownCache()
        let retained = ChatMarkdownPreparation()
        for spelling in ["\u{E9}", "e\u{301}", "\u{E9}"] {
            for row in [retained, ChatMarkdownPreparation()] {
                let snapshot = row.snapshot(
                    text: "~~~text\n" + spelling + "\n~~~",
                    isComplete: true,
                    defaultDisclosureSummary: "Details",
                    completed: cache)
                guard case let .code(code) = snapshot.blocks.first else {
                    Issue.record("Expected a verbatim code block")
                    return
                }
                #expect(code.code.utf8.elementsEqual(spelling.utf8))
            }
        }
    }

    @Test @MainActor func `count and byte limits evict without retaining prefixes or images`() {
        let cache = ChatCompletedMarkdownCache(entryLimit: 2, sourceByteLimit: 5)
        var builds: [String] = []
        func read(_ text: String, complete: Bool = true, image: Bool = false) {
            let input = ChatMarkdownPreparation.Input(text: text, isComplete: complete, defaultDisclosureSummary: "")
            _ = cache.snapshot(for: input) {
                builds.append(text)
                return ChatMarkdownRenderSnapshot(
                    blocks: [], images: image ? [.init(label: "fixture", image: nil)] : [])
            }
        }
        read("a")
        read("b")
        read("a")
        read("123456")
        read("123456")
        read("s", complete: false)
        read("s", complete: false)
        read("i", image: true)
        read("i", image: true)
        read("b")
        read("c")
        read("a")
        #expect(builds == ["a", "b", "123456", "123456", "s", "s", "i", "i", "c", "a"])
        read("12345")
        read("12345")
        read("a")
        read("12345")
        #expect(Array(builds.suffix(3)) == ["12345", "a", "12345"])
    }
}
