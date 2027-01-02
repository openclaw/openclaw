import Foundation
import OpenClawChatUI
import OpenClawKit

/// Three recovery sources represent the same gateway-owned approval readback.
/// Preserve their source so cached cards, migration rows, and held Watch actions
/// share one classifier without losing source-specific cleanup.
enum WatchApprovalReadbackCandidate<Prompt, PersistedReadback> {
    case cached(Prompt)
    case persisted(PersistedReadback)
    case held(WatchExecApprovalSnapshotRequestItem)
}

/// This reader is used only by the named journal data migration, never for runtime replay.
enum WatchMessageLegacyDefaults {
    private static let queueKey = "watch.chat.command.queue.v1"
    private static let metadataKey = "watch.message.outbox.metadata.v1"

    private struct Queued: Decodable {
        let gatewayStableID: String
        let event: WatchAppCommandEvent
    }

    private struct Metadata: Decodable {
        let recentMessageIDs: [String]
    }

    struct Snapshot {
        let legacyImport: OpenClawWatchMessageLegacyImport
        let queueData: Data?
        fileprivate let metadataData: Data?
    }

    private static func data(_ key: String, defaults: UserDefaults) throws -> Data? {
        guard let value = defaults.object(forKey: key) else { return nil }
        guard let data = value as? Data else { throw WatchMessagingError.admissionUnavailable }
        return data
    }

    static func prepare(_ defaults: UserDefaults) throws -> Snapshot {
        let queueData = try self.data(self.queueKey, defaults: defaults)
        let metadataData = try self.data(self.metadataKey, defaults: defaults)
        let queued = try queueData.map { try JSONDecoder().decode([Queued].self, from: $0) } ?? []
        let metadata = try metadataData.map { try JSONDecoder().decode(Metadata.self, from: $0) }
        let legacyImport = OpenClawWatchMessageLegacyImport(
            messages: queued.map {
                .init(
                    id: $0.event.commandId,
                    gatewayStableID: GatewayStableIdentifier.exact($0.gatewayStableID),
                    text: $0.event.text ?? "",
                    submittedAtMs: $0.event.sentAtMs)
            },
            recentMessageIDs: metadata?.recentMessageIDs ?? [])
        return Snapshot(legacyImport: legacyImport, queueData: queueData, metadataData: metadataData)
    }

    static func finish(_ snapshot: Snapshot, defaults: UserDefaults) throws -> Bool {
        let queueData = try self.data(self.queueKey, defaults: defaults)
        let metadataData = try self.data(self.metadataKey, defaults: defaults)
        guard queueData == snapshot.queueData, metadataData == snapshot.metadataData
        else { return false }
        let ids = snapshot.legacyImport.recentMessageIDs
        let cleaned: Data? = if ids.isEmpty {
            nil
        } else {
            try JSONSerialization.data(
                withJSONObject: ["recentMessageIDs": ids, "promptRoutes": []],
                options: .sortedKeys)
        }
        if queueData != nil { defaults.removeObject(forKey: self.queueKey) }
        if metadataData != cleaned { defaults.set(cleaned, forKey: self.metadataKey) }
        return true
    }

    static var hasQueuedMessages: Bool {
        UserDefaults.standard.object(forKey: self.queueKey) != nil
    }

    static func removeAll(_ defaults: UserDefaults) {
        defaults.removeObject(forKey: self.queueKey)
        defaults.removeObject(forKey: self.metadataKey)
    }
}

@MainActor
final class WatchReplyCoordinator {
    private struct CommandKey: Hashable {
        let context: OpenClawWatchChatDeliveryContext
        let id: ExactOpaqueIdentifierKey
    }

    private struct ReceiptKey: Hashable {
        let command: CommandKey
        let receiptID: ExactOpaqueIdentifierKey?
    }

    private let journal: OpenClawWatchMessageJournal
    private let gateway: GatewayNodeSession
    private let messaging: any WatchMessagingServicing
    private let reportStorageWarning: @MainActor (String?) -> Void
    private let chatChanged: @MainActor (OpenClawWatchChatDeliveryContext) -> Void
    private var tasks: [CommandKey: Task<Void, Never>] = [:]
    private var pendingResumes: Set<CommandKey> = []
    private var receiptTasks: [ReceiptKey: Task<Void, Never>] = [:]
    private var pendingReceiptResumes: Set<ReceiptKey> = []
    private var retryAttempts: [CommandKey: Int] = [:]
    private var stopped = false

    init(
        journal: OpenClawWatchMessageJournal,
        gateway: GatewayNodeSession,
        messaging: any WatchMessagingServicing,
        reportStorageWarning: @escaping @MainActor (String?) -> Void,
        chatChanged: @escaping @MainActor (OpenClawWatchChatDeliveryContext) -> Void)
    {
        self.journal = journal
        self.gateway = gateway
        self.messaging = messaging
        self.reportStorageWarning = reportStorageWarning
        self.chatChanged = chatChanged
    }

    @discardableResult
    func admit(
        _ command: OpenClawWatchChatDeliveryCommand,
        destination: OpenClawWatchMessageReceiptDestination = .watch) async throws -> OpenClawWatchMessageEntry
    {
        guard !self.stopped else { throw WatchMessagingError.admissionUnavailable }
        try await self.journal.recoverInterruptedWork(nowMs: WatchMessagingPayloadCodec.nowMs())
        guard !self.stopped, !Task.isCancelled else { throw CancellationError() }
        let entry = try await self.journal.admit(
            command, nowMs: WatchMessagingPayloadCodec.nowMs(), destination: destination)
        guard !self.stopped else { throw CancellationError() }
        self.updateStorageWarning(nil)
        // Neither transport nor provider work belongs to the application's admission ACK.
        self.sendReceipt(entry)
        self.start(entry)
        return entry
    }

    func acknowledge(_ acknowledgment: OpenClawWatchChatDeliveryReceiptAck) async throws {
        guard !self.stopped else { throw WatchMessagingError.admissionUnavailable }
        let result = try await self.journal.acknowledge(acknowledgment)
        guard result == .applied else {
            throw OpenClawWatchChatDeliveryError(code: "receipt_mismatch", message: "Watch receipt was not accepted.")
        }
        self.updateStorageWarning(nil)
    }

    func resume(gatewayStableID: String?, resetRetryBudget: Bool = false) async {
        guard !self.stopped else { return }
        if resetRetryBudget { self.retryAttempts.removeAll() }
        do {
            try await self.journal.recoverInterruptedWork(nowMs: WatchMessagingPayloadCodec.nowMs())
            let snapshot = try await self.journal.recoverySnapshot()
            self.sendPendingReceipts(snapshot.pendingReceipts)
            for entry in snapshot.entries {
                guard let command = entry.command else { continue }
                // Acceptance already completes quick replies; recovery must not wait for a live Gateway.
                let acceptedReply = entry.phase == .accepted && command.kind == .quickReply
                let selectedGateway = gatewayStableID.map {
                    command.context.gatewayStableID.utf8.elementsEqual($0.utf8)
                } ?? false
                if acceptedReply || selectedGateway { self.start(entry) }
            }
        } catch {
            self.storageFailed()
        }
    }

    func stop() {
        self.stopped = true
        self.pendingResumes.removeAll()
        self.pendingReceiptResumes.removeAll()
        for task in self.tasks.values {
            task.cancel()
        }
        for task in self.receiptTasks.values {
            task.cancel()
        }
    }

    func stopAndWait() async {
        self.stop()
        for task in Array(self.tasks.values) + Array(self.receiptTasks.values) {
            await task.value
        }
    }

    func retire(gatewayStableID: String) {
        for (key, task) in self.tasks where key.context.gatewayStableID.utf8.elementsEqual(gatewayStableID.utf8) {
            self.pendingResumes.remove(key)
            task.cancel()
        }
        for (key, task) in self.receiptTasks
            where key.command.context.gatewayStableID.utf8.elementsEqual(gatewayStableID.utf8)
        {
            self.pendingReceiptResumes.remove(key)
            task.cancel()
        }
    }

    private func start(_ entry: OpenClawWatchMessageEntry) {
        guard [.queued, .sending, .accepted].contains(entry.phase), let command = entry.command else { return }
        self.start(CommandKey(context: command.context, id: ExactOpaqueIdentifierKey(command.commandId)))
    }

    private func start(_ key: CommandKey) {
        guard !self.stopped else { return }
        guard self.tasks[key] == nil else {
            self.pendingResumes.insert(key)
            return
        }
        // Each bounded journal row owns its task; a slow reply must not block a fresh quick reply.
        self.tasks[key] = Task { [weak self] in
            guard let self else { return }
            defer {
                self.tasks[key] = nil
                // A reconnect may arrive before the old route observer unwinds.
                // A fresh task also survives cancellation of a subsequently restored owner.
                if self.pendingResumes.remove(key) != nil { self.start(key) }
            }
            do {
                while !self.stopped, !Task.isCancelled {
                    guard let current = try await self.journal.resumableEntry(
                        id: key.id.rawValue, context: key.context),
                        !self.stopped, !Task.isCancelled, await self.process(current)
                    else { return }
                    let attempt = (self.retryAttempts[key] ?? 0) + 1
                    self.retryAttempts[key] = attempt
                    guard attempt <= 3 else {
                        if let last = try await self.journal.resumableEntry(id: key.id.rawValue, context: key.context),
                           last.phase == .sending
                        { await self.finish(last, outcome: Self.unconfirmedDelivery) }
                        return
                    }
                    try? await Task.sleep(for: .milliseconds(500 * (1 << (attempt - 1))))
                }
            } catch {
                if !self.stopped, !Task.isCancelled { self.storageFailed() }
            }
        }
    }

    private func process(_ entry: OpenClawWatchMessageEntry) async -> Bool {
        guard let command = entry.command, let owner = entry.owner, !Task.isCancelled else { return false }
        let transport = IOSGatewayChatTransport(
            gateway: self.gateway,
            globalAgentId: command.context.agentId,
            outboxGatewayID: command.context.gatewayStableID)
        if entry.phase == .accepted {
            await self.observe(entry, transport: transport)
            return false
        }
        let lease: OpenClawChatTransportRouteLease
        switch await transport.acquireOutboxRouteLease() {
        case let .available(available): lease = available
        case let .unavailable(reason, _):
            if reason != nil, entry.phase == .sending {
                await self.finish(entry, outcome: Self.unconfirmedDelivery)
            }
            return false
        }
        do {
            guard !Task.isCancelled else { return false }
            let isResend = entry.phase == .sending
            let canResend = lease.supportsInputCustody && command.canSendAgain
            guard canResend || !isResend else {
                await self.finish(entry, outcome: Self.unconfirmedDelivery)
                return false
            }
            guard let claim = try await self.journal.claim(
                command, resending: isResend ? entry : nil, nowMs: WatchMessagingPayloadCodec.nowMs())
            else {
                try await self.sendPendingReceipts()
                return false
            }
            guard lease.sessionRoutingContract.map({ $0 == command.context.sessionRoutingContract }) != false else {
                await self.finish(claim, outcome: isResend ? Self.unconfirmedDelivery : Self.routingChanged)
                return false
            }
            let response: OpenClawChatSendResponse
            do {
                response = try await lease.sendMessage(
                    sessionKey: command.context.deliverySessionKey,
                    target: OpenClawChatSendTarget(
                        agentID: command.context.agentId,
                        expectedSessionRoutingContract: command.context.sessionRoutingContract,
                        expectedSessionSettings: nil),
                    message: command.text,
                    // The canonical request encoder omits an empty override for free-form chat.
                    thinking: NodeAppModel.watchThinkingOverride(for: command.kind) ?? "",
                    idempotencyKey: command.commandId,
                    attachments: [])
            } catch OpenClawChatTransportSendError.notDispatched where !isResend {
                return try await self.journal.releaseNotDispatched(claim) == .applied
            } catch let error as GatewayResponseError
                where error.detailsReason == OpenClawChatSessionRoutingContract.changedErrorReason
            {
                await self.finish(claim, outcome: isResend ? Self.unconfirmedDelivery : Self.routingChanged)
                return false
            } catch where canResend && (error as? GatewayResponseError).map { $0.retryable == true } != false {
                return true
            } catch {
                await self.finish(claim, outcome: Self.unconfirmedDelivery)
                return false
            }
            guard response.runId.utf8.elementsEqual(command.commandId.utf8),
                  ["started", "in_flight", "accepted", "completed", "ok"].contains(response.status)
            else {
                await self.finish(claim, outcome: .uncertain(
                    message: String(
                        localized: "The Gateway returned an unexpected delivery result. Check Chat on iPhone.")))
                return false
            }
            guard try await self.journal.recordAccepted(claim, runID: response.runId) == .applied,
                  let accepted = try await self.journal.accepted(owner: owner).first(where: {
                      $0.id == entry.id && $0.attemptVersion == claim.attemptVersion
                  })
            else { return false }
            if command.kind == .chat { self.chatChanged(command.context) }
            await self.observe(accepted, transport: transport)
        } catch {
            self.storageFailed()
        }
        return false
    }

    private static var routingChanged: OpenClawWatchChatDeliveryOutcome {
        .failed(
            code: "routing_changed",
            message: String(localized: "The Gateway delivery target changed. Review this message on iPhone."))
    }

    private static var unconfirmedDelivery: OpenClawWatchChatDeliveryOutcome {
        .uncertain(message: String(
            localized: "Delivery could not be confirmed. Check Chat on iPhone before sending again."))
    }

    private func observe(_ entry: OpenClawWatchMessageEntry, transport: IOSGatewayChatTransport) async {
        guard let command = entry.command, let runID = entry.acceptedRunID else { return }
        // Persisted acceptance completes quick replies, including recovery without assistant history.
        if command.kind == .quickReply {
            await self.finish(entry, outcome: .forwarded)
            return
        }
        guard let route = await self.gateway.currentRoute(ifGatewayID: command.context.gatewayStableID) else { return }
        func canObserve() async -> Bool {
            guard !self.stopped, !Task.isCancelled, command.expiresAtMs > WatchMessagingPayloadCodec.nowMs()
            else { return false }
            return await self.gateway.currentRoute() == route
        }
        var inputRunIDs: [String]? = [runID]
        while await canObserve() {
            let deadline = Date().addingTimeInterval(75)
            let result = await transport.waitForRunResult(
                runId: runID,
                timeoutMs: 60000,
                ifCurrentRoute: route)
            guard await canObserve() else { return }
            if let side = result?.sideReply(for: runID) {
                let text = OpenClawWatchChatDeliveryCodec.boundedReplyText(side.text)
                await self.finish(
                    entry,
                    outcome: side.isError
                        ? .failed(code: "gateway_run_failed", message: text)
                        : .reply(text: text),
                    isSideAnswer: !side.isError)
                return
            }
            let observation = result?.observation
            if case let .terminal(.failed(message)) = observation {
                await self.finish(entry, outcome: .failed(
                    code: "gateway_run_failed",
                    message: OpenClawWatchChatDeliveryCodec.boundedReplyText(message)))
                return
            }
            repeat {
                do {
                    let history = try await transport.requestHistory(
                        sessionKey: command.context.deliverySessionKey,
                        agentID: command.context.agentId,
                        inputRunIDs: inputRunIDs,
                        ifCurrentRoute: route)
                    if let text = OpenClawChatHistoryPresentation.replyText(
                        from: history.messages ?? [],
                        runID: runID,
                        inputConsumptions: history.inputConsumptions)
                    {
                        await self.finish(
                            entry,
                            outcome: .reply(text: OpenClawWatchChatDeliveryCodec.boundedReplyText(text)))
                        return
                    }
                } catch is CancellationError {
                    // Route invalidation must release a pending reconnect without the history retry delay.
                    return
                } catch {
                    if inputRunIDs != nil, IOSGatewayChatTransport.isUnsupportedHistoryInputRunIDsError(error) {
                        inputRunIDs = nil
                        continue
                    }
                }
                if observation != .checkAgain, Date() >= deadline { return }
                try? await Task.sleep(for: .seconds(1))
                if observation == .checkAgain { break }
            } while await canObserve()
        }
    }

    private func finish(
        _ entry: OpenClawWatchMessageEntry,
        outcome: OpenClawWatchChatDeliveryOutcome,
        isSideAnswer: Bool = false) async
    {
        do {
            guard try await self.journal.recordTerminal(
                entry,
                outcome: outcome,
                isSideAnswer: isSideAnswer,
                nowMs: WatchMessagingPayloadCodec.nowMs()) == .applied
            else {
                return
            }
            try await self.sendPendingReceipts()
            if let context = entry.command?.context { self.chatChanged(context) }
        } catch {
            self.storageFailed()
        }
    }

    private func sendPendingReceipts() async throws {
        try await self.sendPendingReceipts(self.journal.pendingReceipts())
    }

    private func sendPendingReceipts(_ entries: [OpenClawWatchMessageEntry]) {
        self.updateStorageWarning(nil)
        for entry in entries {
            self.sendReceipt(entry)
        }
    }

    private func sendReceipt(_ entry: OpenClawWatchMessageEntry) {
        guard !self.stopped, entry.destination == .watch, let receipt = entry.receipt else {
            return
        }
        let key = ReceiptKey(
            command: CommandKey(context: receipt.context, id: ExactOpaqueIdentifierKey(receipt.commandId)),
            receiptID: receipt.terminal.map { ExactOpaqueIdentifierKey($0.receiptId) })
        guard self.receiptTasks[key] == nil else {
            self.pendingReceiptResumes.insert(key)
            return
        }
        self.receiptTasks[key] = Task { [weak self] in
            guard let self else { return }
            defer {
                self.receiptTasks[key] = nil
                // Reachability can recover before a failed or retired transfer unwinds.
                // Only a recorded new wake starts another attempt, with the same journal fences.
                if self.pendingReceiptResumes.remove(key) != nil { self.sendReceipt(entry) }
            }
            guard !self.stopped, !Task.isCancelled else { return }
            do {
                guard let owner = entry.owner,
                      try await self.journal.route(gatewayStableID: owner.gatewayStableID)?.owner == owner,
                      let current = try await self.journal.entries(owner: owner).first(where: {
                          $0.id == entry.id
                      }), current.receipt == receipt,
                      (current.expiresAtMs ?? 0) > WatchMessagingPayloadCodec.nowMs(), !Task.isCancelled, !self.stopped
                else { return }
                self.updateStorageWarning(nil)
            } catch {
                self.storageFailed()
                return
            }
            do {
                // A successful WC transfer does not retire the committed application receipt.
                _ = try await self.messaging.sendChatDeliveryReceipt(receipt)
            } catch {
                GatewayDiagnostics.log("watch chat receipt retained for retry")
            }
        }
    }

    private func storageFailed() {
        GatewayDiagnostics.log("watch chat journal operation failed")
        self.updateStorageWarning(
            String(localized: "Watch delivery could not be saved. Open Apple Watch settings to review it."))
    }

    private func updateStorageWarning(_ message: String?) {
        guard !self.stopped, !Task.isCancelled else { return }
        self.reportStorageWarning(message)
    }
}
