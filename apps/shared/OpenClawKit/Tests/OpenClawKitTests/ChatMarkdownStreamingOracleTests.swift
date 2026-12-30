import Testing
@testable import OpenClawChatUI

struct ChatMarkdownStreamingOracleTests {
    @Test(arguments: [1, 7, 31])
    func `every streamed snapshot matches a full parse`(chunkSize: Int) {
        let fixtures = [
            "# Opening\n\n[late][id] and [shortcut].\n\n## Split\n\n[id]:\n  https://example.com\n[shortcut]: /path",
            "# Opening\n\nSetext\n---\n\n| Name | Value |\n| --- | --- |\n| 👩🏽‍💻 | مرحبا |\n\n## Done\n",
            "# Opening\n\n~~~swift\nlet value = 1\n~~~\n\n# After" +
                "\n\n~~~ts\nlet value = 2\n~~~\u{00A0}\n# Still in the fence\n",
            "# Opening\n\n<pre>\n\n# Not a heading\n</pre>\n\n<!-- hidden\n\n# Still hidden\n-->\n\n# Visible\n",
            "# Opening\n\n- [x] task\n  - nested\n\n    continuation\n\n- second\n\n> quoted\nlazy quote\n\n# Done\n",
            "# Opening\r\n\r\n```swift\r\nlet text = `x`\r\n```\r\n\r\n~~~~ts\r\nopen fence",
            "# Opening\n\n<details open>\n<summary>More</summary>\n\nInside [late][ref]" +
                "\n\n## Nested\n\n</details>\n\n[ref]: /path",
            "# Opening\n\n$$\n# Protected\n\nx^2\n$$\n\n# After\n\nText\n",
            "# Opening\n\n## Separate\n\nA paragraph with **strong** and `code`.\n\n## Last\n\nTail.",
        ]

        for (fixtureIndex, markdown) in fixtures.enumerated() {
            var streaming = ChatMarkdownBlockSegmenter.Streaming()
            var received = ""
            let scalars = Array(markdown.unicodeScalars)
            for offset in stride(from: 0, to: scalars.count, by: chunkSize) {
                received.unicodeScalars.append(contentsOf: scalars[offset..<min(offset + chunkSize, scalars.count)])
                let parsed = streaming.segments(markdown: received, isComplete: false)
                let expected = ChatMarkdownBlockSegmenter.segments(markdown: received, isComplete: false)
                #expect(parsed == expected, "Fixture \(fixtureIndex), offset \(offset)")
            }
            #expect(
                streaming.segments(markdown: received, isComplete: true) ==
                    ChatMarkdownBlockSegmenter.segments(markdown: markdown, isComplete: true))
        }
    }

    @Test func `streaming rewrites cannot retain a stale prefix`() {
        var streaming = ChatMarkdownBlockSegmenter.Streaming()
        let snapshots = [
            "# Café\n\n## Follow-up\n\nTail",
            "# Café\n\n## Follow-up\n\nTail extended",
            "# Cafe\u{301}\n\n## Follow-up\n\nTail extended",
            "# Rewritten\n\n## Follow-up\n\nTail extended",
            "# Shortened",
            "# Shortened\n",
            "# Shortened\n\u{FEFF}# Tail",
            "# Shortened\n\n~~~\nopen code",
        ]
        for (index, snapshot) in snapshots.enumerated() {
            let parsed = streaming.segments(markdown: snapshot, isComplete: false)
            let expected = ChatMarkdownBlockSegmenter.segments(markdown: snapshot, isComplete: false)
            #expect(parsed == expected, "Rewrite \(index)")
            if case let .heading(heading)? = parsed.first {
                #expect(Array(heading.markdown.utf8) == Array(snapshot.prefix { !$0.isNewline }.utf8))
            }
        }
        let final = snapshots[snapshots.count - 1] + "\nfinal line"
        #expect(streaming.segments(markdown: final, isComplete: true) ==
            ChatMarkdownBlockSegmenter.segments(markdown: final, isComplete: true))
    }
}
