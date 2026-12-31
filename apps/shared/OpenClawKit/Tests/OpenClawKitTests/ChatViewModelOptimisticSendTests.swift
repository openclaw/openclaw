import Foundation
import OpenClawKit
import Testing
@testable import OpenClawChatUI

@Suite(.timeLimit(.minutes(1)))
@MainActor
struct ChatViewModelOptimisticSendTests {
    private static func photo(id: UUID = UUID()) -> OpenClawPendingAttachment {
        OpenClawPendingAttachment(
            url: nil,
            data: Data([1, 2, 3]),
            fileName: "photo.jpg",
            mimeType: "image/jpeg",
            type: "image",
            preview: nil,
            id: id)
    }

    private static func userRows(_ vm: OpenClawChatViewModel) -> [OpenClawChatMessage] {
        vm.messages.filter { $0.role == "user" }
    }

    private static func waitForSentKeys(_ transport: OutboxTestTransport) async throws -> [String] {
        for _ in 0..<500 {
            let keys = await transport.state.sentIdempotencyKeys
            if !keys.isEmpty { return keys }
            try await Task.sleep(for: .milliseconds(10))
        }
        return []
    }

    private static func loadedViewModel(
        _ transport: OutboxTestTransport,
        outbox: any OpenClawChatCommandOutbox) async -> OpenClawChatViewModel
    {
        let vm = await makeOutboxViewModel(transport: transport, outbox: outbox)
        vm.load()
        await vm.bootstrapTask?.value
        await waitForObservedState { vm.hasRestoredOutboxMessages }
        return vm
    }

    @Test(arguments: ["accepted", "error", "timeout"])
    func `a direct send from history leaves the working draft intact`(status: String) async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = TestChatTransport(historyResponses: [], sendMessageStatus: status)
        let vm = OpenClawChatViewModel(
            sessionKey: "agent:main:main",
            transport: transport,
            activeAgentId: "main",
            sessionRoutingContract: "per-sender|main|main",
            outbox: store)
        defer { vm.detachTransport() }
        await settleComposerDraft(vm)
        await vm.restoreOutboxMessages(session: vm.currentSessionSnapshot())?.value
        let key = try #require(vm.composerDraftKey)
        vm.healthOK = true
        vm.recordSuccessfulInput("older", sessionKey: key)
        vm.input = "unfinished"
        try #require(vm.recallPreviousInput(caretOnFirstLine: true))
        await vm.persistComposerDraft()

        let send = try #require(vm.send(queueMode: nil) {
            Issue.record("Sending a recalled message must not dismiss the restored draft")
        })
        await send.value
        await settleComposerDraft(vm)

        #expect(await transport.sentMessages() == ["older"])
        #expect(await store.loadCommands().isEmpty)
        #expect(await store.loadComposerDraft(key: key)?.text == "unfinished")
        #expect(vm.input == "unfinished")
        try #require(vm.recallPreviousInput(caretOnFirstLine: true))
        #expect(vm.input == "older")
        try #require(vm.recallNextInput())
        #expect(vm.input == "unfinished")
    }

    @Test func `the message leaves the composer at the tap and keeps its row once queued`() async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = OutboxTestTransport(healthy: true)
        let vm = await Self.loadedViewModel(transport, outbox: store)
        vm.input = "look at this"
        vm.attachments = [Self.photo()]

        let send = try #require(vm.send())
        // Nothing has been checked, saved or sent yet.
        #expect(vm.input.isEmpty)
        #expect(vm.composerAttachments.isEmpty)
        #expect(!vm.hasDraftToSend)
        let row = try #require(Self.userRows(vm).last)
        #expect(row.content.compactMap(\.text).joined() == "look at this")
        #expect(row.content.contains { $0.fileName == "photo.jpg" && $0.content != nil })
        #if os(iOS)
        #expect(ChatUserSendPresentation(message: row, viewModel: vm)?.phase == .uploading)
        #endif

        await send.value
        #expect(Self.userRows(vm).map(\.id) == [row.id])
        #expect(vm.outboxState(for: row.id) != nil)
        #expect(vm.attachments.isEmpty)
        let keys = try await Self.waitForSentKeys(transport)
        #expect(keys.count == 1)
        #expect(row.idempotencyKey == keys.first.map { "\($0):user" })
        #expect(await transport.state.sentAttachmentFileNames == [["photo.jpg"]])
    }

    @Test func `an accepted photo message reports the run that will answer it once`() async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = OutboxTestTransport(healthy: true)
        let vm = await Self.loadedViewModel(transport, outbox: store)
        defer { vm.detachTransport() }
        var accepted: [OpenClawChatAcceptedMessage] = []
        vm.acceptedMessageObserver = { { accepted.append($0) } }
        vm.input = "what is this?"
        vm.attachments = [Self.photo()]

        try await #require(vm.send()).value
        let keys = try await Self.waitForSentKeys(transport)
        await waitForObservedState { vm.acceptedMessageActions.isEmpty }

        #expect(keys.count == 1)
        #expect(accepted.map(\.runID) == keys)
        #expect(accepted.map(\.inputRunID) == keys)
    }

    @Test func `a message folded into an active run names both the message and the run`() async throws {
        let sentKey = SentKey()
        let transport = TestChatTransport(historyResponses: [], sendMessageHook: { key in
            await sentKey.record(key)
            return OpenClawChatSendResponse(runId: "existing-active-run", status: "in_flight")
        })
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { vm.detachTransport() }
        vm.healthOK = true
        var accepted: [OpenClawChatAcceptedMessage] = []
        vm.acceptedMessageObserver = { { accepted.append($0) } }
        vm.input = "and this too"

        try await #require(vm.send()).value

        let key = try #require(await sentKey.value)
        #expect(accepted.map(\.inputRunID) == [key])
        #expect(accepted.map(\.runID) == ["existing-active-run"])
    }

    @Test(arguments: ["accepted", "error"])
    func `only an accepted text message reports its run`(status: String) async throws {
        let transport = TestChatTransport(historyResponses: [], sendMessageStatus: status)
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { vm.detachTransport() }
        vm.healthOK = true
        var accepted: [OpenClawChatAcceptedMessage] = []
        vm.acceptedMessageObserver = { { accepted.append($0) } }
        vm.input = "pasted notes"

        try await #require(vm.send()).value

        #expect(await transport.sentMessages() == ["pasted notes"])
        #expect(accepted.map(\.sessionKey) == (status == "accepted" ? ["main"] : []))
        #expect(vm.acceptedMessageActions.isEmpty)
    }

    @Test func `switching chats before send admission keeps the draft`() async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let vm = await makeOutboxViewModel(transport: OutboxTestTransport(healthy: false), outbox: store)
        defer { vm.detachTransport() }
        await settleComposerDraft(vm)
        vm.input = "still unsent"
        let send = try #require(vm.send())

        vm.switchSession(to: "agent:main:other")
        await send.value
        await settleComposerDraft(vm)
        #expect(vm.sessionKey == "agent:main:other")
        #expect(vm.input.isEmpty)
        #expect(await store.loadCommands().isEmpty)

        vm.switchSession(to: "main")
        await settleComposerDraft(vm)
        #expect(vm.input == "still unsent")
    }

    @Test(arguments: [false, true], [false, true])
    func `returning while a draft is queued keeps unsent changes`(retype: Bool, recalled: Bool) async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let vm = await makeOutboxViewModel(transport: OutboxTestTransport(healthy: false), outbox: store)
        defer { vm.detachTransport() }
        await settleComposerDraft(vm)
        await vm.restoreOutboxMessages(session: vm.currentSessionSnapshot())?.value
        let key = try #require(vm.composerDraftKey)
        let write = OutboxTestGate()
        databases.composerDraftWrites.append { await write.wait() }
        vm.healthOK = true
        if recalled {
            vm.recordSuccessfulInput("queued once", sessionKey: key)
            vm.input = "working draft"
            try #require(vm.recallPreviousInput(caretOnFirstLine: true))
        } else {
            vm.input = "queued once"
        }
        let send = try #require(vm.send(queueMode: .followup))
        try await waitForOutboxState { vm.isSending }
        vm.switchSession(to: "agent:main:other")
        vm.switchSession(to: "main")
        if retype {
            vm.input = ""
            vm.input = "queued once"
        }
        await write.release()
        await send.value
        await vm.bootstrapTask?.value
        await settleComposerDraft(vm)

        let expected = retype ? "queued once" : recalled ? "working draft" : ""
        #expect(await store.loadCommands().map(\.text) == ["queued once"])
        #expect(vm.input == expected)
        #expect(await store.loadComposerDraft(key: key)?.text == expected)
    }

    @Test(arguments: [true, false])
    func `one edit matching the recalled message survives a send`(live: Bool) async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = OutboxTestTransport(healthy: live)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        defer { vm.detachTransport() }
        await settleComposerDraft(vm)
        await vm.restoreOutboxMessages(session: vm.currentSessionSnapshot())?.value
        let key = try #require(vm.composerDraftKey)
        vm.healthOK = live
        vm.recordSuccessfulInput("x", sessionKey: key)
        vm.input = "working draft"
        try #require(vm.recallPreviousInput(caretOnFirstLine: true))
        let send = try #require(vm.send())
        try #require(vm.input.isEmpty)
        vm.input = "x"
        await send.value
        await vm.persistComposerDraft()

        #expect(await transport.state.sentMessages == (live ? ["x"] : []))
        #expect(await store.loadCommands().map(\.text) == (live ? [] : ["x"]))
        #expect(await store.loadComposerDraft(key: key)?.text == "x")
    }

    @Test func `a send the queue refuses goes back above what was typed since`() async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        for index in 0..<OpenClawChatSQLiteTranscriptCache.maxQueuedCommands {
            #expect(await store.enqueueCommand(outboxTestCommand(
                id: "prefill-\(index)",
                text: "m\(index)",
                createdAt: Date().timeIntervalSince1970,
                sessionKey: "other")))
        }
        let transport = OutboxTestTransport(healthy: false)
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        vm.input = "does not fit"
        vm.attachments = [Self.photo()]

        let send = try #require(vm.send())
        #expect(Self.userRows(vm).count == 1)
        vm.input = "typed meanwhile"
        await send.value

        #expect(vm.errorText != nil)
        #expect(Self.userRows(vm).isEmpty)
        #expect(vm.input == "does not fit\n\ntyped meanwhile")
        #expect(vm.composerAttachments.map(\.fileName) == ["photo.jpg"])
        #expect(vm.canSend)
    }

    @Test func `canceling during command validation restores the draft without sending`() async throws {
        let transport = OutboxTestTransport(healthy: true, supportsSlashCommands: true)
        let gate = DeleteGate()
        await transport.state.update { $0.commandListGate = gate }
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { vm.detachTransport() }
        vm.healthOK = true
        vm.input = "/remote-command"
        let send = try #require(vm.send())
        await transport.state.commandListStarted.wait()
        vm.input = "next"
        send.cancel()
        await gate.open()
        await send.value
        #expect(await transport.state.sentIdempotencyKeys.isEmpty)
        #expect(Self.userRows(vm).isEmpty)
        #expect(vm.input == "/remote-command\n\nnext")
    }

    @Test func `a rejected live message returns above text typed while sending`() async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = OutboxTestTransport(healthy: true)
        let gate = OutboxTestGate()
        await transport.state.update {
            $0.sendGate = gate
            $0.sendResponseErrors = true
        }
        let vm = await Self.loadedViewModel(transport, outbox: store)
        defer { vm.detachTransport() }
        await settleComposerDraft(vm)
        vm.input = "first message"
        let send = try #require(vm.send())
        await gate.waitUntilStarted()
        vm.input = "next draft"
        await gate.release()
        await send.value

        #expect(vm.input == "first message\n\nnext draft")
        #expect(Self.userRows(vm).isEmpty)
        #expect(await store.loadCommands().isEmpty)
    }

    #if os(iOS)
    @Test func `send takes a tile still preparing and delivers it once staged`() async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = OutboxTestTransport(healthy: true)
        let vm = await Self.loadedViewModel(transport, outbox: store)
        let sendGate = OutboxTestGate()
        await transport.state.update { $0.sendGate = sendGate }
        vm.input = "this one"
        let tile = try #require(vm.beginAttachmentPreparation(fileName: "photo.jpg", mimeType: "image/jpeg"))
        vm.beginAttachmentStaging()
        #expect(vm.canSend)

        let send = try #require(vm.send())
        #expect(vm.input.isEmpty)
        #expect(vm.composerPreparingAttachments.isEmpty)
        let row = try #require(Self.userRows(vm).last)
        #expect(row.content.contains { $0.fileName == "photo.jpg" && $0.content == nil })
        #expect(ChatUserSendPresentation(message: row, viewModel: vm)?.phase == .uploading)

        // Staging finishes: the attachment takes the tile's id, as stageAttachment does.
        vm.preparingAttachments.removeAll { $0.id == tile }
        vm.attachments.append(Self.photo(id: tile))
        vm.endAttachmentStaging()
        await send.value

        // Queued, and still the row shown at the tap, now with the photo's bytes.
        let queued = try #require(Self.userRows(vm).first)
        #expect(Self.userRows(vm).count == 1)
        #expect(queued.id == row.id)
        #expect(queued.content.contains { $0.fileName == "photo.jpg" && $0.content != nil })
        #expect(vm.outboxState(for: row.id) != nil)
        #expect(vm.attachments.isEmpty)
        await sendGate.release()
        #expect(try await Self.waitForSentKeys(transport).count == 1)
        #expect(await transport.state.sentAttachmentFileNames == [["photo.jpg"]])
    }

    @Test func `a tile that fails while the send waits gives the message back`() async throws {
        let transport = OutboxTestTransport(healthy: true)
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let vm = await Self.loadedViewModel(transport, outbox: store)
        vm.input = "this one"
        let tile = try #require(vm.beginAttachmentPreparation(fileName: "photo.jpg", mimeType: "image/jpeg"))

        let send = try #require(vm.send())
        #expect(Self.userRows(vm).count == 1)
        vm.reportAttachmentFailure("Couldn’t attach photo.jpg.", preparation: tile)
        await send.value

        #expect(Self.userRows(vm).isEmpty)
        #expect(vm.input == "this one")
        #expect(vm.composerPreparingAttachments.map(\.failure) == ["Couldn’t attach photo.jpg."])
        #expect(!vm.canSend)
        #expect(await transport.state.sentIdempotencyKeys.isEmpty)
    }
    #endif

    @Test(arguments: [false, true])
    func `the next message sends while the accepted one waits for history`(withPhoto: Bool) async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = OutboxTestTransport(healthy: true)
        let vm = await Self.loadedViewModel(transport, outbox: store)
        defer { vm.detachTransport() }
        let gate = OutboxTestGate()
        await transport.state.update { $0.historyGate = gate }
        vm.input = "first"
        let first = try #require(vm.send())
        await gate.waitUntilStarted()
        #expect(await transport.state.sentMessages == ["first"])
        #expect(vm.hasAbortableRun)

        vm.input = "second"
        if withPhoto { vm.attachments = [Self.photo()] }
        #expect(vm.canSend)
        let second = try #require(vm.send())
        #expect(vm.send() == nil)
        await second.value
        #expect(vm.input.isEmpty && vm.composerAttachments.isEmpty)

        for _ in 0..<500 where await transport.state.sentMessages.count < 2 {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(await transport.state.sentMessages == ["first", "second"])

        vm.input = "third"
        await gate.release()
        await first.value
        #expect(Self.userRows(vm).compactMap { $0.content.first?.text } == ["first", "second"])
        #expect(vm.input == "third" && vm.canSend)
    }

    @Test(arguments: [false, true])
    func `an older send settling keeps the next reply on screen`(nextReplyFinished: Bool) async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = OutboxTestTransport(healthy: true)
        let vm = await Self.loadedViewModel(transport, outbox: store)
        defer { vm.detachTransport() }
        let gate = OutboxTestGate()
        await transport.state.update { $0.historyGate = gate }
        vm.input = "first"
        let first = try #require(vm.send())
        await gate.waitUntilStarted()
        let firstRun = try #require(await transport.state.sentIdempotencyKeys.first)
        let firstReplyHistory = vm.handleTransportEvent(.chat(OpenClawChatEventPayload(
            runId: firstRun, sessionKey: vm.sessionKey, state: "final",
            message: AnyCodable([
                "role": "assistant",
                "content": [["type": "text", "text": "First reply"]],
                "timestamp": Date().timeIntervalSince1970 * 1000,
            ] as [String: Any]),
            errorMessage: nil)))

        vm.input = "second"
        let second = try #require(vm.send())
        for _ in 0..<500 where await transport.state.sentMessages.count < 2 {
            try await Task.sleep(for: .milliseconds(10))
        }
        let secondRun = try #require(await transport.state.sentIdempotencyKeys.last)
        try #require(secondRun != firstRun && vm.liveUsageRunID == secondRun)
        vm.handleTransportEvent(.agent(.init(
            runId: secondRun, seq: 1, stream: "assistant", ts: 1, data: ["text": .init("Second reply")])))
        vm.handleTransportEvent(.agent(.init(
            runId: secondRun, seq: 2, stream: "tool", ts: 2,
            data: ["phase": .init("start"), "name": .init("read"), "toolCallId": .init("read-1")])))
        #expect(vm.streamingAssistantText == "Second reply")
        let nextHistory = OutboxTestGate()
        await transport.state.update { $0.historyGate = nextHistory }
        if nextReplyFinished {
            vm.handleTransportEvent(.chat(OpenClawChatEventPayload(
                runId: secondRun, sessionKey: vm.sessionKey, state: "final", message: nil, errorMessage: nil)))
        }

        await transport.state.update { $0.historyFails = true }
        await gate.release()
        await first.value
        #expect(vm.streamingAssistantText == "Second reply")
        #expect(vm.pendingToolCalls.map(\.toolCallId) == ["read-1"])

        if !nextReplyFinished {
            let lastHistory = OutboxTestGate()
            await nextHistory.waitUntilStarted()
            await transport.state.update { $0.historyGate = lastHistory }
            vm.handleTransportEvent(.chat(OpenClawChatEventPayload(
                runId: secondRun, sessionKey: vm.sessionKey, state: "final", message: nil, errorMessage: nil)))
            await nextHistory.release()
            await firstReplyHistory?.value
            #expect(vm.streamingAssistantText == "Second reply")
            #expect(vm.pendingToolCalls.map(\.toolCallId) == ["read-1"])
            await lastHistory.release()
        }
        await nextHistory.release()
        await second.value
    }

    @Test(arguments: [false, true])
    func `a held attachment returns to the draft beneath a history preview`(hasDraft: Bool) async throws {
        let directory = URL(fileURLWithPath: ProcessInfo.processInfo.environment["TMPDIR"] ?? NSTemporaryDirectory())
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = try OpenClawClientDatabases(directoryURL: directory).store(gatewayID: "gw-test")
        let transport = OutboxTestTransport(healthy: true, routeUnavailableReason: "offline")
        let vm = await Self.loadedViewModel(transport, outbox: store)
        defer { vm.detachTransport() }
        let gate = OutboxTestGate()
        await transport.state.update { $0.routeLeaseGate = gate }
        vm.recordSuccessfulInput("history", sessionKey: vm.visibleComposerKey)
        vm.input = "caption 🎉"
        vm.attachments = [Self.photo()]
        let send = try #require(vm.send())
        await gate.waitUntilStarted()
        vm.sessionId = "local"
        vm.sessionPresence.routeID = UUID()
        vm.sessionPresence.hasMultiplePeople = true
        vm.outboxRestoreEvidence.isComposerPresentationActive = true
        let pick = ChatMentionPick(profileID: "sam", name: "Sam", start: 0)
        if hasDraft {
            vm.input = "@Sam"
            vm.sessionPresence.mentionPicks = [pick]
        }
        #expect(vm.recallPreviousInput(caretOnFirstLine: true))
        let typing = vm.sessionPresence.typingSentAt
        await gate.release()
        await send.value

        #expect(typing != nil && vm.sessionPresence.typingSentAt == typing)
        #expect(vm.input == (hasDraft ? "caption 🎉\n\n@Sam" : "caption 🎉"))
        #expect(vm.composerMentionPicks == (hasDraft ? [pick.shifted(by: 12)] : []))
        #expect(vm.composerAttachments.map(\.fileName) == ["photo.jpg"])
        #expect(Self.userRows(vm).isEmpty)
    }
}

private actor SentKey {
    private(set) var value: String?

    func record(_ key: String) {
        self.value = key
    }
}
