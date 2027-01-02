import Foundation
import GRDB
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI
@testable import OpenClawKit

@MainActor
private final class RoutingRestoreGate {
    var requests = 0 {
        didSet {
            if let waiter = self.requestWaiter, self.requests >= waiter.count {
                self.requestWaiter = nil
                waiter.continuation.resume()
            }
        }
    }

    private(set) var reads = 0
    private var released = false
    private var requestWaiter: (count: Int, continuation: CheckedContinuation<Void, Never>)?
    private var readWaiter: CheckedContinuation<Void, Never>?
    private var continuations: [CheckedContinuation<Void, Never>] = []

    func waitUntilRead() async {
        guard self.reads == 0 else { return }
        await withCheckedContinuation { self.readWaiter = $0 }
    }

    func waitForRequests(_ count: Int) async {
        guard self.requests < count else { return }
        await withCheckedContinuation { self.requestWaiter = (count, $0) }
    }

    func didLoad() async {
        self.reads += 1
        self.readWaiter?.resume()
        self.readWaiter = nil
        guard !self.released else { return }
        await withCheckedContinuation { self.continuations.append($0) }
    }

    func release() {
        self.released = true
        let continuations = self.continuations
        self.continuations.removeAll()
        for continuation in continuations {
            continuation.resume()
        }
    }
}

@MainActor
private func routingIdentity(_ key: String) throws -> OpenClawChatSessionRoutingIdentity {
    try #require(OpenClawChatSessionRoutingIdentity(
        scope: "per-sender", mainSessionKey: key, defaultAgentID: "main"))
}

@Suite(.serialized, .testWaitLimit)
struct ChatSessionRoutingRestoreTests {
    @Test(arguments: [false, true])
    @MainActor func `overlapping view and connect`(viewFirst: Bool) async throws {
        let talk = TalkModeManager()
        let model = NodeAppModel(talkMode: talk)
        let gate = RoutingRestoreGate()
        let gatewayID = "routing-overlap-" + UUID().uuidString
        let databases = try OpenClawClientDatabases(
            directoryURL: #require(NodeAppModel.chatDatabaseDirectoryURL()))
        let identity = try routingIdentity("saved-routing-canary")
        await databases.store(gatewayID: gatewayID).storeSessionRoutingIdentity(identity)
        model.connectedGatewayID = gatewayID
        model.testChatSessionRoutingRestoreRequestHandler = { gate.requests += 1 }
        model.testChatSessionRoutingRestoreHandler = { await gate.didLoad() }
        defer {
            gate.release()
            model.testChatSessionRoutingRestoreHandler = nil
            model.testChatSessionRoutingRestoreRequestHandler = nil
            try? databases.removeGatewayData(gatewayID: gatewayID)
            model.voiceWake.stop()
        }

        let view: Task<Void, Never>
        if viewFirst {
            view = Task { await model.restoreChatSessionRoutingIdentityIfNeeded() }
            await gate.waitUntilRead()
            model.prepareForGatewayConnect(stableID: gatewayID)
        } else {
            model.prepareForGatewayConnect(stableID: gatewayID)
            await gate.waitUntilRead()
            view = Task { await model.restoreChatSessionRoutingIdentityIfNeeded() }
        }
        await gate.waitForRequests(2)
        #expect(!talk.isGatewayConnected)
        #expect(model.chatSessionRoutingContract == nil)
        view.cancel()
        model.invalidateOperatorTalkRoute()
        gate.release()
        await view.value
        await model._test_admitTalkAfterSessionHydration()

        print("ROUTING_RESTORE_COUNT viewFirst=", viewFirst, "requests=", gate.requests, "reads=", gate.reads)
        #expect(gate.reads == 1)
        #expect(model.chatSessionRoutingContract == identity.contract)
        #expect(talk.isGatewayConnected)
        #expect(talk.isUsingMainSessionKey(model.chatSessionKey))
    }

    @Test @MainActor func `cancelled only consumer does not publish`() async throws {
        let model = NodeAppModel()
        let gate = RoutingRestoreGate()
        let gatewayID = "routing-cancelled-" + UUID().uuidString
        let databases = try OpenClawClientDatabases(
            directoryURL: #require(NodeAppModel.chatDatabaseDirectoryURL()))
        try await databases.store(gatewayID: gatewayID).storeSessionRoutingIdentity(routingIdentity("cancelled-canary"))
        model.connectedGatewayID = gatewayID
        model.testChatSessionRoutingRestoreHandler = { await gate.didLoad() }
        defer {
            gate.release()
            model.testChatSessionRoutingRestoreHandler = nil
            try? databases.removeGatewayData(gatewayID: gatewayID)
            model.voiceWake.stop()
        }
        let restore = Task { await model.restoreChatSessionRoutingIdentityIfNeeded() }
        await gate.waitUntilRead()
        restore.cancel()
        gate.release()
        await restore.value
        #expect(model.chatSessionRoutingContract == nil)
    }

    @Test(arguments: [false, true])
    @MainActor func `replaced gateway cannot apply or clear new read`(returnToOriginal: Bool) async throws {
        let fixture = try RoutingRestoreFixture()
        defer { fixture.close() }
        let model = fixture.model
        let oldGate = RoutingRestoreGate()
        let currentGate = RoutingRestoreGate()
        defer {
            oldGate.release()
            currentGate.release()
        }
        _ = try await fixture.seed("old-canary")
        model.testChatSessionRoutingRestoreHandler = { await oldGate.didLoad() }
        let old = Task { await model.restoreChatSessionRoutingIdentityIfNeeded() }
        await oldGate.waitUntilRead()
        let otherGateway = fixture.gatewayID + "-other"
        model.connectedGatewayID = otherGateway
        if returnToOriginal { model.connectedGatewayID = fixture.gatewayID }
        let currentID = returnToOriginal ? fixture.gatewayID : otherGateway
        let identity = try await fixture.seed("current-canary", gatewayID: currentID)
        model.testChatSessionRoutingRestoreHandler = { await currentGate.didLoad() }
        model.testChatSessionRoutingRestoreRequestHandler = { currentGate.requests += 1 }
        let current = Task { await model.restoreChatSessionRoutingIdentityIfNeeded() }
        await currentGate.waitUntilRead()
        oldGate.release()
        await old.value
        #expect(model.chatSessionRoutingContract == nil)
        let joined = Task { await model.restoreChatSessionRoutingIdentityIfNeeded() }
        await currentGate.waitForRequests(2)
        currentGate.release()
        await current.value
        await joined.value
        #expect(currentGate.reads == 1)
        #expect(model.chatSessionRoutingContract == identity.contract)
    }

    @Test @MainActor func `changed credentials cannot reuse old read`() async throws {
        let fixture = try RoutingRestoreFixture()
        defer { fixture.close() }
        let model = fixture.model
        let gate = RoutingRestoreGate()
        defer { gate.release() }
        let identity = try await fixture.seed("credential-canary")
        let options = GatewayConnectOptions(
            role: "node",
            scopes: [],
            caps: [],
            commands: [],
            permissions: [:],
            clientId: "ios",
            clientMode: "node",
            clientDisplayName: "Test")
        let url = try #require(URL(string: "ws://127.0.0.1:29474"))
        let original = GatewayConnectConfig(
            url: url, stableID: fixture.gatewayID, token: "synthetic-original", nodeOptions: options)
        model.activeGatewayConnectConfig = original
        model.testChatSessionRoutingRestoreHandler = { await gate.didLoad() }
        let old = Task { await model.restoreChatSessionRoutingIdentityIfNeeded() }
        await gate.waitUntilRead()
        model.activeGatewayConnectConfig = GatewayConnectConfig(
            url: url, stableID: fixture.gatewayID, token: "synthetic-replacement", nodeOptions: options)
        model.activeGatewayConnectConfig = original
        gate.release()
        await old.value
        #expect(model.chatSessionRoutingContract == nil)
        await model.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(gate.reads == 2)
        #expect(model.chatSessionRoutingContract == identity.contract)
    }

    @Test(arguments: [false, true])
    @MainActor func `retiring storage invalidates pending snapshot`(cancelRemoval: Bool) async throws {
        let fixture = try RoutingRestoreFixture()
        defer { fixture.close() }
        let model = fixture.model
        let gate = RoutingRestoreGate()
        defer { gate.release() }
        _ = try await fixture.seed("before-retirement")
        model.testChatSessionRoutingRestoreHandler = { await gate.didLoad() }
        let old = Task { await model.restoreChatSessionRoutingIdentityIfNeeded() }
        await gate.waitUntilRead()
        try #require(await model.stageChatOfflineDataRemoval(gatewayID: fixture.gatewayID))
        gate.release()
        await old.value
        #expect(model.chatSessionRoutingContract == nil)
        if cancelRemoval {
            model.cancelChatOfflineDataRemoval(gatewayID: fixture.gatewayID)
        } else {
            try #require(model.commitChatOfflineDataRemoval(gatewayID: fixture.gatewayID))
        }
        let identity = try await fixture.seed("after-retirement")
        await model.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(gate.reads == 2)
        #expect(model.chatSessionRoutingContract == identity.contract)
    }

    @Test(arguments: [(true, true), (false, true), (false, false)])
    @MainActor func `changing agents keeps the new chat composer`(withFiles: Bool, configured: Bool) async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            app.focusChatSession(nil)
            fixture.close()
        }
        if configured {
            app.activeGatewayConnectConfig = try GatewayConnectConfig(
                url: #require(URL(string: "ws://draft.invalid")),
                stableID: fixture.gatewayID,
                token: "synthetic-account",
                nodeOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions)
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        owner.sync(appModel: app)
        let draft = try #require(owner.viewModel)
        try #require(draft.startNewChatDraft(agentID: "main"))
        await draft.composerDraftSync.load?.value
        let originalKey = draft.sessionKey
        let files = withFiles ? ["Brief.txt", "Notes.txt"] : []
        for name in files {
            draft.attachments.append(.init(
                url: nil, data: Data(name.utf8), fileName: name, mimeType: "text/plain", preview: nil))
        }
        await draft.persistComposerDraft()
        if withFiles {
            let removed = OpenClawPendingAttachment(
                url: nil, data: Data([1]), fileName: "Removed.txt", mimeType: "text/plain", preview: nil)
            draft.attachments.append(removed)
            draft.removeAttachment(removed.id)
        }
        let excerpt = withFiles ? nil : OpenClawChatReplyTarget(
            messageID: UUID(), excerpt: "composer", senderLabel: "Writer")
        draft.replyTarget = excerpt
        if withFiles {
            draft.sessionPresence.routeID = UUID()
            draft.sessionPresence.hasMultiplePeople = true
            draft.input = "@Sam"
            draft.pickMention(.init(profileId: "sam", displayName: "Sam"))
            draft.input += "Compare these files"
        }
        let caption = withFiles ? "@Sam Compare these files" : ""
        func checkComposer(_ chat: OpenClawChatViewModel) {
            #expect(chat.input == caption)
            #expect(chat.composerMentionPicks.map(\.profileID) == (withFiles ? ["sam"] : []))
            #expect(chat.attachments.map(\.data) == files.map { Data($0.utf8) })
            #expect(chat.replyTarget == excerpt)
        }
        draft.chooseProject(.init(id: "atlas", name: "Atlas", worktree: false, branch: "main"))
        draft.chooseProject(.init(id: "docs", name: "Docs", worktree: true, branch: "develop"))
        #expect(draft.selectedProject?.id == "docs")
        #expect(draft.sessionKey == originalKey)
        checkComposer(draft)
        draft.newChatDraft?.projectBinding = .attempted
        draft.chooseProject(draft.selectedProject)
        #expect(draft.sessionKey == originalKey)
        draft.chooseProject(nil)
        #expect(draft.sessionKey != originalKey)
        checkComposer(draft)
        try #require(draft.startNewChatDraft(agentID: "reviewer"))
        checkComposer(draft)
        owner.sync(appModel: app)
        let chat = try #require(owner.viewModel)
        #expect(owner.presentationAgentID == "reviewer")
        #expect(chat.activeAgentId == "reviewer")
        #expect(chat.isNewChatDraft)
        checkComposer(chat)
        await chat.persistComposerDraft()
        let store = try #require(app.makeChatOfflineStore())
        let saved = try #require(await store.loadComposerDraft(key: chat.sessionKey))
        #expect(saved.text == caption)
        #expect(saved.attachments.map(\.attachment.fileName) == files)
        #expect(await store.loadComposerDraft(key: originalKey) == .empty)
    }

    @Test @MainActor func `a rejected video follows the New Chat caption across an agent change`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            app.focusChatSession(nil)
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        owner.sync(appModel: app)
        let draft = try #require(owner.viewModel)
        try #require(draft.startNewChatDraft(agentID: "main"))
        await draft.composerDraftSync.load?.value
        let original = draft.visibleComposerKey
        draft.input = "Keep this caption"
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID()).mp4")
        try Data([1]).write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        let budget = OpenClawPendingAttachment(
            url: nil, data: Data(count: GatewayAttachmentLimits.legacyClientFallback.maxBytes),
            fileName: "existing.pdf", mimeType: "application/pdf", preview: nil)
        draft.attachments = [budget]
        let tile = try #require(draft.beginAttachmentPreparation(fileName: "clip.mp4", mimeType: "video/mp4"))
        await draft.addVideoAttachment(url: url, fileName: "clip.mp4", mimeType: "video/mp4", preparation: tile)
        draft.removeAttachment(budget.id)
        try #require(draft.composerPreparingAttachments.first?.isRejectedVideo == true)
        try #require(draft.startNewChatDraft(agentID: "reviewer"))
        #expect(draft.rejectedVideoTilesByDraft[original] == nil)
        #expect(draft.composerPreparingAttachments.map(\.id) == [tile])
        #expect(!draft.composerPreparationAllowsSend)
        owner.sync(appModel: app)
        let replacement = try #require(owner.viewModel)
        #expect(replacement !== draft)
        #expect(replacement.input == "Keep this caption")
        #expect(replacement.composerPreparingAttachments.map(\.id) == [tile])
        #expect(!replacement.composerPreparationAllowsSend)
        replacement.removeAttachment(tile)
        #expect(replacement.input == "Keep this caption")
        #expect(replacement.composerPreparationAllowsSend)
    }

    @Test @MainActor func `pending caption follows its draft across model replacements`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        let owner = app.chatPresentation
        defer {
            owner.viewModel?.detachTransport()
            app.focusChatSession(nil)
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        owner.sync(appModel: app)
        let store = try #require(app.makeChatOfflineStore())
        let draft = try #require(owner.viewModel)
        try #require(draft.startNewChatDraft(agentID: "main"))
        await draft.composerDraftSync.load?.value
        let source = draft.sessionKey
        draft.input = "original caption"
        draft.attachments.append(.init(
            url: nil, data: Data([1]), fileName: "brief.txt", mimeType: "text/plain", preview: nil))
        await draft.persistComposerDraft()
        try await store.databases.stateQueue.write { db in
            try db.execute(sql: """
            CREATE TEMP TRIGGER reject_move BEFORE INSERT ON composer_drafts
            BEGIN SELECT RAISE(ABORT, 'draft write failed'); END
            """)
        }
        try #require(draft.startNewChatDraft(agentID: "reviewer"))
        owner.sync(appModel: app)
        let reviewer = try #require(owner.viewModel)
        let destination = reviewer.sessionKey
        try reviewer.removeAttachment(#require(reviewer.attachments.first?.id))
        reviewer.input = "updated caption"
        let excerpt = OpenClawChatReplyTarget(messageID: UUID(), excerpt: "composer", senderLabel: "Writer")
        reviewer.replyTarget = excerpt
        await reviewer.persistComposerDraft()
        app.focusChatSession("agent:main:other")
        owner.sync(appModel: app)
        await reviewer.composerDraftWrites?.value
        #expect(owner.viewModel?.sessionKey == "agent:main:other")
        #expect(owner.viewModel?.input == "")
        try await store.databases.stateQueue.write { db in
            try db.execute(sql: "DROP TRIGGER temp.reject_move")
        }
        app.focusChatSession(destination)
        owner.sync(appModel: app)
        let restored = try #require(owner.viewModel)
        await restored.composerDraftSync.load?.value
        #expect(restored.input == "updated caption")
        #expect(restored.isNewChatDraft)
        #expect(restored.replyTarget == excerpt)
        #expect(restored.attachments.isEmpty)
        await restored.persistComposerDraft()
        #expect(await store.loadComposerDraft(key: destination)?.text == "updated caption")
        #expect(await store.loadComposerDraft(key: source) == .empty)
    }

    @Test @MainActor func `selecting the open conversation cancels a pending switch`() async throws {
        let fixture = try RoutingRestoreFixture()
        let app = fixture.model
        defer {
            app.chatPresentation.viewModel?.detachTransport()
            app.focusChatSession(nil)
            fixture.close()
        }
        _ = try await fixture.seed("main")
        await app.restoreChatSessionRoutingIdentityIfNeeded()
        let current = "agent:main:trail"
        app.openChat(sessionKey: current)
        app.chatPresentation.sync(appModel: app)
        let chat = try #require(app.chatPresentation.viewModel)
        await chat.bootstrapTask?.value
        let presentation = app.chatPresentation.presentationID

        app.openChat(sessionKey: "agent:main:lake")
        let read = try #require(chat.pendingCachedSelection?.task)
        #expect(chat.sessionKey == current)
        app.openChat(sessionKey: current)
        await read.value

        #expect(app.chatSessionKey == current)
        #expect(chat.sessionKey == current)
        #expect(app.chatPresentation.presentationID == presentation)
    }

    @Test @MainActor func `missing snapshot can be retried`() async throws {
        let fixture = try RoutingRestoreFixture()
        defer { fixture.close() }
        var reads = 0
        fixture.model.testChatSessionRoutingRestoreHandler = { reads += 1 }
        await fixture.model.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(fixture.model.chatSessionRoutingContract == nil)
        let identity = try await fixture.seed("later-canary")
        await fixture.model.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(reads == 2)
        #expect(fixture.model.chatSessionRoutingContract == identity.contract)
        fixture.model.applyMainSessionKey("live-main")
        let liveContract = try #require(fixture.model.chatSessionRoutingContract)
        await fixture.model.restoreChatSessionRoutingIdentityIfNeeded()
        #expect(reads == 2)
        #expect(fixture.model.chatSessionRoutingContract == liveContract)
    }
}

@MainActor
private final class RoutingRestoreFixture {
    let gatewayID = "routing-restore-" + UUID().uuidString
    let model: NodeAppModel
    let databases: OpenClawClientDatabases
    private var seededGatewayIDs: Set<String> = []

    init() throws {
        self.databases = try OpenClawClientDatabases(
            directoryURL: #require(NodeAppModel.chatDatabaseDirectoryURL()))
        self.model = NodeAppModel()
        self.model.connectedGatewayID = self.gatewayID
    }

    func seed(_ key: String, gatewayID: String? = nil) async throws -> OpenClawChatSessionRoutingIdentity {
        let gatewayID = gatewayID ?? self.gatewayID
        self.seededGatewayIDs.insert(gatewayID)
        let identity = try routingIdentity(key)
        await self.databases.store(gatewayID: gatewayID).storeSessionRoutingIdentity(identity)
        return identity
    }

    func close() {
        self.model.testChatSessionRoutingRestoreHandler = nil
        self.model.testChatSessionRoutingRestoreRequestHandler = nil
        for gatewayID in self.seededGatewayIDs {
            try? self.databases.removeGatewayData(gatewayID: gatewayID)
        }
        self.model.voiceWake.stop()
    }
}
