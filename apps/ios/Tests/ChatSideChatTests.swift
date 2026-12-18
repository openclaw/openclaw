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

    @Test func `creating a side chat requires write access`() {
        #expect(!ChatSideChat.canCreate(scopes: ["operator.read"]))
        #expect(ChatSideChat.canCreate(scopes: ["operator.write"]))
        #expect(ChatSideChat.canCreate(scopes: ["operator.sessions.write"]))
        #expect(ChatSideChat.canCreate(scopes: ["operator.admin"]))
    }

    @Test func `side chat follows the parent agent and never sends a turn`() {
        let request = ChatSideChat.request(
            target: .init(sessionKey: "agent:design:dashboard:review", agentID: nil), running: false, incognito: false)
        #expect(request.method == "sessions.create")
        #expect(request.params["parentSessionKey"]?.value as? String == "agent:design:dashboard:review")
        #expect(request.params["agentId"]?.value as? String == "design")
        #expect(request.params["fork"]?.value as? Bool == true)
        #expect(request.params["surface"]?.value as? String == "side-chat")
        #expect(request.params["message"] == nil)
        #expect(request.params["forkFrom"] == nil)
        #expect(request.params["incognito"] == nil)
    }

    @Test func `a partial incognito row stays private without a flag`() throws {
        let data = Data(#"{"key":"agent:main:dashboard:incognito-demo","createdSurface":"side-chat"}"#.utf8)
        let row = try JSONDecoder().decode(OpenClawChatSessionEntry.self, from: data)
        #expect(row.isIncognitoSession)
        #expect(row.createdSurface == "side-chat")
        #expect(!OpenClawChatSessionEntry(key: "agent:main:dashboard:ordinary").isIncognitoSession)
    }

    @Test func `busy private sessions keep their scope and last complete reply`() {
        let request = ChatSideChat.request(
            target: .init(sessionKey: "global", agentID: "design"), running: true, incognito: true)
        #expect(request.params["agentId"]?.value as? String == "design")
        #expect(request.params["forkFrom"]?.value as? String == "last-completed")
        #expect(request.params["incognito"]?.value as? Bool == true)
    }
}
