import Foundation
import OpenClawKit
import OpenClawProtocol
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

struct ChatSideChatTests {
    @Test(arguments: [false, true])
    @MainActor func `quoted Side Chat follows the current roster without changing parent focus`(
        incognito: Bool) async throws
    {
        let app = NodeAppModel()
        app.connectedGatewayID = "quoted-side-" + UUID().uuidString
        try #require(app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil))
        defer { app.voiceWake.stop() }
        let bravo = AgentSummary(id: "bravo")
        let charlie = AgentSummary(id: "charlie")
        app.gatewayDefaultAgentId = "alpha"
        app.gatewayAgents = [bravo, charlie]
        let parent = app.chatSessionKey
        let key = "agent:bravo:dashboard:child"
        let visit = ChatSideChatVisit(key: key, appModel: app, incognito: incognito)
        let side = visit.model
        defer { side.detachTransport() }
        let focus = ChatExcerptFocus()
        app.gatewayAgents = []
        #expect(!focus.startNewChat(in: side))
        #expect(side.sessionKey == key)
        app.gatewayAgents = [charlie]
        try #require(focus.startNewChat(in: side))
        let quote = OpenClawChatReplyTarget(messageID: UUID(), excerpt: "Chosen words", senderLabel: "Writer")
        side.replyTarget = quote
        #expect(side.currentSessionTarget.agentID == nil)
        #expect(OpenClawChatSessionKey.agentID(from: side.currentSessionTarget.sessionKey) == "charlie")
        #expect(ChatSideChatVisit.agentID(for: side) == "charlie")
        #expect(OpenClawChatSessionEntry(key: side.sessionKey).isIncognitoSession == incognito)
        #expect(side.newChatDraft?.excerptFocus === focus)
        #expect(side.replyTarget == quote)
        #expect(app.selectedAgentId == nil)
        #expect(app.chatSessionKey == "agent:charlie:main")
        #expect(parent == "agent:bravo:main")
        side.input = "Keep this quote"
        #expect(side.canSend)
        app.gatewayAgents = [bravo]
        #expect(!side.canSend)
        side.input += " here"
        #expect(side.replyTarget == quote)
        app.gatewayAgents = []
        #expect(!side.canSend)
        app.gatewayAgents = [charlie]
        #expect(side.canSend)
        #expect(side.input == "Keep this quote here")
        if incognito {
            #expect(side.outbox == nil)
            #expect(side.composerDraftStore == nil)
        }
        app.gatewayAgents = [bravo]
        #expect(!(visit.isComposerSendEnabled && side.canSend))
        if incognito {
            let file = OpenClawPendingAttachment(
                url: nil, data: Data([1]), fileName: "note.txt", mimeType: "text/plain", preview: nil)
            side.attachments.append(file)
            let blocked = visit.recoveryStatus(choose: {})
            #expect(blocked?.text == String(localized: "Remove attachments to switch agents."))
            #expect(blocked?.action?.title == nil)
            side.removeAttachment(file.id)
            #expect(visit.recoveryStatus(choose: {})?.action?.title == String(localized: "Choose agent"))
            #expect(side.input == "Keep this quote here")
            #expect(side.replyTarget == quote)
        }
        side.input = "/new with text"
        #expect(!side.canSend)
        side.input = "/new"
        app.gatewayAgents = []
        #expect(!visit.isComposerSendEnabled)
        app.gatewayAgents = [bravo]
        try #require(visit.isComposerSendEnabled && side.canSend)
        let previous = side.sessionKey
        await side.send()?.value
        #expect(side.isNewChatDraft)
        #expect(side.sessionKey != previous)
        #expect(ChatSideChatVisit.agentID(for: side) == "bravo")
        #expect(OpenClawChatSessionEntry(key: side.sessionKey).isIncognitoSession == incognito)
        #expect(side.input.isEmpty)
        #expect(side.replyTarget == nil)
        try #require(app.apply(.dropped, to: .operator, route: nil))
        #expect(!app.isOperatorGatewayConnected)
        #expect(!focus.startNewChat(in: side))
    }

    @Test(arguments: [false, true], [false, true])
    @MainActor func `a Home reroute preserves the visit but navigation and disconnect do not`(
        incognito: Bool, newDraft: Bool) throws
    {
        let app = NodeAppModel()
        app.connectedGatewayID = "side-visit-" + UUID().uuidString
        try #require(app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil))
        app.gatewayDefaultAgentId = "alpha"
        app.gatewayAgents = [AgentSummary(id: "bravo")]
        let home = OpenClawChatSessionTarget(sessionKey: app.chatSessionKey, agentID: nil)
        let key = incognito ? "agent:bravo:dashboard:incognito-child" : "agent:bravo:dashboard:child"
        let visit = ChatSideChatVisit(key: key, appModel: app, incognito: incognito)
        defer {
            visit.model.detachTransport()
            app.voiceWake.stop()
        }
        if newDraft { try #require(visit.model.openNewChatDraft?(false) == true) }
        try #require(visit.model.isNewChatDraft == newDraft)
        let target = visit.model.currentSessionTarget
        visit.model.input = "Unsent edit"
        app.gatewayAgents = [AgentSummary(id: "charlie")]
        let next = OpenClawChatSessionTarget(sessionKey: app.chatSessionKey, agentID: nil)
        try #require(home.sessionKey == "agent:bravo:main" && next.sessionKey == "agent:charlie:main")
        #expect(visit.survivesParentChange(from: home, to: next))
        #expect(visit.model.currentSessionTarget == target)
        #expect(visit.model.input == "Unsent edit")
        if incognito {
            #expect(visit.model.composerDraftStore == nil)
            #expect(visit.model.outbox == nil)
        }
        let other = OpenClawChatSessionTarget(sessionKey: "agent:charlie:thread", agentID: nil)
        #expect(!visit.survivesParentChange(from: home, to: other))
        #expect(!visit.survivesParentChange(from: other, to: next))
        if newDraft {
            app.openChat(sessionKey: nil)
        } else {
            try #require(app.apply(.dropped, to: .operator, route: nil))
        }
        #expect(!visit.survivesParentChange(from: home, to: next))
    }

    @Test(arguments: ["empty", "pending", "failed"])
    @MainActor func `a created Side Chat keeps new and explains the roster state`(state: String) async throws {
        let app = NodeAppModel()
        app.connectedGatewayID = "side-new-" + UUID().uuidString
        try #require(app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil))
        let key = "agent:bravo:dashboard:child"
        let visit = ChatSideChatVisit(key: key, appModel: app, incognito: false)
        let side = visit.model
        defer {
            side.detachTransport()
            app.voiceWake.stop()
        }
        let expected: String
        switch state {
        case "empty":
            app.gatewayAgents = [AgentSummary(id: "bravo")]
            app.gatewayAgents = []
            expected = "No agents available. Ask your administrator for access."
        case "failed":
            await app.refreshGatewayOverviewIfConnected()
            try #require(app.showsGatewayAgentRosterRetry)
            expected = "Couldn’t load agents. Open the sidebar and retry."
        default:
            try #require(app.isVerifyingChatRoster)
            expected = "Agents are loading. Wait a moment and try again."
        }
        side.input = "/new"
        try #require(visit.isComposerSendEnabled && side.canSend)
        await side.send()?.value
        #expect(app.toasts.current?.toast.text == expected)
        #expect(side.input == "/new")
        #expect(side.sessionKey == key)
        #expect(!side.isNewChatDraft)
        app.gatewayAgents = [AgentSummary(id: "charlie")]
        await side.send()?.value
        #expect(side.isNewChatDraft)
        #expect(ChatSideChatVisit.agentID(for: side) == "charlie")
        #expect(side.input.isEmpty)
    }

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

    @Test func `creation refusals give distinct next steps without exposing session keys`() {
        func refusal(_ code: String) -> String {
            ChatSideChat.creationFailure(GatewayResponseError(
                method: "sessions.create", code: code, message: "Session private-key is busy", details: nil))
        }
        let messages = [refusal("UNAVAILABLE"), refusal("FORBIDDEN"), refusal("INVALID_REQUEST")]
        #expect(Set(messages).count == 3)
        #expect(messages.allSatisfy { !$0.isEmpty && !$0.contains("private-key") })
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

    @Test @MainActor func `private side chats bypass durable storage before session metadata arrives`() async throws {
        let app = NodeAppModel()
        defer { app.voiceWake.stop() }
        let gatewayID = "side-chat-\(UUID().uuidString)"
        app.connectedGatewayID = gatewayID
        let databases = try #require(await app.prepareClientDatabases())
        defer { try? databases.removeGatewayData(gatewayID: gatewayID) }
        let key = "agent:main:dashboard:child"
        let ordinary = ChatSideChatVisit(key: key, appModel: app, incognito: false).model
        defer { ordinary.detachTransport() }
        let transport = try #require(ordinary.transport as? IOSGatewayChatTransport)
        #expect(ordinary.transcriptCache != nil)
        #expect(ordinary.outbox != nil)
        let store = try #require(ordinary.composerDraftStore)
        #expect(transport.imageCacheProvider != nil)

        for (childKey, privateParent) in [(key, true), ("agent:main:dashboard:incognito-child", false)] {
            let child = ChatSideChatVisit(key: childKey, appModel: app, incognito: privateParent).model
            defer { child.detachTransport() }
            let childTransport = try #require(child.transport as? IOSGatewayChatTransport)
            #expect(child.transcriptCache == nil)
            #expect(child.outbox == nil)
            #expect(child.composerDraftStore == nil)
            #expect(childTransport.outboxGatewayID == nil)
            #expect(childTransport.imageCacheProvider == nil)
            child.input = "private draft"
            await child.persistComposerDraft()
            #expect(await store.loadComposerDraft(key: childKey) == .empty)
        }
    }

    @Test func `busy private sessions keep their scope and last complete reply`() {
        let request = ChatSideChat.request(
            target: .init(sessionKey: "global", agentID: "design"), running: true, incognito: true)
        #expect(request.params["agentId"]?.value as? String == "design")
        #expect(request.params["forkFrom"]?.value as? String == "last-completed")
        #expect(request.params["incognito"]?.value as? Bool == true)
    }
}
