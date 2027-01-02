import Foundation
import GRDB
import OpenClawKit
import Testing
@testable import OpenClawChatUI

private let draftKey = "agent:main:main"
private let rejectedError = "Run failed to start (error)."

private func queuedCommand(
    id: String,
    text: String,
    agentID: String = "main",
    attachments: [OpenClawChatOutboxAttachment] = [],
    newChatSettings: OpenClawChatSessionSettingsPatch? = nil,
    createdAt: Double = Date().timeIntervalSince1970,
    status: OpenClawChatOutboxCommand.Status = .queued,
    retryCount: Int = 0,
    lastError: String? = nil) -> OpenClawChatOutboxCommand
{
    OpenClawChatOutboxCommand(
        id: id,
        sessionKey: "main",
        deliverySessionKey: "agent:\(agentID):main",
        routingContract: "per-sender|main|main",
        agentID: agentID,
        text: text,
        attachments: attachments,
        thinking: "off",
        expectedSessionSettings: OpenClawChatSessionSettingsExpectation(permissionMode: nil, toolOverrides: nil),
        newChatSettings: newChatSettings,
        createdAt: createdAt,
        status: status,
        retryCount: retryCount,
        lastError: lastError)
}

/// A row the Gateway rejected on its final attempt.
private func rejectedCommand(id: String, text: String, agentID: String = "main") -> OpenClawChatOutboxCommand {
    queuedCommand(
        id: id,
        text: text,
        agentID: agentID,
        status: .failed,
        retryCount: OpenClawChatViewModel.maxOutboxSendAttempts,
        lastError: rejectedError)
}

private func fileAttachment(_ name: String, bytes: Int) -> OpenClawChatOutboxAttachment {
    OpenClawChatOutboxAttachment(
        type: "file",
        mimeType: "application/octet-stream",
        fileName: name,
        data: Data(repeating: 7, count: bytes))
}

/// A canonical row, so history pages are complete rather than the empty
/// post-send page that proves nothing.
private func canonicalRow(_ text: String, idempotencyKey: String? = nil) -> AnyCodable {
    var row: [String: Any] = [
        "role": "assistant",
        "content": [["type": "text", "text": text]],
        "timestamp": 500.0,
    ]
    if let idempotencyKey {
        row["role"] = "user"
        row["__openclaw"] = ["idempotencyKey": idempotencyKey]
    }
    return AnyCodable(row)
}

/// Loads the visible session and its stored draft, so the composer is bound.
@MainActor
private func loadedModel(
    _ store: OpenClawChatSQLiteTranscriptCache,
    transport: OutboxTestTransport = OutboxTestTransport(healthy: false)) async throws -> OpenClawChatViewModel
{
    let vm = await makeOutboxViewModel(transport: transport, outbox: store)
    vm.load()
    await vm.bootstrapTask?.value
    try await waitForOutboxState { vm.hasRestoredOutboxMessages }
    await settleComposerDraft(vm)
    return vm
}

/// A healthy, visible chat whose history pages are complete.
@MainActor
private func presentedModel(_ store: OpenClawChatSQLiteTranscriptCache) async throws -> OpenClawChatViewModel {
    let transport = OutboxTestTransport(healthy: true)
    await transport.state.update { $0.staleHistoryRows = [canonicalRow("earlier answer")] }
    let vm = try await loadedModel(store, transport: transport)
    vm.setComposerPresentationActive(true)
    return vm
}

@MainActor
private func outboxMessageID(_ vm: OpenClawChatViewModel, text: String) throws -> UUID {
    try #require(vm.messages.first { message in
        vm.outboxState(for: message.id) != nil && message.content.contains { $0.text == text }
    }?.id)
}

/// Re-reads the outbox, as after another view's write, and runs its restore
/// pass to the end, including a move it starts.
@MainActor
private func presentOutbox(_ vm: OpenClawChatViewModel) async {
    await vm.restoreOutboxMessages(session: vm.currentSessionSnapshot())?.value
    await settleOutboxMoves(vm)
}

/// Waits for an Edit or restore already under way, and the draft writes it started.
@MainActor
private func settleOutboxMoves(_ vm: OpenClawChatViewModel) async {
    while !vm.cancelingOutboxCommandIDs.isEmpty {
        try? await Task.sleep(for: .milliseconds(5))
    }
    await settleComposerDraft(vm)
}

/// Runs a live history read for the visible session and the restore pass it ends with.
@MainActor
private func reloadHistory(_ vm: OpenClawChatViewModel, request: OpenClawChatViewModel.HistoryRequest? = nil) async {
    await vm.refreshHistoryAfterRun(historyRequest: request ?? vm.beginHistoryRequest())
    await presentOutbox(vm)
}

/// Lets every flush pass, including its post-flush history read, and the draft writes it started finish.
@MainActor
private func settleOutboxFlushes(_ vm: OpenClawChatViewModel) async {
    while !Task.isCancelled, let flush = vm.outboxFlushTask {
        await flush.value
        if vm.outboxFlushTask == flush { break }
    }
    await settleComposerDraft(vm)
}

/// Queues `text` offline, then lets the Gateway reject it on every attempt.
@MainActor
private func rejectOnEveryAttempt(
    _ text: String,
    in vm: OpenClawChatViewModel,
    transport: OutboxTestTransport,
    rejection: GatewayRejection = .errorAck,
    beforeReconnect: () async -> Void = {}) async throws -> UUID
{
    vm.input = text
    vm.send()
    try await waitForOutboxState { !vm.isSubmittingDraft }
    let messageID = try outboxMessageID(vm, text: text)
    await beforeReconnect()
    await transport.state.update {
        switch rejection {
        case .errorAck:
            $0.sendRejects = true
        case .responseError:
            $0.sendResponseErrors = true
        }
    }
    await transport.goOnline()
    try await waitForOutboxState { vm.outboxState(for: messageID)?.isFailed == true }
    await settleOutboxFlushes(vm)
    return messageID
}

enum GatewayRejection: String, CaseIterable, Sendable {
    case errorAck
    case responseError
}

enum AutoRestoreBlocker: String, CaseIterable, Sendable {
    case composerHasText
    case offScreen
    case incompletePage
}

extension ChatViewModelOutboxTests {
    @Test(arguments: [("video/mp4", "clip.mp4"), ("image/jpeg", "photo.jpg")])
    @MainActor func `media replay checks exact receipt before sending`(mimeType: String, name: String) async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = OutboxTestTransport(healthy: false)
        let media = OpenClawChatOutboxAttachment(
            type: "file", mimeType: mimeType, fileName: name, data: Data(repeating: 7, count: 12))
        let command = queuedCommand(
            id: "clip",
            text: "original caption",
            attachments: [media],
            lastError: OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError)
        try #require(await store.enqueueCommand(command))
        let model = try await loadedModel(store, transport: transport)
        defer { model.detachTransport() }
        let history = Data(#"""
        {"sessionKey":"agent:main:main","messages":[],
         "inputReceipts":[{"runId":"clip","state":"pending","cancelled":true}]}
        """#.utf8)
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.historyForRequestedInput = (command.id, history)
        }
        let messageID = try outboxMessageID(model, text: command.text)
        await transport.goOnline()
        try await waitForOutboxState { !model.messages.contains { $0.id == messageID } }
        await settleOutboxFlushes(model)
        #expect(await transport.state.historyForRequestedInput == nil)
        #expect(await transport.state.sentAttachmentFileNames.isEmpty)
        #expect(await transport.state.sentIdempotencyKeys.isEmpty)
        #expect(await store.loadCommands().isEmpty)
    }

    @Test(arguments: ["/compact", "! date", "one clip", "big photo", "first with settings"])
    @MainActor func `a cut-off message with no safe resend waits for the user`(
        text: String) async throws
    {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let attachments = switch text {
        case "one clip": [fileAttachment("clip.mp4", bytes: 12)]
        case "big photo": [OpenClawChatOutboxAttachment(
                type: "file", mimeType: "image/jpeg", fileName: "photo.jpg", data: Data(repeating: 7, count: 12))]
        default: [OpenClawChatOutboxAttachment]()
        }
        #expect(await store.enqueueCommand(queuedCommand(
            id: "cut-off",
            text: text,
            attachments: attachments,
            newChatSettings: text == "first with settings" ? .init(model: "openai/other") : nil,
            createdAt: Date().timeIntervalSince1970 - 10,
            status: .sending)))
        let transport = OutboxTestTransport(healthy: false)
        let model = try await loadedModel(store, transport: transport)
        defer { model.detachTransport() }
        let messageID = try outboxMessageID(model, text: text)
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.inlineLimit = 8
        }
        await transport.goOnline()
        try await waitForOutboxState { model.healthOK && model.outboxState(for: messageID)?.isFailed == true }
        await settleOutboxFlushes(model)
        #expect(await transport.state.sentIdempotencyKeys.isEmpty)
        #expect(await store.loadCommands().map(\.lastError)
            == [OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError])
    }

    @Test(arguments: ["text", "settings", "video"])
    @MainActor
    func `only messages that write first look up the target`(kind: String) async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = OutboxTestTransport(healthy: false)
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.sessionRoutingContract = "per-sender|main|other"
            $0.routingContractLoads = 0
        }
        let video = OpenClawChatOutboxAttachment(
            type: "file", mimeType: "video/mp4", fileName: "clip.mp4", data: Data(repeating: 7, count: 12))
        try #require(await store.enqueueCommand(outboxTestCommand(
            id: "earlier", text: "earlier", createdAt: Date().timeIntervalSince1970 - 60, sessionKey: "calm",
            routingContract: "per-sender|main|other")))
        try #require(await store.enqueueCommand(queuedCommand(
            id: kind, text: kind, attachments: kind == "video" ? [video] : [],
            newChatSettings: kind == "settings" ? .init(model: "openai/other") : nil)))
        let untouched = try #require(await store.loadCommands().first { $0.id == kind }).attemptVersion
        await transport.state.update {
            $0.onRoutingContractLoad = {
                let waiting = await store.loadCommands().first { $0.id == kind }
                #expect(waiting?.status == .queued)
                #expect(waiting?.attemptVersion == untouched)
            }
        }
        let model = try await loadedModel(store, transport: transport)
        defer { model.detachTransport() }
        await transport.goOnline()
        await transport.state.waitForState { $0.startedMessages.contains("earlier") }
        await settleOutboxFlushes(model)
        #expect(await transport.state.sentIdempotencyKeys
            .sorted() == (kind == "text" ? ["earlier", kind] : ["earlier"]))
        #expect(await transport.state.routingContractLoads == (kind == "text" ? 0 : 1))
        #expect(await transport.state.patchedModels.isEmpty)
        #expect(await transport.state.sentRoutingContracts["earlier"] == "per-sender|main|other")
        #expect(await transport.state.sentRoutingContracts[kind] == (kind == "text" ? "per-sender|main|main" : nil))
        if kind != "text" {
            #expect(await store.loadCommands().filter { $0.id == kind }.map(\.lastError)
                == [OpenClawChatSQLiteTranscriptCache.outboxChangedTargetError])
        }
    }

    @Test @MainActor func `a cut-off message to a selected person waits for the user`() async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = OutboxTestTransport(healthy: true, sendFails: true)
        await transport.state.update { $0.supportsInputCustody = true }
        let model = try await loadedModel(store, transport: transport)
        defer { model.detachTransport() }
        try await waitForOutboxState { model.healthOK && model.hasRestoredOutboxMessages }
        model.input = "@Sam please look"
        model.sessionPresence.mentionPicks = [ChatMentionPick(profileID: "sam", name: "Sam", start: 0)]
        await model.send()?.value
        #expect(await store.loadCommands().map(\.lastError)
            == [OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError])
        await transport.state.update { $0.sendFails = false }
        await transport.goOnline()
        try await waitForOutboxState { model.healthOK }
        await settleOutboxFlushes(model)
        #expect(await transport.state.sentIdempotencyKeys.isEmpty)
        #expect(await store.loadCommands().map(\.status) == [.failed])
        try model.retryOutboxMessage(#require(model.outboxStatesByMessageID.keys.first))
        await transport.state.waitForState { !$0.sentMentions.isEmpty }
        #expect(await transport.state.sentMentions == [[.init(profileId: "sam", start: 0, end: 4)]])
    }

    @Test @MainActor func `an older Gateway leaves a send cut off by closing the app to the user`() async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        #expect(await store.enqueueCommand(queuedCommand(id: "cut-off", text: "cut off", status: .sending)))
        let transport = OutboxTestTransport(
            healthy: true, routeUnavailableReason: OpenClawChatTransportUpgradeMessage.routingContract)
        let model = try await loadedModel(store, transport: transport)
        defer { model.detachTransport() }
        try await waitForOutboxState {
            model.messages.contains { model.outboxState(for: $0.id)?.isFailed == true }
        }

        let command = try #require(await store.loadCommands().first)
        #expect(command.status == .failed)
        #expect(command.lastError == OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError)
        #expect(await transport.state.sentIdempotencyKeys.isEmpty)
    }

    @Test(arguments: [true, false, nil] as [Bool?])
    @MainActor func `a send cut off by closing the app settles from its receipt`(arrived: Bool?) async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        #expect(await store.enqueueCommand(queuedCommand(
            id: "cut-off",
            text: "sent an hour ago",
            createdAt: Date().timeIntervalSince1970 - 60 * 60,
            status: .sending)))
        let transport = OutboxTestTransport(healthy: false)
        let model = try await loadedModel(store, transport: transport)
        defer { model.detachTransport() }
        let messageID = try outboxMessageID(model, text: "sent an hour ago")
        #expect(model.outboxState(for: messageID) == .sending)
        let receipts = arrived
            .map { $0 ? #","inputReceipts":[{"runId":"cut-off","state":"consumed"}]"# : #","inputReceipts":[]"# }
        let history = Data(#"{"sessionKey":"agent:main:main","messages":[]\#(receipts ?? "")}"#.utf8)
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.historyForRequestedInput = ("cut-off", history)
        }
        await transport.goOnline()
        try await waitForOutboxState { model.outboxState(for: messageID) != .sending }
        await settleOutboxFlushes(model)
        #expect(await transport.state.historyForRequestedInput == nil)
        guard let arrived else {
            #expect(await transport.state.sentIdempotencyKeys.isEmpty)
            #expect(model.outboxState(for: messageID)?.isFailed == true)
            model.retryOutboxMessage(messageID)
            try await waitForOutboxState { model.outboxState(for: messageID)?.isFailed != true }
            await settleOutboxFlushes(model)
            #expect(await transport.state.sentIdempotencyKeys == ["cut-off"])
            return
        }
        #expect(await transport.state.sentIdempotencyKeys == (arrived ? [] : ["cut-off"]))
        let waiting = await store.loadCommands()
        #expect(waiting.allSatisfy { $0.status == .awaitingConfirmation })
        if arrived {
            #expect(waiting.map(\.id) == ["cut-off"])
            #expect(model.outboxState(for: messageID) != nil)
        }
        #expect(model.outboxState(for: messageID)?.isFailed != true)
    }

    @Test(.timeLimit(.minutes(1))) @MainActor
    func `a receipt that can't be read doesn't hold up later messages`() async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let start = Date().timeIntervalSince1970 - 60 * 60
        #expect(await store.enqueueCommand(queuedCommand(
            id: "cut-off", text: "sent an hour ago", createdAt: start, status: .sending)))
        #expect(await store.enqueueCommand(queuedCommand(id: "later", text: "later", createdAt: start + 1)))
        let transport = OutboxTestTransport(healthy: false)
        let model = try await loadedModel(store, transport: transport)
        defer { model.detachTransport() }
        let messageID = try outboxMessageID(model, text: "sent an hour ago")
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.failsRequestedInput = true
        }
        for check in 1...2 {
            await transport.goOnline()
            while (model.outboxFailedReceiptChecks["cut-off"] ?? 0) < check,
                  model.outboxState(for: messageID)?.isFailed != true
            {
                try await Task.sleep(for: .milliseconds(5))
            }
            await settleOutboxFlushes(model)
            #expect(model.outboxFailedReceiptChecks["cut-off"] == check)
        }
        await transport.goOnline()
        try await waitForOutboxState { model.outboxState(for: messageID)?.isFailed == true }
        await transport.goOnline()
        await transport.state.waitForState { !$0.sentIdempotencyKeys.isEmpty }
        await settleOutboxFlushes(model)
        #expect(await transport.state.sentIdempotencyKeys == ["later"])
    }

    @Test @MainActor func `discard receipt retires interrupted video before replay`() async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = OutboxTestTransport(healthy: false)
        let video = fileAttachment("clip.mp4", bytes: 12)
        let command = queuedCommand(id: "clip", text: "one clip", attachments: [video])
        try #require(await store.enqueueCommand(command))
        let model = try await loadedModel(store, transport: transport)
        defer { model.detachTransport() }
        let messageID = try outboxMessageID(model, text: command.text)
        let sendGate = OutboxTestGate()
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.socketLossesRemaining = 1
            $0.sendGate = sendGate
        }
        await transport.goOnline()
        await sendGate.waitUntilStarted()
        let flush = try #require(model.outboxFlushTask)
        await sendGate.release()
        await flush.value
        let retained = try #require(await store.loadCommands().first)
        #expect(retained.id == command.id && retained.status == .queued && retained.attachments == [video])
        #expect(retained.lastError == OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError)
        #expect(!model.canEditOutboxMessage(messageID))

        // History returns before the reconnect flush. Only an exact receipt exposes this older discard.
        let history = Data(#"""
        {"sessionKey":"main","sessionId":"sess-live","messages":[],
         "inputReceipts":[{"runId":"clip","state":"pending","cancelled":true}]}
        """#.utf8)
        await transport.state.update { $0.historyForRequestedInput = (command.id, history) }
        _ = await model.refreshHistoryAfterRun()
        try #require(await transport.state.historyForRequestedInput == nil)
        try await waitForOutboxState { !model.messages.contains { $0.id == messageID } }
        #expect(await store.loadCommands().isEmpty)
        await transport.goOnline()
        try await waitForOutboxState { model.healthOK }
        await settleOutboxFlushes(model)
        #expect(await transport.state.socketLossKeys == [command.id])
        #expect(await transport.state.sentAttachmentFileNames == [[video.fileName]])
        #expect(await transport.state.sentIdempotencyKeys.isEmpty)
        #expect(model.messages.isEmpty && model.input.isEmpty && model.attachments.isEmpty)
    }

    @Test @MainActor func `gateway cancellation retires only the matching outbox rows`() async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let unconfirmed = OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError
        for command in [
            queuedCommand(id: "acked", text: "same text", status: .awaitingConfirmation),
            queuedCommand(id: "lost-ack", text: "same text", status: .failed, lastError: unconfirmed),
            queuedCommand(id: "unsent", text: "same text", status: .failed, lastError: "settings_changed"),
        ] {
            try #require(await store.enqueueCommand(command))
        }
        let transport = OutboxTestTransport(healthy: true)
        let model = try await loadedModel(store, transport: transport)
        defer { model.detachTransport() }
        // The display page contains only the newer cancellation. The older one needs its exact receipt.
        let history = Data(#"""
        {"sessionKey":"main","sessionId":"sess-live","messages":[],
         "pendingInputs":{"items":[{"runId":"lost-ack","state":"cancelled"}],"total":2},
         "inputReceipts":[{"runId":"acked","state":"pending","cancelled":true}]}
        """#.utf8)
        await transport.state.update { $0.historyForRequestedInput = ("acked", history) }
        _ = await model.refreshHistoryAfterRun()
        try #require(
            await transport.state.historyForRequestedInput == nil,
            "History did not request the acknowledged outbox ID")
        try await waitForOutboxState { model.messages.count == 1 }
        #expect(await store.loadCommands().map(\.id) == ["unsent"])
        let retained = try #require(model.messages.first)
        #expect(retained.idempotencyKey == "unsent:user")
        #expect(model.outboxState(for: retained.id)?.isFailed == true)
    }

    @Test(arguments: [
        "reset", "revoked", "restart-unrecoverable", "overflow", "policy-refused", "failed",
        "user-stop", "delete", "later-cause", nil,
    ] as [String?], [.awaitingConfirmation, .failed, .queued] as [OpenClawChatOutboxCommand.Status]) @MainActor
    func `a message the gateway dropped stays with its reason`(
        cause: String?,
        status: OpenClawChatOutboxCommand.Status) async throws
    {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        try #require(await store.enqueueCommand(queuedCommand(
            id: "dropped",
            text: "Then the tests",
            status: status,
            lastError: status == .awaitingConfirmation
                ? nil : OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError)))
        let transport = OutboxTestTransport(healthy: status != .queued)
        let model = try await loadedModel(store, transport: transport)
        defer { model.detachTransport() }
        let messageID = try outboxMessageID(model, text: "Then the tests")
        let endCause = cause.map { #","endCause":"\#($0)""# } ?? ""
        let history = Data(#"""
        {"sessionKey":"main","sessionId":"sess-live","messages":[],
         "pendingInputs":{"items":[{"runId":"dropped","state":"cancelled"\#(endCause)}],"total":1},
         "inputReceipts":[{"runId":"dropped","state":"pending","cancelled":true}]}
        """#.utf8)
        await transport.state.update { $0.historyForRequestedInput = ("dropped", history) }
        _ = await model.refreshHistoryAfterRun()

        guard let dropped = cause.flatMap(ChatDroppedInput.init(rawValue:)) else {
            try await waitForOutboxState { model.messages.isEmpty }
            #expect(await store.loadCommands().isEmpty)
            return
        }
        try await waitForOutboxState { model.outboxState(for: messageID) == .failed(reason: dropped.error) }
        let kept = try #require(await store.loadCommands().first)
        #expect(kept.status == .failed && kept.lastError == dropped.error)
        #expect(model.messageQueue.held.isEmpty)

        await transport.goOnline()
        model.retryOutboxMessage(messageID)
        await transport.state.waitForState { !$0.sentIdempotencyKeys.isEmpty }
        await settleOutboxFlushes(model)
        let sent = await transport.state.sentIdempotencyKeys
        #expect(sent.count == 1 && !sent.contains("dropped"))
        #expect(model.messages.filter { $0.role == "user" }.count == 1)
    }

    @Test @MainActor func `a message dropped right after its send stays with its reason`() async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        try #require(await store.enqueueCommand(queuedCommand(id: "dropped", text: "Then the tests")))
        let transport = OutboxTestTransport(healthy: false)
        let model = try await loadedModel(store, transport: transport)
        defer { model.detachTransport() }
        let messageID = try outboxMessageID(model, text: "Then the tests")
        let history = Data(#"""
        {"sessionKey":"main","sessionId":"sess-live","messages":[],
         "pendingInputs":{"items":[{"runId":"dropped","state":"cancelled","endCause":"policy-refused"}],"total":1}}
        """#.utf8)
        await transport.state.update { $0.historyForRequestedInput = ("dropped", history) }
        await transport.goOnline()
        try await waitForOutboxState {
            model.outboxState(for: messageID) == .failed(reason: ChatDroppedInput.policy.error)
        }
        await settleOutboxFlushes(model)
        #expect(await transport.state.sentIdempotencyKeys == ["dropped"])
        #expect(await store.loadCommands().map(\.lastError) == [ChatDroppedInput.policy.error])
        #expect(model.messages.map(\.id) == [messageID])
    }

    @Test(arguments: [false, true]) @MainActor
    func `uncertain video cannot become A new draft`(permissionChangedOffline: Bool) async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = OutboxTestTransport(
            healthy: false,
            sessions: [outboxSessionEntry(key: "main", thinkingLevels: ["off"], sessionID: "s", permissionMode: .full)],
            supportsSessionSettingsCAS: true,
            composerCapabilityCatalog: OpenClawChatComposerCapabilityCatalog(
                sessionSettingsAvailable: true, permissionMutationAvailable: true, sessionSettingsCASAvailable: true))
        let video = fileAttachment("clip.mp4", bytes: 12)
        let command = queuedCommand(id: "video", text: "one clip", attachments: [video])
        #expect(await store.enqueueCommand(command))
        let vm = try await loadedModel(store, transport: transport)
        defer { vm.detachTransport() }
        let messageID = try outboxMessageID(vm, text: command.text)
        let gate = OutboxTestGate()
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.socketLossesRemaining = 1
            $0.sendGate = gate
        }
        await transport.goOnline()
        await gate.waitUntilStarted()
        let flush = try #require(vm.outboxFlushTask)
        await gate.release()
        await flush.value
        #expect(await transport.state.socketLossKeys == [command.id])

        if permissionChangedOffline {
            vm.sessions = [outboxSessionEntry(
                key: "main",
                thinkingLevels: ["off"],
                sessionID: "s",
                permissionMode: .full)]
            vm.sessionId = "s"
            await vm.loadComposerCapabilities()
            let target = vm.currentModelPatchTarget()
            vm.selectComposerPermissionMode(.guarded)
            await vm.waitForPendingSessionSettings(for: target)
        } else {
            await transport.state.update { $0.sendSettingsChanged = true }
            await transport.goOnline()
        }
        try await waitForOutboxState { vm.outboxState(for: messageID)?.isFailed == true }
        await settleOutboxFlushes(vm)
        let unconfirmed = OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError
        #expect(await store.loadCommands().first?.lastError == unconfirmed)
        #expect(!vm.canEditOutboxMessage(messageID))
        vm.editOutboxMessage(messageID)
        await settleOutboxMoves(vm)
        #expect(vm.input.isEmpty && vm.attachments.isEmpty)
        let retained = try #require(await store.loadCommands().first)
        #expect(retained.id == command.id && retained.attachments == [video])

        // Even an explicit retry's refusal describes that attempt, not the lost first reply.
        await transport.state.update { $0.sendSettingsChanged = false
            $0.sendRejects = true
        }
        vm.retryOutboxMessage(messageID)
        await transport.goOnline()
        try await waitForOutboxState { vm.outboxState(for: messageID)?.isFailed == true &&
            vm.outboxFailuresByMessageID[messageID]?.version.attemptVersion != retained.attemptVersion
        }
        await settleOutboxFlushes(vm)
        #expect(await store.loadCommands().first?.lastError == unconfirmed)
        #expect(!vm.canEditOutboxMessage(messageID))
        vm.editOutboxMessage(messageID)
        await settleOutboxMoves(vm)
        #expect(vm.input.isEmpty && vm.attachments.isEmpty)
        #expect(await store.loadCommands().map(\.id) == [command.id])

        await transport.state.update { $0.staleHistoryRows = [canonicalRow("one clip", idempotencyKey: "video:user")] }
        await reloadHistory(vm)
        let confirmationDeadline = ContinuousClock.now + .seconds(30)
        while await !(store.loadCommands().isEmpty), ContinuousClock.now < confirmationDeadline {
            try Task.checkCancellation()
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(await store.loadCommands().isEmpty)
        #expect(vm.messages.filter { $0.idempotencyKey == "video:user" }.count == 1)
    }

    @Test @MainActor func `edit moves a queued message into the composer and drops both bubbles`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        #expect(await store.enqueueCommand(queuedCommand(
            id: "queued", text: "queued text", attachments: [fileAttachment("photo.bin", bytes: 6)])))
        let editor = try await loadedModel(store)
        defer { editor.detachTransport() }
        let observer = try await loadedModel(store)
        defer { observer.detachTransport() }
        let messageID = try outboxMessageID(editor, text: "queued text")
        let observedID = try outboxMessageID(observer, text: "queued text")
        editor.input = "new thought"

        #expect(editor.canEditOutboxMessage(messageID))
        editor.editOutboxMessage(messageID)
        try await waitForOutboxState {
            !editor.messages.contains { $0.id == messageID } && !observer.messages.contains { $0.id == observedID }
        }
        await settleComposerDraft(editor)

        #expect(editor.input == "new thought\n\nqueued text")
        #expect(editor.attachments.map(\.fileName) == ["photo.bin"])
        #expect(await store.loadCommands().isEmpty)
        let draft = try #require(await store.loadComposerDraft(key: draftKey))
        #expect(draft.text == "new thought\n\nqueued text")
        #expect(draft.attachments.map(\.attachment.fileName) == ["photo.bin"])

        // The moved attachment belongs to the draft: removing it deletes its stored row.
        editor.attachments.removeAll()
        await settleComposerDraft(editor)
        #expect(await store.loadComposerDraft(key: draftKey)?.attachments.isEmpty == true)
    }

    @Test(arguments: [true, false]) @MainActor
    func `a rejected reply returns to the composer still linked to the original`(originalLoaded: Bool) async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        await transport.state.update { $0.staleHistoryRows = [AnyCodable([
            "role": "assistant", "content": [["type": "text", "text": "1. Seed"]], "timestamp": 400.0,
            "__openclaw": ["id": originalLoaded ? "a-1" : "a-2"],
        ] as [String: Any])] }
        let vm = try await loadedModel(store, transport: transport)
        defer { vm.detachTransport() }
        vm.setComposerPresentationActive(true)
        vm.setReplyTarget(messageID: UUID(), text: "1. Seed", senderLabel: "main", sourceMessageID: "a-1")

        _ = try await rejectOnEveryAttempt("I will start today.", in: vm, transport: transport)
        try await waitForOutboxState { vm.input == "I will start today." }
        await settleComposerDraft(vm)
        #expect(vm.replyTarget?.sourceMessageID == "a-1")
    }

    @Test @MainActor func `a reply pill in the composer holds a queued message back`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        #expect(await store.enqueueCommand(queuedCommand(id: "queued", text: "queued text")))
        let editor = try await loadedModel(store)
        defer { editor.detachTransport() }
        let messageID = try outboxMessageID(editor, text: "queued text")
        editor.setReplyTarget(messageID: UUID(), text: "b", senderLabel: "Assistant", sourceMessageID: "b-1")
        #expect(!editor.canEditOutboxMessage(messageID))
        editor.clearReplyTarget()
        #expect(editor.canEditOutboxMessage(messageID))
    }

    @Test @MainActor func `edit after canonical proof confirms and leaves the composer alone`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        #expect(await store.enqueueCommand(queuedCommand(id: "landed", text: "landed text")))
        let vm = try await loadedModel(store)
        defer { vm.detachTransport() }
        let messageID = try outboxMessageID(vm, text: "landed text")
        vm.input = "typed"
        await vm.persistComposerDraft()
        store.observeCanonicalMessageIdempotencyKeys(["landed:user"])

        vm.editOutboxMessage(messageID)
        try await waitForOutboxState { vm.outboxState(for: messageID) == nil }
        await settleComposerDraft(vm)

        #expect(vm.input == "typed" && vm.attachments.isEmpty)
        #expect(await store.loadComposerDraft(key: draftKey)?.text == "typed")
        #expect(await store.loadCommands().isEmpty)
    }

    @Test @MainActor func `a row claimed before the edit lands keeps sending`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        #expect(await store.enqueueCommand(queuedCommand(id: "claimed", text: "claimed text")))
        let vm = try await loadedModel(store)
        defer { vm.detachTransport() }
        let messageID = try outboxMessageID(vm, text: "claimed text")
        #expect(vm.canEditOutboxMessage(messageID))
        // Another view model's flush claims the row after this menu was built.
        #expect(await store.claimNextCommand()?.id == "claimed")

        vm.editOutboxMessage(messageID)
        try await waitForOutboxState { vm.outboxState(for: messageID) == .sending }
        await settleComposerDraft(vm)

        #expect(vm.input.isEmpty)
        #expect(await store.loadCommands().map(\.status) == [.sending])
        #expect(await store.loadComposerDraft(key: draftKey) == .empty)
    }

    @Test @MainActor func `a session switch before the edit lands leaves both chats alone`() async throws {
        let (store, databases, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        #expect(await store.enqueueCommand(queuedCommand(
            id: "failed", text: "chat A text", status: .failed, lastError: rejectedError)))
        let vm = try await loadedModel(store, transport: OutboxTestTransport(healthy: true))
        defer { vm.detachTransport() }
        let messageID = try outboxMessageID(vm, text: "chat A text")
        // The move lands only after the other chat has opened.
        let earlierWrite = OutboxTestGate()
        databases.composerDraftWrites.append { await earlierWrite.wait() }

        vm.editOutboxMessage(messageID)
        vm.switchSession(to: "other")
        await vm.bootstrapTask?.value
        vm.errorText = nil
        await earlierWrite.release()
        try await waitForOutboxState { vm.composerDraftKey == "agent:main:other" }
        await settleOutboxMoves(vm)

        #expect(vm.input.isEmpty)
        // The abandoned Edit says nothing in the chat it never reached.
        #expect(vm.errorText == nil)
        #expect(await store.loadComposerDraft(key: "agent:main:other") == .empty)
        #expect(await store.loadComposerDraft(key: draftKey) == .empty)
        #expect(await store.loadCommands().map(\.id) == ["failed"])
    }

    @Test @MainActor func `typing while a restore is on its way keeps the message out of the composer`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update { $0.staleHistoryRows = [canonicalRow("earlier answer")] }
        let vm = try await loadedModel(store, transport: transport)
        defer { vm.detachTransport() }
        #expect(await store.enqueueCommand(rejectedCommand(id: "rejected", text: "rejected text")))
        await presentOutbox(vm)
        await reloadHistory(vm)
        #expect(vm.input.isEmpty)

        // Proof is in; coming on screen starts the restore, and the user types first.
        vm.setComposerPresentationActive(true)
        vm.input = "typed"
        await presentOutbox(vm)

        #expect(vm.input == "typed")
        #expect(vm.composerNotice == nil)
        #expect(await store.loadCommands().map(\.id) == ["rejected"])
    }

    @Test @MainActor func `a restore proved before the draft binds lands when it binds`() async throws {
        let (store, databases, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        #expect(await store.enqueueCommand(rejectedCommand(id: "rejected", text: "rejected text")))
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update { $0.staleHistoryRows = [canonicalRow("earlier answer")] }
        // An earlier draft write holds the draft load, as a slow cold open would.
        let draftWrite = OutboxTestGate()
        databases.composerDraftWrites.append { await draftWrite.wait() }
        let vm = await makeOutboxViewModel(transport: transport, outbox: store)
        defer { vm.detachTransport() }
        vm.load()
        await vm.bootstrapTask?.value
        try await waitForOutboxState { vm.hasRestoredOutboxMessages }
        vm.setComposerPresentationActive(true)
        await vm.refreshHistoryAfterRun(historyRequest: vm.beginHistoryRequest())
        await vm.restoreOutboxMessages(session: vm.currentSessionSnapshot())?.value
        #expect(vm.composerDraftKey == nil && vm.input.isEmpty)

        await draftWrite.release()
        await vm.composerDraftSync.load?.value
        await settleOutboxMoves(vm)

        #expect(vm.input == "rejected text")
    }

    @Test @MainActor func `unconfirmed and branch-parked rows offer no edit`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        #expect(await store.enqueueCommand(queuedCommand(
            id: "unconfirmed",
            text: "unconfirmed text",
            status: .failed,
            lastError: OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError)))
        #expect(await store.enqueueCommand(rejectedCommand(id: "parked", text: "parked text")))
        let vm = try await loadedModel(store)
        defer { vm.detachTransport() }
        #expect(try !vm.canEditOutboxMessage(outboxMessageID(vm, text: "unconfirmed text")))
        #expect(try vm.canEditOutboxMessage(outboxMessageID(vm, text: "parked text")))

        _ = await store.confirmBranchChange(
            .init(sessionKey: "main", agentID: "main"), activeLeafEntryID: "leaf-2", lastError: rejectedError)
        await presentOutbox(vm)

        #expect(try !vm.canEditOutboxMessage(outboxMessageID(vm, text: "parked text")))
    }

    @Test @MainActor func `an edit over the draft budget refuses and keeps the row`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let megabyte = 1_000_000
        #expect(await store.enqueueCommand(queuedCommand(
            id: "big", text: "big text", attachments: [fileAttachment("more.mov", bytes: 15 * megabyte)])))
        let vm = try await loadedModel(store)
        defer { vm.detachTransport() }
        let messageID = try outboxMessageID(vm, text: "big text")
        vm.attachments.append(OpenClawPendingAttachment(
            url: nil,
            data: Data(repeating: 1, count: 30 * megabyte),
            fileName: "big.mov",
            mimeType: "video/quicktime",
            preview: nil))
        await settleComposerDraft(vm)

        vm.editOutboxMessage(messageID)
        try await waitForOutboxState { vm.errorText == "Too large to send: more.mov" }
        await settleComposerDraft(vm)

        #expect(vm.input.isEmpty && vm.attachments.map(\.fileName) == ["big.mov"])
        #expect(vm.outboxState(for: messageID) == .queued)
        #expect(await store.loadCommands().map(\.id) == ["big"])
        #expect(await store.loadComposerDraft(key: draftKey)?.attachments.map(\.attachment.fileName) == ["big.mov"])
    }

    @Test(arguments: GatewayRejection.allCases, [("doomed", false), ("doomed", true), ("/reset doomed", false)])
    @MainActor
    func `a rejected message returns to an idle visible composer`(
        rejection: GatewayRejection,
        message: (text: String, custody: Bool)) async throws
    {
        let (text, custody) = message
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        await transport.state.update {
            $0.supportsInputCustody = custody
            $0.staleHistoryRows = [canonicalRow("earlier answer")]
        }
        let vm = try await loadedModel(store, transport: transport)
        defer { vm.detachTransport() }
        vm.setComposerPresentationActive(true)

        let messageID = try await rejectOnEveryAttempt(text, in: vm, transport: transport, rejection: rejection)
        try await waitForOutboxState { vm.input == text && !vm.messages.contains { $0.id == messageID } }
        await settleComposerDraft(vm)
        let expectedAttempts = custody ? 1 : OpenClawChatViewModel.maxOutboxSendAttempts
        #expect(await transport.state.startedMessages.count == expectedAttempts)

        let notice = try #require(vm.composerNotice)
        if rejection == .errorAck {
            #expect(notice == "Not sent: Run failed to start (error). Your message is back in the composer.")
        }
        #expect(await store.loadCommands().isEmpty)
        #expect(await store.loadComposerDraft(key: draftKey)?.text == text)

        // The next edit retires the notice.
        vm.input += " again"
        #expect(vm.composerNotice == nil)
    }

    @Test(arguments: AutoRestoreBlocker.allCases)
    @MainActor
    func `a rejected message stays put without proof and an idle visible composer`(
        blocker: AutoRestoreBlocker) async throws
    {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        if blocker != .incompletePage {
            await transport.state.update { $0.staleHistoryRows = [canonicalRow("earlier answer")] }
        }
        let vm = try await loadedModel(store, transport: transport)
        defer { vm.detachTransport() }
        if blocker != .offScreen {
            vm.setComposerPresentationActive(true)
        }

        let messageID = try await rejectOnEveryAttempt("doomed", in: vm, transport: transport) {
            if blocker == .composerHasText {
                vm.input = "something else"
            }
        }
        await presentOutbox(vm)

        #expect(vm.input == (blocker == .composerHasText ? "something else" : ""))
        #expect(vm.outboxState(for: messageID)?.isFailed == true)
        #expect(vm.composerNotice == nil)
        #expect(await store.loadCommands().map(\.text) == ["doomed"])
        switch blocker {
        case .offScreen:
            // Coming on screen completes the restore the proof already allowed.
            vm.setComposerPresentationActive(true)
            try await waitForOutboxState { vm.input == "doomed" }
        case .incompletePage:
            // The next complete page is the proof.
            await transport.state.update { $0.staleHistoryRows = [canonicalRow("earlier answer")] }
            await reloadHistory(vm)
            try await waitForOutboxState { vm.input == "doomed" }
        case .composerHasText:
            break
        }
    }

    @Test @MainActor func `history requested before the failure was seen proves nothing`() async throws {
        let (store, databases, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: false)
        await transport.state.update { $0.staleHistoryRows = [canonicalRow("earlier answer")] }
        let vm = try await loadedModel(store, transport: transport)
        defer { vm.detachTransport() }
        vm.setComposerPresentationActive(true)
        #expect(await store.enqueueCommand(queuedCommand(id: "pending", text: "pending text")))
        await presentOutbox(vm)
        // History answers, but this view never flushes: another one owns the send.
        await transport.state.update { $0.healthy = true }
        let earlier = vm.beginHistoryRequest()
        // That send is rejected on its final attempt after this read was requested.
        try await databases.stateQueue.write { db in
            try db.execute(
                sql: "UPDATE outbox_commands SET status = 'failed', retry_count = ?, last_error = ?",
                arguments: [OpenClawChatViewModel.maxOutboxSendAttempts, rejectedError])
        }
        await presentOutbox(vm)

        await reloadHistory(vm, request: earlier)
        #expect(vm.input.isEmpty)

        await reloadHistory(vm)
        try await waitForOutboxState { vm.input == "pending text" }
    }

    @Test @MainActor func `history requested before a connection change proves nothing`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let vm = try await presentedModel(store)
        defer { vm.detachTransport() }
        #expect(await store.enqueueCommand(rejectedCommand(id: "rejected", text: "rejected text")))
        await presentOutbox(vm)
        let beforeReconnect = vm.beginHistoryRequest()
        vm.applyTransportHealth(false)
        vm.applyTransportHealth(true)

        await reloadHistory(vm, request: beforeReconnect)
        #expect(vm.input.isEmpty)

        await reloadHistory(vm)
        try await waitForOutboxState { vm.input == "rejected text" }
    }

    @Test @MainActor func `a turn history already showed is never restored`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update { $0.staleHistoryRows = [canonicalRow("landed", idempotencyKey: "landed:user")] }
        let vm = try await loadedModel(store, transport: transport)
        defer { vm.detachTransport() }
        vm.setComposerPresentationActive(true)
        // A later page scrolled the turn out; the row was written by another view.
        await transport.state.update { $0.staleHistoryRows = [canonicalRow("earlier answer")] }
        #expect(await store.enqueueCommand(rejectedCommand(id: "landed", text: "landed")))
        await presentOutbox(vm)

        await reloadHistory(vm)
        await reloadHistory(vm)

        #expect(vm.input.isEmpty)
        #expect(await store.loadComposerDraft(key: draftKey) == .empty)
    }

    @Test @MainActor func `another agent's rejected row neither restores here nor blocks one that can`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        #expect(await store.enqueueCommand(rejectedCommand(id: "other", text: "other agent text", agentID: "other")))
        #expect(await store.enqueueCommand(rejectedCommand(id: "mine", text: "my text")))
        let vm = try await presentedModel(store)
        defer { vm.detachTransport() }
        let otherID = try outboxMessageID(vm, text: "other agent text")

        await reloadHistory(vm)

        #expect(vm.input == "my text")
        #expect(vm.outboxState(for: otherID)?.isFailed == true)
        #expect(vm.canEditOutboxMessage(otherID))
    }

    @Test @MainActor func `a lagging page that misses a live answer proves nothing`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let vm = try await presentedModel(store)
        defer { vm.detachTransport() }
        #expect(await store.enqueueCommand(rejectedCommand(id: "rejected", text: "rejected text")))
        await presentOutbox(vm)
        // A live answer arrives after the failed bubble; the next page predates it.
        vm.replaceMessages(vm.messages + [OpenClawChatMessage(
            role: "assistant",
            content: [OpenClawChatMessageContent(type: "text", text: "live answer")],
            timestamp: Date().timeIntervalSince1970 * 1000)])

        await reloadHistory(vm)

        #expect(vm.input.isEmpty)
        #expect(await store.loadComposerDraft(key: draftKey) == .empty)
    }

    @Test(arguments: [false, true]) @MainActor
    func `a paginated history refresh keeps a rejected message out of the reopened draft`(
        distantReceipt: Bool) async throws
    {
        let (store, databases, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { key, cursor in
            switch cursor {
            case nil:
                return OpenClawChatHistoryPayload(
                    sessionKey: key, sessionId: "session",
                    messages: [canonicalRow("already delivered", idempotencyKey: "another:user")], thinkingLevel: nil,
                    deltaCursor: "tip", olderCursor: "middle", hasMore: true)
            case "middle":
                return OpenClawChatHistoryPayload(
                    sessionKey: key, sessionId: "session", messages: [canonicalRow("middle")], thinkingLevel: nil,
                    olderCursor: "older", hasMore: true)
            case "older" where distantReceipt:
                return OpenClawChatHistoryPayload(
                    sessionKey: key, sessionId: "session", messages: [canonicalRow("older")], thinkingLevel: nil,
                    olderCursor: "last", hasMore: true)
            case "older", "last":
                return OpenClawChatHistoryPayload(
                    sessionKey: key, sessionId: "session",
                    messages: [canonicalRow("already delivered", idempotencyKey: "landed:user")],
                    thinkingLevel: nil, hasMore: false)
            case "tip":
                return OpenClawChatHistoryPayload(
                    sessionKey: key, sessionId: "session", messages: [], thinkingLevel: nil,
                    kind: "delta", deltaCursor: "tip")
            default:
                throw URLError(.badServerResponse)
            }
        })
        let vm = OpenClawChatViewModel(
            sessionKey: "main", transport: transport, activeAgentId: "main",
            sessionRoutingContract: "per-sender|main|main", outbox: store)
        await settleComposerDraft(vm)
        #expect(await store.enqueueCommand(rejectedCommand(id: "landed", text: "already delivered")))
        await presentOutbox(vm)
        let messageID = try outboxMessageID(vm, text: "already delivered")
        vm.setComposerPresentationActive(true)

        await reloadHistory(vm)
        await presentOutbox(vm)
        // A concurrent restore can publish the receipt page before it finishes confirming the outbox row.
        _ = await vm.olderHistoryLoad?.task.value
        if distantReceipt {
            // Restoring the outbox again must not consume another page or clear the failure.
            await presentOutbox(vm)
            #expect(vm.historyOlderCursor == "last")
            #expect(vm.outboxState(for: messageID)?.isFailed == true)
            #expect(await store.loadCommands().map(\.id) == ["landed"])
            #expect(await vm.loadOlderHistory())
        }
        #expect(vm.input.isEmpty && vm.composerNotice == nil)
        #expect(vm.messages.compactMap(\.idempotencyKey) == ["landed:user", "another:user"])
        #expect(vm.messages.filter { $0.idempotencyKey == "landed:user" }.map(\.id) == [messageID])
        #expect(vm.messages.first?.id == messageID)
        #expect(vm.outboxState(for: messageID) == nil)
        #expect(await store.loadCommands().isEmpty)
        // A later delta must not resurrect the rejected draft.
        await reloadHistory(vm)
        #expect(vm.input.isEmpty && vm.composerNotice == nil)

        vm.detachTransport()
        await settleComposerDraft(vm)
        try databases.close()
        let reopened = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? reopened.close() }
        let reopenedStore = reopened.store(gatewayID: store.gatewayID)
        let restored = try await loadedModel(reopenedStore)
        defer { restored.detachTransport() }
        #expect(restored.input.isEmpty)
        #expect(await reopenedStore.loadComposerDraft(key: draftKey) == .empty)
    }

    @Test(arguments: [false, true])
    @MainActor
    func `an empty delta proves absence unless an earlier page showed the turn`(earlierShowed: Bool) async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        let transport = OutboxTestTransport(healthy: true)
        let rows = earlierShowed
            ? [canonicalRow("earlier answer"), canonicalRow("landed", idempotencyKey: "landed:user")]
            : [canonicalRow("earlier answer")]
        await transport.state.update {
            $0.staleHistoryRows = rows
            $0.historyDeltaCursor = "tip"
        }
        let vm = try await loadedModel(store, transport: transport)
        defer { vm.detachTransport() }
        vm.setComposerPresentationActive(true)
        #expect(await store.enqueueCommand(rejectedCommand(id: "landed", text: "landed text")))
        await presentOutbox(vm)

        // The next read is a delta at the same tip.
        await reloadHistory(vm)

        #expect(vm.input == (earlierShowed ? "" : "landed text"))
    }

    @Test @MainActor func `an expired message that never left the device returns to the composer`() async throws {
        let (store, _, databaseDirectory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: databaseDirectory) }
        #expect(await store.enqueueCommand(queuedCommand(
            id: "stale",
            text: "stale text",
            createdAt: Date().timeIntervalSince1970 - OpenClawChatSQLiteTranscriptCache.outboxCommandMaxAge - 60)))
        let vm = try await presentedModel(store)
        defer { vm.detachTransport() }

        await reloadHistory(vm)
        try await waitForOutboxState { vm.input == "stale text" }

        #expect(vm.composerNotice == "Not sent: Queued for more than 48 hours. Your message is back in the composer.")
        #expect(await store.loadCommands().isEmpty)
    }
}
