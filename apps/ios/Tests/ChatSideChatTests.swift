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
        #expect(failure(["reason": AnyCodable("timeout")]) == "Side chat timed out.")
        #expect(failure(["code": AnyCodable("SESSION_COMPANION_BUSY")]) ==
            "Side chat is already answering a question.")
        #expect(failure([:]) == "Side chat couldn’t answer this question.")
    }
}
