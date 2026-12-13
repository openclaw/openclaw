import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatStreamShapeTests: XCTestCase {
    func testPacedShapeTracksThinkingResponseAndClear() {
        let model = self.makeModel()
        defer { model.detachTransport() }
        let steps: [(String?, Int)] = [
            (" ", 1),
            ("<think>Reasoning", 2),
            ("<think>Reasoning continues", 2),
            ("<think>Reasoning</think><final>Answer", 3),
            ("<think>Reasoning</think><final>Answer continues", 3),
            (nil, 4),
        ]
        for (text, revision) in steps {
            model.updateStreamingAssistantText(text)
            if let scheduledID = model.streamPacing.scheduledID {
                model.flushStreamingAssistantDisplay(scheduledID: scheduledID)
            }
            XCTAssertEqual(model.liveTextShape, revision)
            XCTAssertEqual(model.hasStreamingAssistantText, text != nil)
        }
        XCTAssertEqual(model.displayedStreamingAssistantText, steps[4].0)
        XCTAssertNil(model.liveAssistantTextShape)
    }

    func testPacedShapeComparesBothTextsAgainstCurrentHistory() throws {
        let model = self.makeModel()
        defer { model.detachTransport() }
        model.updateStreamingAssistantText("Answer", runID: "run")
        model.updateStreamingAssistantText("Answer complete", runID: "run")
        model.appendMessage(OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "Answer complete")],
            timestamp: 1,
            transcriptRunID: "run",
            phase: "final_answer"))
        XCTAssertNil(model.liveAssistantTextShape)
        let shape = model.liveTextShape
        let timeline = model.timelineRevision
        try model.flushStreamingAssistantDisplay(scheduledID: XCTUnwrap(model.streamPacing.scheduledID))
        XCTAssertNil(model.liveAssistantTextShape)
        XCTAssertEqual(model.liveTextShape, shape)
        XCTAssertEqual(model.timelineRevision, timeline)
        model.updateStreamingAssistantText("Distinct follow-up", runID: "run")
        try model.flushStreamingAssistantDisplay(scheduledID: XCTUnwrap(model.streamPacing.scheduledID))
        XCTAssertEqual(model.liveAssistantTextShape, "Distinct follow-up")
        XCTAssertEqual(model.liveTextShape, shape + 1)
    }

    private func makeModel() -> OpenClawChatViewModel {
        OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appleReviewDemo))
    }
}
