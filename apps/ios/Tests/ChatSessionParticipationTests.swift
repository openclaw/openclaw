import Foundation
import OpenClawProtocol
import Testing
@testable import OpenClawChatUI

struct ChatSessionParticipationTests {
    private static func frame(_ event: String, _ payload: String) throws -> EventFrame {
        try JSONDecoder().decode(
            EventFrame.self,
            from: Data(#"{"type":"event","event":"\#(event)","payload":\#(payload)}"#.utf8))
    }

    @Test func `your own turn waiting for the creator decodes as a notice`() throws {
        let frame = try Self.frame(
            "session.approval",
            #"{"phase":"participant","sessionKey":"agent:main:shared","updatedAtMs":5,"approvalId":"a-1","runId":"r-1","participantId":"obviyus","status":"pending","expiresAtMs":99}"#)
        guard case let .sessionParticipantApproval(approval) = OpenClawChatGatewayPayloadCodec.event(from: frame) else {
            Issue.record("expected a participant approval")
            return
        }
        #expect(approval.approvalId == "a-1")
        #expect(approval.isPending)
    }

    @Test func `the creator's review events are not a participant notice`() throws {
        let frame = try Self.frame(
            "session.approval",
            #"{"phase":"pending","sessionKey":"agent:main:shared","updatedAtMs":5,"approval":{}}"#)
        #expect(OpenClawChatGatewayPayloadCodec.event(from: frame) == nil)
    }

    @Test func `your turn's notice leads the pills and opens nothing`() {
        var input = ChatActivityInput()
        input.waitsForCreatorApproval = true
        let pills = ChatActivityRules.pills(input)
        #expect(pills.map(\.kind) == [.approvalWaiting])
        #expect(pills.allSatisfy { $0.isPassive })
    }

    @Test func `the approval notice reads as a status line without a final period`() {
        let pill = ChatActivityRules.approvalWaiting()
        #expect(pill.label == "Waiting for the session creator’s approval")
        #expect(!pill.label.hasSuffix("."))
        #expect(pill.accessibilityLabel == pill.label)
    }
}
