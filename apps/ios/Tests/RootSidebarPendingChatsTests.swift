import Foundation
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

@Suite(.serialized, .testWaitLimit)
struct RootSidebarPendingChatsTests {
    @Test @MainActor func `a chat started offline keeps one row and its title until the Gateway names it`() async throws {
        let gatewayID = "pending-chats-" + UUID().uuidString
        let app = NodeAppModel()
        app.connectedGatewayID = gatewayID
        let store = try #require(await app.prepareChatOfflineStore())
        try await store.storeSessionRoutingIdentity(#require(OpenClawChatSessionRoutingIdentity(
            scope: "per-sender", mainSessionKey: "main", defaultAgentID: "main")))
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        defer { app.voiceWake.stop() }

        let key = "agent:main:ios-\(UUID().uuidString.lowercased())"
        func command(_ text: String, key: String) -> OpenClawChatOutboxCommand {
            OpenClawChatOutboxCommand(
                id: UUID().uuidString,
                sessionKey: key,
                routingContract: "per-sender|main|main",
                agentID: "main",
                text: text,
                thinking: "off",
                newChatSettings: .init(),
                createdAt: Date().timeIntervalSince1970,
                status: .queued,
                retryCount: 0,
                lastError: nil)
        }
        let first = command("Dinner ideas", key: key)
        let other = command("Never sent", key: key + "-other")
        let model = RootSidebarModel()
        let observer = Task { await model.observePendingChats(appModel: app) }
        defer { observer.cancel() }
        #expect(await store.enqueueCommand(first))
        while model.listedSessions.isEmpty {
            try Task.checkCancellation()
            await Task.yield()
        }
        #expect(model.listedSessions.map(SessionPresentation.title) == ["Dinner ideas"])

        #expect(await store.enqueueCommand(other))
        while model.listedSessions.count < 2 {
            try Task.checkCancellation()
            await Task.yield()
        }
        var row = OpenClawChatSessionEntry(key: key, agentId: "main")
        #expect(await store.confirmCommand(id: first.id, attemptVersion: first.attemptVersion) != .unavailable)
        #expect(await store.cancelCommand(id: other.id) == .updated)
        while model.listedSessions.count > 1 {
            try Task.checkCancellation()
            await Task.yield()
        }
        #expect(model.listedSessions.map(SessionPresentation.title) == ["Dinner ideas"])
        model.applyRoster(.init(sessions: [row], isCached: false), activeAgentID: "main")
        for _ in 0..<50 {
            await Task.yield()
        }
        #expect(model.listedSessions.map(SessionPresentation.title) == ["Dinner ideas"])

        row.label = "Friday dinner"
        model.applyRoster(.init(sessions: [row], isCached: false), activeAgentID: "main")
        #expect(model.listedSessions.map(SessionPresentation.title) == ["Friday dinner"])

        #expect(app.canStartNewChat)
        await app.purgeChatTranscriptCache(gatewayID: gatewayID)
    }
}
