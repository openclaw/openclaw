import OpenClawChatUI

func testChatText(
    role: String,
    text: String,
    at timestamp: Double?,
    runID: String? = nil,
    stopReason: String? = nil,
    phase: String? = nil) -> OpenClawChatMessage
{
    OpenClawChatMessage(
        role: role,
        content: [.init(type: "text", text: text)],
        timestamp: timestamp,
        transcriptRunID: runID,
        stopReason: stopReason,
        phase: phase)
}
