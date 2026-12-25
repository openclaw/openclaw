import Foundation
import Testing
@testable import OpenClawChatUI

/// Waits for the draft load and every draft write started so far.
@MainActor
func settleComposerDraft(_ vm: OpenClawChatViewModel) async {
    await vm.composerDraftSync.load?.value
    await vm.composerDraftWrites?.value
}

@MainActor
private func composerDraftModel(
    _ outbox: OpenClawChatSQLiteTranscriptCache,
    healthy: Bool = false,
    activeAgentID: String? = "main",
    sessionRoutingContract: String? = "per-sender|main|main") -> OpenClawChatViewModel
{
    let vm = OpenClawChatViewModel(
        sessionKey: "main",
        transport: OutboxTestTransport(healthy: healthy),
        activeAgentId: activeAgentID,
        sessionRoutingContract: sessionRoutingContract,
        outbox: outbox,
        modelPickerStore: ChatModelPickerStore(
            defaults: UserDefaults(suiteName: "ChatViewModelOutboxTests.\(UUID().uuidString)") ?? .standard))
    vm.outboxRetryDelaysMs = [1, 1]
    return vm
}

@MainActor
private func saveDraftThroughComposer(_ text: String, in store: OpenClawChatSQLiteTranscriptCache) async {
    let writer = composerDraftModel(store)
    await settleComposerDraft(writer)
    writer.input = text
    writer.detachTransport()
    await settleComposerDraft(writer)
}

/// SQLite rejects inserts into `table` on the store's own connection until the trigger is dropped.
private func setDraftWritesFail(_ fail: Bool, table: String, in databases: OpenClawClientDatabases) async throws {
    try await databases.stateQueue.write { db in
        try db.execute(sql: fail
            ? """
            CREATE TEMP TRIGGER fail_\(table) BEFORE INSERT ON main.\(table)
            BEGIN SELECT RAISE(ABORT, 'draft write failed'); END
            """
            : "DROP TRIGGER temp.fail_\(table)")
    }
}

private actor ReconnectingDraftTransport: OpenClawChatTransport {
    let healthGate = OutboxTestGate()
    private(set) var sent: [String] = []

    func requestHealth(timeoutMs _: Int) async throws -> Bool {
        await self.healthGate.wait()
        return true
    }

    func sendMessage(
        sessionKey _: String,
        message: String,
        thinking _: String,
        idempotencyKey: String,
        attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        self.sent.append(message)
        return OpenClawChatSendResponse(runId: idempotencyKey, status: "ok")
    }

    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        OpenClawChatHistoryPayload(sessionKey: sessionKey, sessionId: "session", messages: [], thinkingLevel: "off")
    }

    nonisolated func events() -> AsyncStream<OpenClawChatTransportEvent> {
        AsyncStream { $0.finish() }
    }
}

extension ChatViewModelOutboxTests {
    @Test @MainActor func `draft and attachment survive a rebuilt view model over the same database`() async throws {
        let (store, databases, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let bytes = Data("png bytes".utf8)
        let first = composerDraftModel(store)
        await settleComposerDraft(first)
        first.input = "half-written thought"
        first.attachments.append(OpenClawPendingAttachment(
            url: nil, data: bytes, fileName: "photo.png", mimeType: "image/png", preview: nil))
        first.detachTransport()
        await settleComposerDraft(first)
        try databases.close()

        let reopened = try OpenClawClientDatabases(directoryURL: databaseDirectory)
        defer { try? reopened.close() }
        let second = composerDraftModel(reopened.store(gatewayID: store.gatewayID))
        defer { second.detachTransport() }
        await settleComposerDraft(second)
        #expect(second.input == "half-written thought")
        #expect(second.attachments.map(\.fileName) == ["photo.png"])
        #expect(second.attachments.map(\.data) == [bytes])
    }

    @Test(arguments: [false, true])
    @MainActor
    func `a send clears its saved draft without waiting for the save pause`(healthy: Bool) async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let vm = composerDraftModel(store, healthy: healthy)
        defer { vm.detachTransport() }
        vm.load()
        await vm.bootstrapTask?.value
        try await waitForOutboxState { vm.hasRestoredOutboxMessages }
        await settleComposerDraft(vm)
        vm.input = "saved, then sent"
        vm.flushComposerDraftText()
        await settleComposerDraft(vm)
        #expect(await store.loadComposerDraft(key: "agent:main:main")?.text == "saved, then sent")

        vm.send()
        try await waitForOutboxState { !vm.isSubmittingDraft }
        await settleComposerDraft(vm)

        #expect(vm.input.isEmpty)
        #expect(await store.loadComposerDraft(key: "agent:main:main") == .empty)
    }

    @Test(arguments: ["", "working"])
    @MainActor
    func `queuing a recalled message returns to the working draft`(draft: String) async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let vm = composerDraftModel(store)
        defer { vm.detachTransport() }
        await settleComposerDraft(vm)
        await vm.restoreOutboxMessages(session: vm.currentSessionSnapshot())?.value
        let key = try #require(vm.composerDraftKey)
        vm.recordSuccessfulInput("previous", sessionKey: key)
        vm.input = draft
        try #require(vm.recallPreviousInput(caretOnFirstLine: true))

        var dismissals = 0
        let send = try #require(vm.send(queueMode: nil) { dismissals += 1 })
        #expect(dismissals == 0)
        await send.value
        #expect(dismissals == (draft.isEmpty ? 1 : 0))
        await settleComposerDraft(vm)

        #expect(await store.loadCommands().map(\.text) == ["previous"])
        #expect(vm.input == draft)
        #expect(!vm.recallNextInput())
        #expect(await store.loadComposerDraft(key: key)?.text == draft)
    }

    @Test @MainActor func `a live send preserves a newer identical draft typed during reconnect`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let key = "agent:main:main"
        let transport = ReconnectingDraftTransport()
        let vm = OpenClawChatViewModel(
            sessionKey: key,
            transport: transport,
            activeAgentId: "main",
            sessionRoutingContract: "per-sender|main|main",
            outbox: store)
        await settleComposerDraft(vm)
        await vm.restoreOutboxMessages(session: vm.currentSessionSnapshot())?.value
        vm.input = "a"
        let send = try #require(vm.send())

        await transport.healthGate.waitUntilStarted()
        vm.input = "ax"
        vm.input = "a"
        await vm.persistComposerDraft()
        let edited = await store.loadComposerDraft(key: key)
        await transport.healthGate.release()
        await send.value
        await settleComposerDraft(vm)

        #expect(edited?.text == "a")
        #expect(edited?.revision == 3)
        #expect(await transport.sent == ["a"])
        #expect(vm.input == "a")
        vm.detachTransport()
        await settleComposerDraft(vm)
        try databases.close()

        let reopened = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? reopened.close() }
        let reopenedStore = reopened.store(gatewayID: store.gatewayID)
        #expect(await reopenedStore.loadComposerDraft(key: key) == edited)
        let restored = composerDraftModel(reopenedStore)
        defer { restored.detachTransport() }
        await settleComposerDraft(restored)
        #expect(restored.input == "a")
    }

    @Test @MainActor func `a send captured before its draft loads clears the composer`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        await saveDraftThroughComposer("stored draft", in: store)

        let vm = composerDraftModel(store)
        defer { vm.detachTransport() }
        try #require(vm.composerDraftSync.loading != nil)
        vm.input = "quick prompt"
        vm.send()
        try await waitForOutboxState { !vm.isSubmittingDraft }
        await settleComposerDraft(vm)

        #expect(await store.loadCommands().map(\.text) == ["quick prompt"])
        #expect(vm.input == "stored draft")
        #expect(await store.loadComposerDraft(key: "agent:main:main")?.text == "stored draft")
    }

    @Test @MainActor func `text typed before the draft loads survives a switch away and back`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        await saveDraftThroughComposer("stored draft", in: store)

        let vm = composerDraftModel(store)
        defer { vm.detachTransport() }
        try #require(vm.composerDraftSync.loading != nil)
        vm.input = "typed before load"
        vm.switchSession(to: "agent:main:other")
        #expect(vm.input.isEmpty)
        await settleComposerDraft(vm)
        vm.switchSession(to: "main")
        await settleComposerDraft(vm)

        #expect(vm.input == "stored draft\n\ntyped before load")
    }

    @Test @MainActor func `a draft bound through the agent catalog keeps saving after the catalog resets`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let vm = composerDraftModel(store, activeAgentID: nil, sessionRoutingContract: nil)
        defer { vm.detachTransport() }
        vm.agentCatalog = OpenClawChatAgentsListResponse(
            defaultId: "main", agents: [], sessionRoutingContract: "per-sender|main|main")
        vm.syncComposerDraftKey()
        await settleComposerDraft(vm)
        vm.input = "before the reset"
        vm.flushComposerDraftText()
        await settleComposerDraft(vm)

        // Reconnect clears the catalog, so the live key falls back to the bare alias.
        vm.invalidateAgentCatalog(clear: true)
        vm.input = "after the reset"
        vm.flushComposerDraftText()
        await settleComposerDraft(vm)

        #expect(await store.loadComposerDraft(key: "agent:main:main")?.text == "after the reset")
    }

    @Test @MainActor func `a replacement model reads the draft its predecessor was still writing`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let first = composerDraftModel(store)
        await settleComposerDraft(first)
        first.attachments.append(OpenClawPendingAttachment(
            url: nil, data: Data([7]), fileName: "photo.png", mimeType: "image/png", preview: nil))
        first.input = "typed just before the rebuild"
        first.detachTransport()

        let second = composerDraftModel(store)
        defer { second.detachTransport() }
        await settleComposerDraft(second)
        #expect(second.input == "typed just before the rebuild")
        #expect(second.attachments.map(\.fileName) == ["photo.png"])
    }

    @Test @MainActor func `load gate appends input typed before the stored draft loads`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        await saveDraftThroughComposer("stored draft", in: store)

        let vm = composerDraftModel(store)
        defer { vm.detachTransport() }
        try #require(vm.composerDraftSync.loading != nil)
        vm.input = "typed before load"
        await settleComposerDraft(vm)
        #expect(vm.input == "stored draft\n\ntyped before load")
        vm.detachTransport()
        await settleComposerDraft(vm)

        let rebuilt = composerDraftModel(store)
        defer { rebuilt.detachTransport() }
        await settleComposerDraft(rebuilt)
        #expect(rebuilt.input == "stored draft\n\ntyped before load")
    }

    @Test(arguments: [false, true], [("é", "e\u{301}"), ("e\u{301}", "é")])
    @MainActor
    func `a draft keeps the latest Unicode spelling across a database reopen`(
        editBeforeLoad: Bool,
        spellings: (String, String)) async throws
    {
        let (store, databases, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let (original, replacement) = spellings
        await saveDraftThroughComposer(original, in: store)

        let routing = "per-sender|main|main"
        let vm = composerDraftModel(store, sessionRoutingContract: editBeforeLoad ? nil : routing)
        await settleComposerDraft(vm)
        vm.input = replacement
        if editBeforeLoad {
            vm.syncSessionRoutingContract(routing)
            await settleComposerDraft(vm)
        }
        await vm.persistComposerDraft()
        let saved = try #require(await store.loadComposerDraft(key: "agent:main:main"))
        #expect(Data(saved.text.utf8) == Data(replacement.utf8))
        vm.detachTransport()
        await settleComposerDraft(vm)
        try databases.close()

        let reopened = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? reopened.close() }
        let rebuilt = composerDraftModel(reopened.store(gatewayID: store.gatewayID))
        defer { rebuilt.detachTransport() }
        await settleComposerDraft(rebuilt)
        #expect(Data(rebuilt.input.utf8) == Data(replacement.utf8))
    }

    @Test(arguments: [
        ("é", "e\u{301}", true),
        ("e\u{301}", "é", true),
        ("é", "é", false),
        ("é", "x", true),
    ])
    @MainActor
    func editingRecalledSpellingSurvivesSessionSwitch(spellings: (String, String, Bool)) async throws {
        let (recalled, typed, leavesRecall) = spellings
        let (store, databases, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let key = "agent:main:main"
        let vm = composerDraftModel(store)
        await settleComposerDraft(vm)
        vm.recordSuccessfulInput(recalled, sessionKey: vm.visibleComposerKey)
        vm.input = "working draft"
        await vm.persistComposerDraft()
        try #require(vm.recallPreviousInput(caretOnFirstLine: true))
        #expect(Data(vm.input.utf8) == Data(recalled.utf8))

        vm.input = typed
        await vm.persistComposerDraft()
        let expected = Data((leavesRecall ? typed : "working draft").utf8)
        let saved = try #require(await store.loadComposerDraft(key: key))
        #expect(Data(saved.text.utf8) == expected)
        vm.switchSession(to: "agent:main:other")
        await settleComposerDraft(vm)
        vm.switchSession(to: key)
        await settleComposerDraft(vm)
        #expect(Data(vm.input.utf8) == expected)
        vm.detachTransport()
        await settleComposerDraft(vm)
        try databases.close()

        let reopened = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? reopened.close() }
        let restored = composerDraftModel(reopened.store(gatewayID: store.gatewayID))
        defer { restored.detachTransport() }
        await settleComposerDraft(restored)
        #expect(Data(restored.input.utf8) == expected)
    }

    @Test @MainActor func `cold launch waits for the agent and routing before touching the draft`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        await saveDraftThroughComposer("stored draft", in: store)

        let vm = composerDraftModel(store, activeAgentID: nil, sessionRoutingContract: nil)
        defer { vm.detachTransport() }
        vm.input = "typed offline"
        vm.syncActiveAgentId("main")
        vm.flushComposerDraftText()
        await settleComposerDraft(vm)
        // `main` is an alias until the routing contract is known.
        #expect(vm.input == "typed offline")
        #expect(await store.loadComposerDraft(key: "agent:main:main")?.text == "stored draft")
        #expect(await store.loadComposerDraft(key: "main") == .empty)

        vm.syncSessionRoutingContract("per-sender|main|main")
        await settleComposerDraft(vm)
        #expect(vm.input == "stored draft\n\ntyped offline")
        #expect(await store.loadComposerDraft(key: "agent:main:main")?.text == "stored draft\n\ntyped offline")
    }

    @Test(arguments: [false, true], [false, true])
    @MainActor
    func acceptedSendRetiresOnlyTheSubmittedRecallStash(edited: Bool, exitWithDown: Bool) async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = ReconnectingDraftTransport()
        let vm = OpenClawChatViewModel(
            sessionKey: "agent:main:main",
            transport: transport,
            activeAgentId: "main",
            sessionRoutingContract: "per-sender|main|main",
            outbox: store)
        await settleComposerDraft(vm)
        await vm.restoreOutboxMessages(session: vm.currentSessionSnapshot())?.value
        vm.recordSuccessfulInput("older", sessionKey: vm.visibleComposerKey)
        vm.input = "a"

        let send = try #require(vm.send())
        await transport.healthGate.waitUntilStarted()
        if edited {
            vm.input = "ax"
            vm.input = "a"
        }
        #expect(vm.recallPreviousInput(caretOnFirstLine: true))
        #expect(vm.input == "older")
        await transport.healthGate.release()
        await send.value
        #expect(await transport.sent == ["a"])

        if exitWithDown {
            try #require(vm.recallNextInput())
            #expect(vm.input == "a")
            try #require(vm.recallNextInput())
        } else {
            try #require(vm.cancelInputRecall())
        }
        let expected = edited ? "a" : ""
        #expect(vm.input == expected)
        await vm.persistComposerDraft()
        vm.detachTransport()
        await settleComposerDraft(vm)
        try databases.close()

        let reopened = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? reopened.close() }
        let restored = composerDraftModel(reopened.store(gatewayID: store.gatewayID))
        defer { restored.detachTransport() }
        await settleComposerDraft(restored)
        #expect(restored.input == expected)
    }

    @Test @MainActor func `attachments stay with their session draft across switches`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let vm = composerDraftModel(store)
        defer { vm.detachTransport() }
        await settleComposerDraft(vm)
        vm.input = "caption for main"
        vm.attachments.append(OpenClawPendingAttachment(
            url: nil, data: Data([1, 2]), fileName: "main.png", mimeType: "image/png", preview: nil))
        await settleComposerDraft(vm)

        vm.switchSession(to: "agent:main:other")
        #expect(vm.sessionKey == "agent:main:other")
        #expect(vm.input.isEmpty && vm.attachments.isEmpty)
        await settleComposerDraft(vm)
        vm.switchSession(to: "main")
        await settleComposerDraft(vm)
        #expect(vm.input == "caption for main")
        #expect(vm.attachments.map(\.fileName) == ["main.png"])
    }

    enum DraftRecovery: CaseIterable {
        case changeAgentAgain, addFile, removeLastFile
    }

    @Test(arguments: DraftRecovery.allCases)
    @MainActor func `a failed agent switch retries the whole draft without leaving a copy`(
        recovery: DraftRecovery) async throws
    {
        let (store, databases, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let vm = composerDraftModel(store)
        defer { vm.detachTransport() }
        try #require(vm.startNewChatDraft(agentID: "main"))
        await settleComposerDraft(vm)
        let source = vm.sessionKey
        vm.input = "first caption"
        vm.attachments.append(.init(
            url: nil, data: Data([1]), fileName: "brief.txt", mimeType: "text/plain", preview: nil))
        await vm.persistComposerDraft()
        let original = try #require(await store.loadComposerDraft(key: source))
        try await setDraftWritesFail(true, table: "composer_drafts", in: databases)
        try #require(vm.startNewChatDraft(agentID: "reviewer"))
        await vm.persistComposerDraft()
        #expect(await store.loadComposerDraft(key: source) == original)
        #expect(await store.loadComposerDraft(key: vm.sessionKey) == .empty)

        let intermediate = vm.sessionKey
        vm.switchSession(to: "agent:reviewer:other")
        try #require(vm.sessionKey == intermediate)
        #expect(vm.attachments.map(\.fileName) == ["brief.txt"])
        if recovery == .removeLastFile {
            vm.removeAttachment(try #require(vm.attachments.first?.id))
            try #require(vm.startNewChatDraft())
            await settleComposerDraft(vm)
            #expect(vm.input.isEmpty)
        }
        try await setDraftWritesFail(false, table: "composer_drafts", in: databases)
        switch recovery {
        case .removeLastFile:
            vm.switchSession(to: intermediate)
            #expect(vm.isNewChatDraft)
            await settleComposerDraft(vm)
            #expect(vm.input == "first caption")
            #expect(vm.attachments.isEmpty)
        case .changeAgentAgain:
            try #require(vm.startNewChatDraft(agentID: "editor"))
        case .addFile:
            vm.attachments.append(.init(
                url: nil, data: Data([2]), fileName: "notes.txt", mimeType: "text/plain", preview: nil))
        }
        vm.input = "updated caption"
        let destination = vm.sessionKey
        let expected = vm.attachments.map(\.data)
        vm.flushComposerDraftText()
        vm.syncSession(to: "agent:main:elsewhere")
        await settleComposerDraft(vm)
        #expect(vm.sessionKey == "agent:main:elsewhere")
        let moved = try #require(await store.loadComposerDraft(key: destination))
        #expect(moved.text == "updated caption")
        #expect(moved.attachments.map(\.attachment.data) == expected)
        #expect(await store.loadComposerDraft(key: source) == .empty)
        if recovery == .changeAgentAgain { #expect(await store.loadComposerDraft(key: intermediate) == .empty) }
    }

    @Test @MainActor func `a failed text save is retried by the next flush`() async throws {
        let (store, databases, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let vm = composerDraftModel(store)
        defer { vm.detachTransport() }
        await settleComposerDraft(vm)
        try await setDraftWritesFail(true, table: "composer_drafts", in: databases)
        vm.input = "typed while storage failed"
        vm.flushComposerDraftText()
        await settleComposerDraft(vm)
        #expect(await store.loadComposerDraft(key: "agent:main:main") == .empty)

        try await setDraftWritesFail(false, table: "composer_drafts", in: databases)
        vm.flushComposerDraftText()
        await settleComposerDraft(vm)
        #expect(await store.loadComposerDraft(key: "agent:main:main")?.text == "typed while storage failed")
    }

    @Test @MainActor func `a failed text save survives a switch away and back`() async throws {
        let (store, databases, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let vm = composerDraftModel(store)
        defer { vm.detachTransport() }
        await settleComposerDraft(vm)
        vm.input = "first version"
        vm.flushComposerDraftText()
        await settleComposerDraft(vm)
        try await setDraftWritesFail(true, table: "composer_drafts", in: databases)
        vm.input = "second version"

        vm.switchSession(to: "agent:main:other")
        await settleComposerDraft(vm)
        #expect(vm.input.isEmpty)
        try await setDraftWritesFail(false, table: "composer_drafts", in: databases)
        vm.switchSession(to: "main")
        await settleComposerDraft(vm)

        // Newer than the stored row, so it replaces it instead of being appended.
        #expect(vm.input == "second version")
        #expect(await store.loadComposerDraft(key: "agent:main:main")?.text == "second version")
    }

    @Test @MainActor func `a failed attachment save keeps the attachment and blocks a switch`() async throws {
        let (store, databases, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let vm = composerDraftModel(store)
        defer { vm.detachTransport() }
        await settleComposerDraft(vm)
        try await setDraftWritesFail(true, table: "composer_draft_attachments", in: databases)
        vm.attachments.append(OpenClawPendingAttachment(
            url: nil, data: Data([3]), fileName: "photo.png", mimeType: "image/png", preview: nil))
        await settleComposerDraft(vm)
        #expect(vm.errorText == "Couldn’t save photo.png with this draft. Send or remove it before switching chats.")

        vm.switchSession(to: "agent:main:other")
        #expect(vm.sessionKey == "main")
        #expect(vm.attachments.map(\.fileName) == ["photo.png"])

        try await setDraftWritesFail(false, table: "composer_draft_attachments", in: databases)
        vm.flushComposerDraftText()
        await settleComposerDraft(vm)
        vm.switchSession(to: "agent:main:other")
        #expect(vm.sessionKey == "agent:main:other")
        #expect(await store.loadComposerDraft(key: "agent:main:main")?.attachments.count == 1)
    }
}
