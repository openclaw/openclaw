import SwiftUI
import XCTest
@testable import OpenClawChatUI

@MainActor
final class ChatStreamingMarkdownPreparationTests: XCTestCase {
    func testReasoningStartsCollapsedOnlyForVisibleNonemptySegments() {
        func height(_ text: String, visible: Bool = true, insideWorked: Bool = false) -> CGFloat {
            let bubble = ChatStreamingAssistantBubble(
                text: ChatStreamingAssistantText(sourceText: text, includesThinking: visible),
                markdownVariant: .standard,
                showsAssistantAvatar: false)
                .environment(\.openClawChatReasoningInline, insideWorked)
            return UIHostingController(rootView: bubble)
                .sizeThatFits(in: CGSize(width: 320, height: 2000)).height
        }

        let prose = "I’ll compare the dates."
        let short = "<think>Dates</think>" + prose
        let long = "<think>" + String(repeating: "Compare the two dates. ", count: 24) + "</think>" + prose
        XCTAssertGreaterThan(height(short), height(prose))
        XCTAssertEqual(height(short), height(long))
        XCTAssertEqual(height(long, visible: false), height(prose))
        XCTAssertEqual(height("<think> \n </think>" + prose), height(prose))
        // An opened Worked row already revealed its reasoning; it shows in full, with no second toggle.
        XCTAssertGreaterThan(height(long, insideWorked: true), height(short, insideWorked: true))
    }

    func testRenderedPrefixesMatchFreshSnapshots() {
        let fixtures = [
            "# First\n\nStyled **prose** and `/one/src/file.swift`.\n\n## Next\n\nTail `/two/src/file.swift`.",
            "# First\n\n[late][ref]\n\n## Next\n\nTail.\n\n[ref]: https://example.com",
            "# Café 👩🏽‍💻\n\nText.\n\n## Next\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n### Code\n\n~~~swift\nlet value = 1",
            "# First\n\n> Quote\n\n- one\n- two\n\n---\n\n## Last\n\nTail",
            "# First\n\n<details><summary>More</summary>\n\nInside\n\n</details>\n\n## Next\n\n$$x^2$$",
            "# First\n\n![image](https://example.com/image.png)\n\n## Next\n\nTail",
        ]
        for fixture in fixtures {
            let preparation = ChatStreamingAssistantTextBody.MarkdownPreparation()
            preparation.resize(to: 1)
            var received = ""
            let scalars = Array(fixture.unicodeScalars)
            for offset in stride(from: 0, to: scalars.count, by: 7) {
                received.unicodeScalars.append(contentsOf: scalars[offset..<min(offset + 7, scalars.count)])
                let text = ChatStreamingAssistantText(sourceText: received, includesThinking: false)
                guard let segment = text.segments.first else { continue }
                self.assertEqual(
                    preparation.snapshot(for: segment, index: 0),
                    ChatMarkdownRenderSnapshot(text: segment.text, isComplete: false, preparesReveal: true))
            }
        }
    }

    func testRewritesSegmentChangesAndRevealHandoffMatchFreshSnapshots() {
        let preparation = ChatStreamingAssistantTextBody.MarkdownPreparation()
        let snapshots = [
            "# Café\n\nOld tail",
            "# Café\n\nOld tail\n\n## Next\n",
            "# Café\n\nOld tail\n\n## Next\n\nNew tail",
            "# Café\n\nOld tail\n\n## Next\n",
            "# Café\n\nOld tail\n\n## Next\n\nNew tail",
            "# Rewritten\n\n## Next\n\nTail",
            "# Rewritten\n﻿## Next\n\nTail",
            "<think># Thought\n\n## Next\n\nThinking</think># Answer\n\n## Last\n\nAnswer",
            "# Answer\n\n## Last\n\nShorter",
            "<think># Answer\n\n## Last\n\nChanged kind</think>Done",
            "",
            "# Restart\n\n## New\n\nTail",
        ]
        for source in snapshots {
            let text = ChatStreamingAssistantText(sourceText: source, includesThinking: true)
            preparation.resize(to: text.segments.count)
            for (index, segment) in text.segments.enumerated() {
                self.assertEqual(
                    preparation.snapshot(for: segment, index: index),
                    ChatMarkdownRenderSnapshot(text: segment.text, isComplete: false, preparesReveal: true))
            }
        }
    }

    private func assertEqual(_ actual: ChatMarkdownRenderSnapshot, _ expected: ChatMarkdownRenderSnapshot) {
        XCTAssertEqual(actual.filePaths, expected.filePaths)
        XCTAssertEqual(actual.images.map(\.label), expected.images.map(\.label))
        XCTAssertEqual(actual.lastProseIndex, expected.lastProseIndex)
        self.assertEqual(actual.blocks, expected.blocks)
    }

    private func assertEqual(_ actual: [ChatMarkdownRenderedBlock], _ expected: [ChatMarkdownRenderedBlock]) {
        XCTAssertEqual(actual.count, expected.count)
        for (actual, expected) in zip(actual, expected) {
            switch (actual, expected) {
            case let (.prose(a), .prose(b)):
                self.assertEqual(a, b)
            case let (.heading(al, a), .heading(bl, b)):
                XCTAssertEqual(al, bl)
                self.assertEqual(a, b)
            case let (.code(a), .code(b)):
                XCTAssertEqual(a, b)
            case let (.math(a), .math(b)):
                XCTAssertEqual(a, b)
            case let (.table(a), .table(b)):
                XCTAssertEqual(a, b)
            case let (.list(a), .list(b)):
                XCTAssertEqual(a, b)
            case let (.disclosure(a), .disclosure(b)):
                XCTAssertEqual(a.isExpanded, b.isExpanded)
                self.assertEqual(a.summary, b.summary)
                self.assertEqual(a.blocks, b.blocks)
            case let (.quote(a), .quote(b)):
                self.assertEqual(a, b)
            case (.thematicBreak, .thematicBreak):
                break
            default:
                XCTFail("Rendered block changed kind")
            }
        }
    }

    private func assertEqual(_ actual: ChatMarkdownProse, _ expected: ChatMarkdownProse) {
        XCTAssertEqual(actual.attributed, expected.attributed)
        XCTAssertEqual(actual.revealInput.text, expected.revealInput.text)
        XCTAssertEqual(actual.prefix, expected.prefix)
        XCTAssertEqual(actual.tail.count, expected.tail.count)
        for (actual, expected) in zip(actual.tail, expected.tail) {
            XCTAssertEqual(actual.attributed, expected.attributed)
            XCTAssertEqual(actual.wordRange, expected.wordRange)
        }
        XCTAssertNil(actual.inlineContent)
        XCTAssertNil(expected.inlineContent)
    }
}
