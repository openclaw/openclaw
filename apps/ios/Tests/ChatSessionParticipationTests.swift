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

    @Test func `a suggestion notice leads the pills and opens nothing`() {
        var input = ChatActivityInput()
        input.suggestions = [OpenClawSessionSuggestion(
            id: "s-1", sessionKey: "s", agentId: "main",
            author: OpenClawSessionPerson(id: "obviyus", label: "obviyus"),
            text: "Rerun it", createdAt: 1, state: "pending")]
        let pills = ChatActivityRules.pills(input)
        #expect(pills.map(\.kind) == [.suggestion("s-1")])
        let allPassive = pills.allSatisfy(\.isPassive)
        #expect(allPassive)
        #expect(pills[0].person?.id == "obviyus")
        #expect(pills[0].label == "obviyus’s suggestion")
    }

    @Test func `your own pending suggestion reads as yours`() {
        var input = ChatActivityInput()
        input.suggestions = [OpenClawSessionSuggestion(
            id: "s-1", sessionKey: "s", agentId: "main",
            author: OpenClawSessionPerson(id: "you", label: "Victor"),
            text: "Rerun it", createdAt: 1, state: "pending")]
        input.viewerID = "you"
        let pill = ChatActivityRules.pills(input).first
        #expect(pill?.label == "Your suggestion")
        #expect(pill?.accessibilityLabel == "Your suggestion, Awaiting approval")
        #expect(pill?.person?.id == "you")
        #expect(pill?.isPassive == true)
        input.viewerID = "someone-else"
        #expect(ChatActivityRules.pills(input).first?.label == "Victor’s suggestion")
        input.viewerID = nil
        #expect(ChatActivityRules.pills(input).first?.label == "Victor’s suggestion")
    }

    @Test func `waiting for the creator is a narrow strip line without a button`() {
        let status = OpenClawChatViewModel.participantApprovalStatus()
        #expect(status.text == "Waiting for the creator’s approval")
        #expect(!status.text.hasSuffix("."))
        #expect(status.action == nil)
        #expect(!status.isWide)
        #expect(status.systemImage == "hourglass")
        #expect(status.tone == .info)
    }

    @Test @MainActor func `the connection outranks waiting for the creator, which comes back after it`() {
        let now = ContinuousClock.now
        let strip = OpenClawChatStatusStrip(now: { now }, voiceOverRunning: { false })
        strip.post(OpenClawChatViewModel.participantApprovalStatus())
        strip.post(OpenClawChatStatus(
            id: "connection",
            priority: OpenClawChatStatusPriority.reconnecting,
            text: "Reconnecting…",
            tone: .progress,
            scope: .app))
        #expect(strip.current?.id == "connection")
        strip.clear("connection")
        #expect(strip.current?.id == OpenClawChatViewModel.participantApprovalStripID)
        strip.chatDidChange()
        #expect(strip.current?.id == OpenClawChatViewModel.participantApprovalStripID)
        strip.clear(OpenClawChatViewModel.participantApprovalStripID)
        #expect(strip.current == nil)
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
