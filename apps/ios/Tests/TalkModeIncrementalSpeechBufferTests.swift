import Testing
@testable import OpenClaw

struct TalkModeIncrementalSpeechBufferTests {
    @Test func `emits soft boundary before terminal punctuation`() {
        var buffer = IncrementalSpeechBuffer()

        let partial =
            "We start speaking earlier by splitting this long stream chunk at a whitespace boundary " +
            "before punctuation arrives"
        let segments = buffer.ingest(text: partial, isFinal: false)

        #expect(segments.count == 1)
        #expect(segments[0].count >= 72)
        #expect(segments[0].count < partial.count)
    }

    @Test func `keeps short chunk buffered without punctuation`() {
        var buffer = IncrementalSpeechBuffer()

        let short = "short chunk without punctuation"
        let segments = buffer.ingest(text: short, isFinal: false)

        #expect(segments.isEmpty)
    }

    @Test func `strips voice directive from every cumulative snapshot`() {
        var buffer = IncrementalSpeechBuffer()
        let directive = "{\"voice\":\"synthetic-voice\"}\n"

        #expect(buffer.ingest(text: directive + "First sentence.", isFinal: false) == ["First sentence."])
        #expect(buffer.ingest(
            text: directive + "First sentence. Second sentence.",
            isFinal: false) == ["Second sentence."])
        #expect(buffer.ingest(
            text: directive + "First sentence. Second sentence. Final words",
            isFinal: true) == ["Final words"])
    }

    @Test func `keeps a decimal number in one piece while it is still arriving`() {
        var buffer = IncrementalSpeechBuffer()

        #expect(buffer.ingest(text: "The price is 12.", isFinal: false).isEmpty)
        #expect(buffer.ingest(text: "The price is 12.50", isFinal: false).isEmpty)
        #expect(buffer.ingest(text: "The price is 12.50", isFinal: true) == ["The price is 12.50"])
    }

    @Test func `keeps a web address in one piece while it is still arriving`() {
        var buffer = IncrementalSpeechBuffer(splitsLongSentences: false)

        #expect(buffer.ingest(text: "Open docs.", isFinal: false).isEmpty)
        #expect(buffer.ingest(text: "Open docs.openclaw.ai for", isFinal: false).isEmpty)
        #expect(buffer.ingest(text: "Open docs.openclaw.ai for details. Then", isFinal: false) ==
            ["Open docs.openclaw.ai for details."])
    }

    @Test(arguments: [
        ("Here:\n```ts\nconst x = 123;\n```", false),
        ("Here:\n```ts\nconst total = items.length;\n```", true),
        ("Here:\n~~~ts\nconst total = items.length;\n~~~", true),
        ("No code here.", false),
    ])
    func `counts only the lines inside a code block`(_ reply: String, _ isMostlyCode: Bool) {
        var buffer = IncrementalSpeechBuffer()
        _ = buffer.ingest(text: reply, isFinal: true)
        #expect(buffer.isMostlyCode == isMostlyCode)
    }

    @Test(arguments: ["```", "~~~"])
    func `holds a code block back until the reply is complete`(_ fence: String) {
        var buffer = IncrementalSpeechBuffer(splitsLongSentences: false)
        let reply = "To see where you are, run this:\n\(fence)sh\npwd\n"
        #expect(buffer.ingest(text: reply, isFinal: false) == ["To see where you are, run this:"])
        #expect(buffer.ingest(text: reply + fence, isFinal: true) == ["pwd"])
    }

    @Test func `keeps the character that replaces a line break`() {
        var buffer = IncrementalSpeechBuffer()
        #expect(buffer.ingest(text: "Ready\n", isFinal: false) == ["Ready"])
        #expect(buffer.ingest(text: "Ready: all done.", isFinal: true) == [": all done."])
    }

    @Test func `speaks a corrected sentence from its start`() {
        var buffer = IncrementalSpeechBuffer()

        #expect(buffer.ingest(text: "Hello. ", isFinal: false) == ["Hello."])
        #expect(buffer.ingest(text: "Hello. The total is 12. It", isFinal: false) == ["The total is 12."])
        #expect(buffer.ingest(text: "Hello. The total is 15. It is paid.", isFinal: true) ==
            ["The total is 15. It is paid."])
    }

    @Test func `joined sentences are corrected together`() {
        var buffer = IncrementalSpeechBuffer()

        #expect(buffer.ingest(text: "One. ", isFinal: false) == ["One."])
        #expect(buffer.ingest(text: "One. Two. Th", isFinal: false) == ["Two."])
        #expect(buffer.ingest(text: "One. Two. Three. And", isFinal: false) == ["Three."])
        buffer.joinSegments(from: buffer.segmentStarts[1])
        #expect(buffer.ingest(text: "One. Two. Four.", isFinal: true) == ["Two. Four."])
        #expect(buffer.correctedFrom == 4)
    }

    @Test func `a long sentence can wait for its end`() {
        let sentence = "I went through the whole list twice and fixed every entry that still pointed to the old address."
        var buffer = IncrementalSpeechBuffer(splitsLongSentences: false)

        #expect(buffer.ingest(text: String(sentence.prefix(90)), isFinal: false).isEmpty)
        #expect(buffer.ingest(text: sentence + " It", isFinal: false) == [sentence])
    }

    @Test func `a dropped line break does not repeat the sentence`() {
        var buffer = IncrementalSpeechBuffer()

        #expect(buffer.ingest(text: "Done.\n", isFinal: false) == ["Done."])
        #expect(buffer.ingest(text: "Done.", isFinal: true).isEmpty)
    }

    @Test func `a number can end the reply`() {
        var buffer = IncrementalSpeechBuffer()

        #expect(buffer.ingest(text: "The answer is 12. It", isFinal: false) == ["The answer is 12."])
        #expect(buffer.ingest(text: "The answer is 12. It was 11.", isFinal: true) == ["It was 11."])
    }

    @Test(arguments: ["Checking", "Checking."])
    func `speaks a single-line JSON correction`(_ initial: String) {
        var buffer = IncrementalSpeechBuffer()
        _ = buffer.ingest(text: initial, isFinal: false)
        let correction = #"{"status":"ready"}"#
        #expect(buffer.ingest(text: correction, isFinal: true) == [correction])
    }
}
