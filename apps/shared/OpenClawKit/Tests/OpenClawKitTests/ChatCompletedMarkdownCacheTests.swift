import Foundation
import Testing
@testable import OpenClawChatUI

struct ChatCompletedMarkdownCacheTests {
    @Test(arguments: [false, true]) @MainActor
    func `shared hits survive a scan under count or byte pressure`(bytePressure: Bool) {
        let cache = ChatCompletedMarkdownCache(
            entryLimit: bytePressure ? 64 : 4,
            sourceByteLimit: bytePressure ? 4 : 1024)
        var builds = 0
        func read(_ text: String) {
            _ = cache.snapshot(for: .init(text: text, isComplete: true, defaultDisclosureSummary: "")) {
                builds += 1
                return ChatMarkdownRenderSnapshot(text: text, isComplete: true)
            }
        }
        for text in ["a", "b", "c", "d"] {
            read(text)
        }
        read("a")
        #expect(builds == 4)
        for text in ["e", "f", "g", "h", "i", "j", "k", "l"] {
            read(text)
        }
        #expect(builds == 12)
        read("a")
        #expect(builds == 12)
    }

    @Test @MainActor func `protected entries age by shared reuse and still obey the byte limit`() {
        let cache = ChatCompletedMarkdownCache(entryLimit: 8, sourceByteLimit: 16)
        var builds: [String] = []
        func read(_ text: String) {
            _ = cache.snapshot(for: .init(text: text, isComplete: true, defaultDisclosureSummary: "")) {
                builds.append(text)
                return ChatMarkdownRenderSnapshot(text: text, isComplete: true)
            }
        }
        for text in ["a", "b", "c", "d", "e", "f", "g", "h"] {
            read(text)
        }
        for text in ["a", "b", "a", "c"] {
            read(text)
        }
        for text in ["i", "j", "k", "l", "m", "n", "o", "p"] {
            read(text)
        }
        #expect(builds.count == 16)
        read("a")
        read("c")
        #expect(builds.count == 16)
        read("b")
        #expect(builds.last == "b")
        let full = "0123456789abcdef"
        read(full)
        read(full)
        #expect(builds.count == 18)
        read("c")
        #expect(builds.last == "c")
        #expect(builds.count == 19)
    }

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
