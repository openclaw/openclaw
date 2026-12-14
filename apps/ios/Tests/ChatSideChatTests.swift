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
            canArchive: false,
            canShare: true,
            canSideChat: true)
        #expect(saved.first == [.newChat, .sideChat, .share])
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
    }

    @Test func `questions use the Gateway Unicode scalar limit after trimming`() {
        let boundary = String(repeating: "👍🏽", count: 200)
        #expect(ChatSideChatDraft("  \(boundary)\n").canSend)
        #expect(!ChatSideChatDraft(boundary + "?").canSend)
        #expect(ChatSideChatDraft(String(repeating: "e\u{301}", count: 201)).isTooLong)
        #expect(!ChatSideChatDraft("  \n").canSend)
    }

    @MainActor
    @Test func `late history and a retry preserve the new answer exactly once`() {
        let transcript = ChatSideChatTranscript()
        let earlier = ChatSideChatExchange(question: "Where?", answer: "Here", ts: 1)
        let recent = ChatSideChatExchange(question: "When?", answer: "Now", ts: 2)
        transcript.receiveAnswer(recent)
        #expect(transcript.exchanges == [recent])
        transcript.history = .failed
        #expect(transcript.exchanges == [recent])
        let newer = ChatSideChatExchange(question: "Who?", answer: "Me", ts: 3)
        transcript.receiveHistory([earlier, recent, newer])
        #expect(transcript.history == .loaded)
        #expect(transcript.exchanges == [earlier, recent, newer])
    }
}
