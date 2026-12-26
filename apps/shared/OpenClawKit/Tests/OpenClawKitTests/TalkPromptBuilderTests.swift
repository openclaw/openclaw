import XCTest
@testable import OpenClawKit

final class TalkPromptBuilderTests: XCTestCase {
    func testBuildPreservesTranscriptWithAndWithoutVoiceDirective() {
        let transcript = "First line\n\nSecond line"
        let directive = #"{"voice":"<id>","once":true}"#
        let prompt = TalkPromptBuilder.build(transcript: transcript, interruptedAtSeconds: nil)
        let withoutHint = TalkPromptBuilder.build(
            transcript: transcript,
            interruptedAtSeconds: nil,
            includeVoiceDirectiveHint: false)

        XCTAssertTrue(prompt.contains(directive))
        XCTAssertFalse(withoutHint.contains(directive))
        XCTAssertTrue(prompt.hasSuffix("\n\n\(transcript)"))
        XCTAssertTrue(withoutHint.hasSuffix("\n\n\(transcript)"))
        XCTAssertFalse(withoutHint.hasPrefix("\n\n"))
    }

    func testBuildIncludesRoundedInterruptionOnlyWhenProvided() {
        let time = #"(?<![\d.])1\.2(?![\d.])"#
        let prompt = TalkPromptBuilder.build(transcript: "Hi", interruptedAtSeconds: 1.234)
        let uninterrupted = TalkPromptBuilder.build(transcript: "Hi", interruptedAtSeconds: nil)

        XCTAssertNotNil(prompt.range(of: time, options: .regularExpression))
        XCTAssertNil(uninterrupted.range(of: time, options: .regularExpression))
        XCTAssertTrue(prompt.hasSuffix("\n\nHi"))
    }
}
