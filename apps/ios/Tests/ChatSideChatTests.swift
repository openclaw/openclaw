import Foundation
import OpenClawChatUI
import OpenClawKit
import Testing
@testable import OpenClaw

struct ChatSideChatTests {
    @Test func `side chat immediately follows new chat for a saved chat only`() {
        let saved = ChatActionsMenu.sections(
            isMainChat: false,
            isSaved: true,
            hasInfoPage: true,
            hasContextUsage: false,
            canArchive: true,
            canShare: true,
            canSideChat: true)
        #expect(saved.first == [.newChat, .sideChat, .share])
        #expect(saved.last == [.archive])
        let draft = ChatActionsMenu.sections(
            isMainChat: false,
            isSaved: false,
            hasInfoPage: false,
            hasContextUsage: false,
            canArchive: false,
            canSideChat: true)
        #expect(draft.first == [.newChat])
    }

    @Test func `failures use the Gateway's reason`() {
        func failure(_ details: [String: AnyCodable]) -> String {
            ChatSideChatClient.failure(GatewayResponseError(
                method: "sessions.companion.ask", code: "UNAVAILABLE", message: nil, details: details))
        }
        #expect(failure(["reason": AnyCodable("timeout")]) == "Side chat timed out")
        #expect(failure(["code": AnyCodable("SESSION_COMPANION_BUSY")]) ==
            "Side chat is already answering a question.")
        #expect(failure([:]) == "Side chat couldn’t answer this question.")
        let deadline = NSError(domain: "Gateway", code: 5, userInfo: [NSLocalizedDescriptionKey: "timed out"])
        #expect(ChatSideChatClient.failure(deadline) == "Side chat timed out")
    }

    @Test func `questions are trimmed like the Gateway trims them`() {
        #expect(ChatSideChatDraft("\u{FEFF}Which files changed?\u{2028} ").question == "Which files changed?")
        #expect(!ChatSideChatDraft("\u{FEFF}\u{00A0}\n").canSend)
        #expect(ChatSideChatDraft("\u{0085}Why?\u{0085}").question == "\u{0085}Why?\u{0085}")
    }

    @MainActor
    @Test func `a new question replaces a failed one only after it is discarded`() {
        let transcript = ChatSideChatTranscript()
        transcript.receiveHistory([])
        transcript.receiveFailure("Which files changed?", error: CancellationError())
        transcript.receiveHistory([])
        #expect(transcript.replacesFailed("What should I review?"))
        #expect(!transcript.beginSend("What should I review?"))
        #expect(transcript.failed?.question == "Which files changed?")
        #expect(!transcript.replacesFailed("Which files changed?"))
        transcript.discardFailed()
        #expect(transcript.beginSend("What should I review?"))
        #expect(transcript.pending == "What should I review?")
    }

    @Test func `side chat needs read access, not only session access`() {
        #expect(ChatSideChatClient.canRead(scopes: ["operator.read"]))
        #expect(ChatSideChatClient.canRead(scopes: ["operator.write"]))
        #expect(ChatSideChatClient.canRead(scopes: ["operator.admin"]))
        #expect(!ChatSideChatClient.canRead(scopes: ["operator.sessions.read", "operator.sessions.write"]))
    }

    @Test func `questions use the Gateway Unicode scalar limit after trimming`() {
        let boundary = String(repeating: "👍🏽", count: 200)
        #expect(ChatSideChatDraft("  \(boundary)\n").canSend)
        #expect(!ChatSideChatDraft(boundary + "?").canSend)
        #expect(ChatSideChatDraft(String(repeating: "e\u{301}", count: 201)).isTooLong)
        #expect(!ChatSideChatDraft("  \n").canSend)
    }

    @MainActor
    @Test func `a draft survives reconnect only in the same chat and account`() throws {
        let app = NodeAppModel()
        app.connectedGatewayID = "test-gateway"
        let owner = GatewaySessionInfo(profileID: "first")
        app.apply(.connected(owner), to: .operator, route: nil)
        let target = OpenClawChatSessionTarget(sessionKey: "agent:ink:notes", agentID: "ink")
        let transcript = try #require(app.operatorDrafts?.openSideChat(target))
        transcript.receiveHistory([])
        transcript.draft = "Who?"
        app.apply(.dropped, to: .operator, route: nil)
        app.apply(.connected(owner), to: .operator, route: nil)
        let other = OpenClawChatSessionTarget(sessionKey: "agent:ink:other", agentID: "ink")
        #expect(app.operatorDrafts?.openSideChat(other).draft == "")
        let reopened = try #require(app.operatorDrafts?.openSideChat(target))
        #expect(!reopened.canSend)
        reopened.receiveHistory([])
        #expect(reopened.draft == "Who?")
        app.apply(.connected(GatewaySessionInfo(profileID: "second")), to: .operator, route: nil)
        #expect(app.operatorDrafts?.openSideChat(target).draft == "")
    }

    @MainActor
    @Test func `sending waits for Gateway history and a reset removes old answers`() {
        let transcript = ChatSideChatTranscript()
        #expect(!transcript.canSend)
        let earlier = ChatSideChatExchange(question: "Where?", answer: "Here", ts: 1)
        let recent = ChatSideChatExchange(question: "When?", answer: "Now", ts: 2)
        transcript.receiveHistory([recent, earlier])
        #expect(transcript.canSend)
        #expect(transcript.exchanges == [earlier, recent])
        transcript.receiveFailure("Who?", error: URLError(.timedOut))
        transcript.receiveHistory([])
        #expect(transcript.exchanges.isEmpty)
        #expect(transcript.failed?.question == "Who?")
    }

    @MainActor
    @Test func `retry checks for an answer that arrived after the failure appeared`() {
        let transcript = ChatSideChatTranscript()
        transcript.receiveHistory([])
        transcript.receiveFailure("When?", error: URLError(.timedOut))
        #expect(transcript.receiveHistory([]) == nil)
        #expect(!transcript.beginSend("When?"))
        #expect(!transcript.canSend)
        #expect(transcript.receiveHistory([]) == "When?")
        transcript.receiveFailure("When?", error: URLError(.timedOut))
        transcript.receiveHistory([])
        #expect(!transcript.beginSend("When?"))
        let saved = ChatSideChatExchange(question: "When?", answer: "Now", ts: 3)
        #expect(transcript.receiveHistory([saved]) == nil)
        #expect(transcript.failed == nil)
        #expect(transcript.exchanges == [saved])
    }

    @MainActor
    @Test func `a busy rejection stays retryable when another client asked the same question`() {
        let transcript = ChatSideChatTranscript()
        transcript.receiveHistory([])
        let busy = GatewayResponseError(
            method: "sessions.companion.ask",
            code: "UNAVAILABLE",
            message: nil,
            details: ["code": AnyCodable("SESSION_COMPANION_BUSY")])
        transcript.receiveFailure("When?", error: busy)
        let other = ChatSideChatExchange(question: "When?", answer: "Yesterday", ts: 1)
        transcript.receiveHistory([other])
        #expect(transcript.failed?.question == "When?")
        #expect(!transcript.beginSend("When?"))
        #expect(transcript.receiveHistory([other]) == "When?")
        #expect(transcript.beginSend("When?"))
        #expect(transcript.pending == "When?")
    }

    @MainActor
    @Test func `a busy retry still recovers the original timed out question`() {
        let transcript = ChatSideChatTranscript()
        transcript.receiveHistory([])
        transcript.receiveFailure("When?", error: URLError(.timedOut))
        transcript.receiveHistory([])
        #expect(!transcript.beginSend("When?"))
        #expect(transcript.receiveHistory([]) == "When?")
        #expect(transcript.beginSend("When?"))
        transcript.receiveFailure("When?", error: GatewayResponseError(
            method: "sessions.companion.ask",
            code: "UNAVAILABLE",
            message: nil,
            details: ["code": AnyCodable("SESSION_COMPANION_BUSY")]))
        transcript.receiveHistory([])
        transcript.refreshHistory()
        let saved = ChatSideChatExchange(question: "When?", answer: "Now", ts: 2)
        #expect(transcript.receiveHistory([saved]) == nil)
        #expect(transcript.failed == nil)
        #expect(transcript.pending == nil)
        #expect(transcript.exchanges == [saved])
    }

    @MainActor
    @Test func `a reopened timeout recovers only a new answer to the failed question`() {
        let transcript = ChatSideChatTranscript()
        let previous = ChatSideChatExchange(question: "When?", answer: "Yesterday", ts: 1)
        transcript.receiveHistory([previous])
        transcript.receiveFailure(previous.question, error: URLError(.timedOut))
        #expect(transcript.history == .loading)
        #expect(!transcript.canSend)
        let other = ChatSideChatExchange(question: "Where?", answer: "Here", ts: 2)
        transcript.receiveHistory([previous, other])
        #expect(transcript.history == .loaded)
        #expect(transcript.failed?.question == previous.question)
        #expect(transcript.canSend)

        transcript.refreshHistory()
        #expect(transcript.history == .loading)
        transcript.history = .failed
        #expect(!transcript.canSend)
        transcript.history = .loading
        let saved = ChatSideChatExchange(question: previous.question, answer: "Now", ts: 3)
        transcript.receiveHistory([previous, other, saved])
        #expect(transcript.failed == nil)
        #expect(transcript.history == .loaded)
        #expect(transcript.exchanges == [previous, other, saved])
    }
}
