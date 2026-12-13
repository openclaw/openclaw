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

    @Test func `a suggestion event carries its author and state`() throws {
        let frame = try Self.frame(
            "session.suggestion",
            #"{"action":"added","suggestion":{"id":"s-1","sessionKey":"agent:main:shared","agentId":"main","author":{"type":"human","id":"obviyus","label":"obviyus"},"text":"Rerun it","createdAt":1,"state":"pending"}}"#)
        guard case let .sessionSuggestion(event) = OpenClawChatGatewayPayloadCodec.event(from: frame) else {
            Issue.record("expected a suggestion event")
            return
        }
        #expect(event.suggestion.author.displayName == "obviyus")
        #expect(event.suggestion.isPending)
    }

    @Test func `resolved suggestions leave the pending list`() {
        func suggestion(_ id: String, _ state: String, at time: Double) -> OpenClawSessionSuggestion {
            OpenClawSessionSuggestion(
                id: id, sessionKey: "s", agentId: "main",
                author: OpenClawSessionPerson(id: "obviyus", label: "obviyus"),
                text: "Rerun it", createdAt: time, state: state)
        }
        var state = ChatSessionSuggestionsState()
        state.apply(suggestion("late", "pending", at: 2))
        state.apply(suggestion("early", "pending", at: 1))
        #expect(state.pending.map(\.id) == ["early", "late"])
        state.apply(suggestion("early", "accepted", at: 1))
        #expect(state.pending.map(\.id) == ["late"])
    }

    @Test func `notices lead the pills and open nothing`() {
        var input = ChatActivityInput()
        input.waitsForCreatorApproval = true
        input.suggestions = [OpenClawSessionSuggestion(
            id: "s-1", sessionKey: "s", agentId: "main",
            author: OpenClawSessionPerson(id: "obviyus", label: "obviyus"),
            text: "Rerun it", createdAt: 1, state: "pending")]
        let pills = ChatActivityRules.pills(input)
        #expect(pills.map(\.kind) == [.approvalWaiting, .suggestion("s-1")])
        #expect(pills.allSatisfy { $0.isPassive })
        #expect(pills[1].personInitial == "O")
    }

    @Test func `the approval notice reads as a status line without a final period`() {
        let pill = ChatActivityRules.approvalWaiting()
        #expect(pill.label == "Waiting for the session creator’s approval")
        #expect(!pill.label.hasSuffix("."))
        #expect(pill.accessibilityLabel == pill.label)
    }

    @Test func `only an owner's suggestion pill opens the decision`() {
        var input = ChatActivityInput()
        input.suggestions = [OpenClawSessionSuggestion(
            id: "s-1", sessionKey: "s", agentId: "main",
            author: OpenClawSessionPerson(id: "obviyus", label: "obviyus"),
            text: "Rerun it", createdAt: 1, state: "pending")]
        #expect(ChatActivityRules.pills(input).first?.isPassive == true)
        input.canResolveSuggestions = true
        #expect(ChatActivityRules.pills(input).first?.isPassive == false)
        var state = ChatSessionSuggestionsState()
        state.role = "member"
        #expect(!state.canResolve)
        state.role = "admin"
        #expect(state.canResolve)
    }
}
