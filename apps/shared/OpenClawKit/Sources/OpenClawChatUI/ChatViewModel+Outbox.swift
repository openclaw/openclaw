import Foundation
import OpenClawKit
import OSLog

private let outboxLogger = Logger(subsystem: "ai.openclaw", category: "OpenClawChatOutbox")

extension OpenClawChatTransportRouteLease {
    fileprivate func hasTextOrPhotoCustody(for command: OpenClawChatOutboxCommand) -> Bool {
        self.supportsInputCustody && command.attachments.allSatisfy { $0.mimeType.lowercased().hasPrefix("image/") }
    }

    fileprivate func savesOnArrival(_ command: OpenClawChatOutboxCommand) -> Bool {
        self.hasTextOrPhotoCustody(for: command) && !["/", "!"].contains(where: command.text.hasPrefix) &&
            !command.deliverySessionKey.contains(":acp:") &&
            [nil, OpenClawChatSessionSettingsPatch()].contains(command.newChatSettings)
    }
}

/// Display state for a transcript row backed by a durable outbox command.
public enum OpenClawChatOutboxMessageState: Equatable, Sendable {
    case queued
    case sending
    case confirming
    case failed(reason: String?)

    public var isFailed: Bool {
        if case .failed = self { return true }
        return false
    }

    var preventsDeletion: Bool {
        self == .sending || self == .confirming
    }
}

/// Outcome of holding a background wake open for the outbox.
public enum OpenClawChatOutboxWakeDrain: String, Sendable {
    /// Nothing was waiting to be sent.
    case idle
    /// No waiting row is still queued or sending, and none failed; some may still await history confirmation.
    case delivered
    /// A waiting row now needs the user's retry or delete.
    case failed
    /// Rows are still waiting at the deadline, for example during retry backoff.
    case pending
    /// The Gateway route did not come up in time.
    case noRoute = "no_route"
}

/// Durable offline command outbox. Sends made while the gateway is unhealthy
/// are persisted in installation-wide client state and flushed
/// strictly in createdAt order when health recovers. A gateway ACK only moves
/// a row to awaiting-confirmation; canonical history owns durable completion.
extension OpenClawChatViewModel {
    private static let branchChangedError = "Session branch changed; review and retry this message."
    private static let activeLeafChangedReason = "active-leaf-changed"

    static func isRetryableAdmissionRejection(_ error: Error) -> Bool {
        guard let response = error as? GatewayResponseError else { return false }
        return response.isRetryableStartupAdmissionRefusal ||
            (response.code == "UNAVAILABLE" && response.detailsReason == "gateway-restarting" &&
                response.details["retryable"]?.boolValue == true)
    }

    private static func isFinalRefusal(_ error: Error) -> Bool {
        (error as? GatewayResponseError).map { $0.retryable != true } ?? false
    }

    /// True when this view model owns a gateway-scoped durable text outbox.
    public var supportsOfflineTextOutbox: Bool {
        self.outbox != nil
    }

    struct OutboxDeliveryTarget: Hashable {
        let presentationSessionKey: String
        let deliverySessionKey: String
        let agentID: String?
    }

    private enum OutboxFlushDisposition {
        case continueFlush
        case continueAndReconcile(OutboxDeliveryTarget)
        case stop
        case stopAndReconcile(OutboxDeliveryTarget)
    }

    /// The failed version a retry or restore must still match, its delivery
    /// target, and the last history request issued before this view saw it.
    struct OutboxFailure {
        let version: OpenClawChatOutboxRetryExpectation
        let agentID: String?
        let deliverySessionKey: String
        let historyFloor: UInt64
        /// The store refused to restore this version; it waits for Edit. A
        /// `.draftFull` refusal stays until the session is shown again, even if
        /// other drafts free budget sooner; accepted, since Edit stays offered.
        var restoreRefused = false
    }

    /// What an auto-restore needs beyond the failed row.
    struct OutboxRestoreEvidence {
        /// History requests issued before the last connection change cannot
        /// prove a failed row never landed.
        var connectionHistoryFloor: UInt64 = 0
        /// Newest live (not cached) history request applied to the visible session.
        var latestLiveHistoryRequestID: UInt64 = 0
        /// Newest history request shown in the open chat, complete or not.
        var latestAppliedHistoryRequestID: UInt64 = 0
        /// Entries the Gateway returned for the open chat, without rows this view kept on its own.
        var confirmedEntryIDs: Set<String> = []
        /// Shared across outbox refreshes until the person opens another chat.
        var olderHistoryLoads = 0
        /// Reported by the presenting view: on screen, unobscured, and the app active.
        var isComposerPresentationActive = false
    }

    public func outboxState(for messageID: UUID) -> OpenClawChatOutboxMessageState? {
        self.outboxStatesByMessageID[messageID]
    }

    public func outboxQueueMode(for messageID: UUID) -> OpenClawChatQueueMode? {
        self.outboxSendContextByMessageID[messageID]?.mode
    }

    static func activeBranchLeafEntryID(in branches: [OpenClawChatSessionBranch]) -> String? {
        let active = branches.filter(\.active)
        guard active.count == 1 else { return nil }
        let leaf = active[0].leafEntryId.trimmingCharacters(in: .whitespacesAndNewlines)
        return leaf.isEmpty ? nil : leaf
    }

    /// Marks a sessions.branches.list rejection decided from the hello method
    /// catalog, without a network call. Released 2026.7.x gateways authorize
    /// before dispatch and reject unknown methods with "missing scope:
    /// operator.admin" — an error that never names the method, so text
    /// matching alone can never detect them.
    struct BranchListingUnadvertisedError: Error {}

    static func branchListingIsUnsupported(_ error: Error) -> Bool {
        if error is BranchListingUnadvertisedError { return true }
        // GatewayResponseError bridges through errorDescription, which always
        // prefixes the method name; the qualifier words decide. A genuine scope
        // denial ("missing scope: ...") matches none, keeping queued work parked.
        let message = (error as NSError).localizedDescription.lowercased()
        return message.contains("sessions.branches.list") &&
            (message.contains("not supported") || message.contains("unsupported") ||
                message.contains("unimplemented") || message.contains("unknown method"))
    }

    /// Single dispatch point for sessions.branches.list: the hello catalog is
    /// consulted first so paired clients never poll gateways that predate the
    /// method (see BranchListingUnadvertisedError); nil catalog still calls.
    func requestSessionBranchListing(
        sessionKey: String,
        agentID: String?) async throws -> OpenClawChatSessionBranchesResponse
    {
        if await self.transport.gatewayAdvertisesMethod("sessions.branches.list") == false {
            throw Self.BranchListingUnadvertisedError()
        }
        return try await self.transport.listSessionBranches(sessionKey: sessionKey, agentID: agentID)
    }

    func outboxBranchScope(for session: SessionSnapshot) -> OpenClawChatOutboxScope? {
        let agentID = self.outboxAgentID(for: session)
        guard !self.outboxRequiresAgentID(for: session) || agentID != nil else { return nil }
        return OpenClawChatOutboxScope(sessionKey: session.key, agentID: agentID)
    }

    private static func outboxBranchScope(for command: OpenClawChatOutboxCommand) -> OpenClawChatOutboxScope {
        OpenClawChatOutboxScope(sessionKey: command.sessionKey, agentID: command.agentID)
    }

    var hasPendingOutboxCommandsForCurrentSession: Bool {
        self
            .outbox != nil &&
            (!self.hasRestoredOutboxMessages || self.outboxStatesByMessageID.values.contains { !$0.isFailed })
    }

    var hasUnresolvedOutboxCommandsForCurrentSession: Bool {
        self.outbox != nil && (!self.hasRestoredOutboxMessages || !self.outboxStatesByMessageID.isEmpty)
    }

    func beginOutboxSessionMutation(_ session: SessionSnapshot) async -> Bool {
        guard let outbox, let scope = self.outboxBranchScope(for: session) else { return self.outbox == nil }
        await self.pendingCacheWriteTask?.value
        return await outbox.beginBranchSwitch(scope)
    }

    func cancelOutboxSessionMutation(_ session: SessionSnapshot) async {
        guard let outbox, let scope = self.outboxBranchScope(for: session) else { return }
        _ = await outbox.cancelBranchSwitch(scope)
    }

    func recoverOutboxAfterSessionMutationRefreshFailure(
        _ session: SessionSnapshot,
        branchingUnsupported: Bool) async
    {
        self.pauseOutboxBranchScope(session)
        if let outbox = self.outbox, let scope = self.outboxBranchScope(for: session) {
            _ = await outbox.demoteBranchSwitchToReconcile(scope)
        }
        if branchingUnsupported {
            self.allowOutboxReplayWithoutBranching(session)
        } else {
            self.reconcilePendingOutboxBranchScopes()
        }
    }

    func confirmOutboxBranchChange(_ session: SessionSnapshot, activeLeafEntryID: String) async -> Bool {
        guard let scope = self.outboxBranchScope(for: session) else { return self.outbox == nil }
        return await self.confirmOutboxBranchChange(in: scope, activeLeafEntryID: activeLeafEntryID)
    }

    private func confirmOutboxBranchChange(
        in scope: OpenClawChatOutboxScope,
        activeLeafEntryID: String) async -> Bool
    {
        guard let outbox else { return true }
        self.reconciledOutboxBranchScopes.remove(scope)
        await self.pendingCacheWriteTask?.value
        guard let commands = await outbox.confirmBranchChange(
            scope,
            activeLeafEntryID: activeLeafEntryID,
            lastError: Self.branchChangedError)
        else { return false }
        self.reconciledOutboxBranchScopes.insert(scope)
        let session = self.currentSessionSnapshot()
        guard self.outboxBranchScope(for: session) == scope else { return true }
        self.presentOutboxCommands(commands.filter { self.commandMatchesTarget($0, session: session) })
        return true
    }

    /// After the Gateway refuses the last read entry, holds the rest of this chat's queue and
    /// points Try Again at the chat as it is now.
    private func adoptChangedBranch(
        _ scope: OpenClawChatOutboxScope,
        deliverySessionKey: String,
        agentID: String?) async -> Bool
    {
        guard let response = try? await self.requestSessionBranchListing(
            sessionKey: deliverySessionKey,
            agentID: agentID)
        else { return false }
        if let activeLeaf = Self.activeBranchLeafEntryID(in: response.branches) {
            return await self.confirmOutboxBranchChange(in: scope, activeLeafEntryID: activeLeaf)
        }
        return await self.reconcileOutboxBranchScope(
            scope, branches: response.branches, previousState: self.outbox?.branchState(for: scope))
    }

    func pauseOutboxBranchScope(_ session: SessionSnapshot) {
        guard let scope = self.outboxBranchScope(for: session) else { return }
        self.reconciledOutboxBranchScopes.remove(scope)
    }

    func captureOutboxBranchState(for session: SessionSnapshot) async -> OpenClawChatOutboxBranchState? {
        guard let outbox, let scope = self.outboxBranchScope(for: session) else { return nil }
        await self.pendingCacheWriteTask?.value
        return await self.outboxBranchState(for: scope, in: outbox)
    }

    /// Earlier versions could save a transcript without its last entry while a message waited.
    private func outboxBranchState(
        for scope: OpenClawChatOutboxScope,
        in outbox: any OpenClawChatCommandOutbox) async -> OpenClawChatOutboxBranchState?
    {
        guard var state = await outbox.branchState(for: scope) else { return nil }
        guard state.hadPendingCommands, state.switchPendingSince == nil, let transcriptCache else { return state }
        let saved = await transcriptCache.loadTranscript(
            sessionKey: scope.sessionKey,
            agentID: Self.transcriptCacheAgentID(sessionKey: scope.sessionKey, agentID: scope.agentID))
        if let id = state.lastActiveLeafEntryID {
            guard let note = saved.lastIndex(where: { $0.transcriptMessageID == id }),
                  saved[note].branchEntryID == nil else { return state }
            if let original = Self.transcriptLeafEntryID(in: saved[..<note]) {
                state.lastActiveLeafEntryID = original
                return state
            }
        } else if let tip = Self.transcriptLeafEntryID(in: saved) {
            guard await outbox.updateLastActiveLeafEntryID(tip, expectedEpoch: state.epoch, for: scope) else {
                return state
            }
            return await outbox.branchState(for: scope)
        }
        guard saved.contains(where: { $0.sourceMetadata?.importedFrom != nil }) else { return state }
        guard await outbox.parkQueuedCommands(in: scope, lastError: Self.branchChangedError) else { return nil }
        return await outbox.branchState(for: scope)
    }

    private func waitForBootstrapOutboxBranchCapture(for session: SessionSnapshot) async {
        guard let capture = self.bootstrapOutboxBranchStateCapture, capture.session == session else { return }
        _ = await capture.task.value
    }

    func observeOutboxTranscriptTip(_ message: OpenClawChatMessage, session: SessionSnapshot) {
        guard let outbox, let scope = self.outboxBranchScope(for: session),
              let tip = message.branchEntryID
        else { return }
        self.outboxRestoreEvidence.confirmedEntryIDs.insert(tip)
        let state = Task { await outbox.branchState(for: scope) }
        let previous = self.pendingCacheWriteTask
        self.pendingCacheWriteTask = Task.detached {
            await previous?.value
            guard let epoch = await state.value?.epoch else { return }
            _ = await outbox.updateLastActiveLeafEntryID(tip, expectedEpoch: epoch, for: scope)
        }
    }

    private var isTranscriptCurrent: Bool {
        self.hasAppliedLiveHistory && !self.isShowingCachedTranscript &&
            self.outboxRestoreEvidence.latestAppliedHistoryRequestID > self.outboxRestoreEvidence.connectionHistoryFloor
    }

    @discardableResult
    func reconcileOutboxBranchScope(
        _ scope: OpenClawChatOutboxScope?,
        branches: [OpenClawChatSessionBranch],
        previousState: OpenClawChatOutboxBranchState?,
        capturedSession: SessionSnapshot? = nil) async -> Bool
    {
        guard let outbox, let scope, let previousState else { return self.outbox == nil }
        let activeLeaf: String? = branches.isEmpty ? nil : Self.activeBranchLeafEntryID(in: branches)
        guard branches.isEmpty || activeLeaf != nil else { return false }
        let leaves = Set(branches.map(\.leafEntryId).filter { !$0.isEmpty })
        // Bootstrap pins one presentation; background replay follows a matching visible scope.
        func visibleSession() -> SessionSnapshot? {
            let session = capturedSession ?? self.currentSessionSnapshot()
            let isVisible = capturedSession.map(self.isCurrentSession)
                ?? (self.outboxBranchScope(for: session) == scope)
            return isVisible ? session : nil
        }
        var gatewayChecksLeaf = false
        if let activeLeaf, activeLeaf != previousState.lastActiveLeafEntryID {
            guard let state = await outbox.branchState(for: scope) else { return false }
            if state.hadPendingCommands {
                guard let checksLeaf = await self.transport.gatewayChecksExpectedLeaf() else { return false }
                gatewayChecksLeaf = checksLeaf
                // Rows from before this connection do not show where the chat is now; wait for the live ones.
                if !checksLeaf || state.hasPendingSteer, visibleSession() != nil,
                   !self.usesWebConversation, !self.isTranscriptCurrent
                {
                    await self.refreshHistoryAfterRun()
                    guard visibleSession() != nil else { return false }
                    if !self.isTranscriptCurrent {
                        // Without that read only the Gateway can decide, so steering messages are held.
                        guard checksLeaf, await self.transport.gatewayChecksExpectedLeaf() == true
                        else { return false }
                    }
                }
            }
        }
        let activeTranscriptEntryIDs: Set<String> = if visibleSession() == nil {
            []
        } else if self.usesWebConversation {
            Set(self.messages.compactMap(\.branchEntryID))
        } else {
            self.isTranscriptCurrent ? self.outboxRestoreEvidence.confirmedEntryIDs : []
        }
        guard let commands = await outbox.reconcileBranchScope(
            scope,
            previousState: previousState,
            activeLeafEntryID: activeLeaf,
            branchLeafEntryIDs: leaves,
            activeTranscriptEntryIDs: activeTranscriptEntryIDs,
            gatewayChecksLeaf: gatewayChecksLeaf,
            lastError: Self.branchChangedError)
        else { return false }
        self.reconciledOutboxBranchScopes.insert(scope)
        if let session = visibleSession() {
            self.presentOutboxCommands(commands.filter { self.commandMatchesTarget($0, session: session) })
        }
        return true
    }

    func allowOutboxReplayWithoutBranching(_ session: SessionSnapshot) {
        guard let scope = self.outboxBranchScope(for: session) else { return }
        self.reconciledOutboxBranchScopes.insert(scope)
        self.flushOutboxIfNeeded()
    }

    func reconcilePendingOutboxBranchScopes() {
        guard let outbox, self.healthOK, self.outboxReconciliationTask == nil else { return }
        self.outboxReconciliationTask = Task { [weak self] in
            await self?.reconcileUnresolvedOutboxScopes(in: outbox)
            guard let self, !Task.isCancelled else { return }
            self.outboxReconciliationTask = nil
            self.flushOutboxIfNeeded()
        }
    }

    private func reconcileUnresolvedOutboxScopes(in outbox: any OpenClawChatCommandOutbox) async {
        while !Task.isCancelled, let commands = await outbox.loadCommandsIfAvailable() {
            var pending = Dictionary(
                grouping: commands.filter { $0.status != .failed && self.needsScopeReconciliation($0) },
                by: Self.outboxBranchScope(for:))
                .compactMap { scope, commands in
                    commands.first.map { (scope, $0, commands.contains(where: Self.canDispatchOutboxCommand)) }
                }
                .sorted { $0.1.createdAt < $1.1.createdAt }[...]
            guard !pending.isEmpty else { return }
            await withTaskGroup(of: Void.self) { group in
                for _ in 0..<OpenClawChatSQLiteTranscriptCache.maxConcurrentSends {
                    guard let (scope, command, sending) = pending.popFirst() else { break }
                    group.addTask {
                        await self.reconcileOutboxScope(scope, command: command, sending: sending, in: outbox)
                    }
                }
                while await group.next() != nil, !Task.isCancelled {
                    guard let (scope, command, sending) = pending.popFirst() else { continue }
                    group.addTask {
                        await self.reconcileOutboxScope(scope, command: command, sending: sending, in: outbox)
                    }
                }
            }
        }
    }

    private func reconcileOutboxScope(
        _ scope: OpenClawChatOutboxScope,
        command: OpenClawChatOutboxCommand,
        sending: Bool,
        in outbox: any OpenClawChatCommandOutbox) async
    {
        let state = await self.outboxBranchState(for: scope, in: outbox)
        guard !Task.isCancelled else { return }
        guard let state else { return self.holdOutboxScope(scope, afterAttempts: 1) }
        do {
            let response = try await GatewayChannelActor.$preparingChatSend.withValue(sending) {
                try await self.requestSessionBranchListing(
                    sessionKey: command.deliverySessionKey,
                    agentID: command.agentID)
            }
            guard !Task.isCancelled else { return }
            _ = await self.reconcileOutboxBranchScope(scope, branches: response.branches, previousState: state)
        } catch {
            guard !Task.isCancelled else { return }
            if Self.branchListingIsUnsupported(error) {
                self.reconciledOutboxBranchScopes.insert(scope)
            }
        }
        if self.reconciledOutboxBranchScopes.contains(scope) {
            self.flushOutboxIfNeeded()
            return
        }
        let isWaiting = await outbox.loadCommandsIfAvailable()?.contains {
            $0.status != .failed && Self.outboxBranchScope(for: $0) == scope
        } ?? true
        guard isWaiting, !Task.isCancelled, self.healthOK, !self.isTransportDetached else { return }
        self.holdOutboxScope(scope, afterAttempts: 1)
    }

    private func needsScopeReconciliation(_ command: OpenClawChatOutboxCommand) -> Bool {
        let scope = Self.outboxBranchScope(for: command)
        return !self.reconciledOutboxBranchScopes.contains(scope) && self.heldOutboxScopes[scope] == nil
    }

    func cancelOutboxReconciliation() {
        self.outboxReconciliationTask?.cancel()
        self.outboxReconciliationTask = nil
    }

    func invalidateOutboxBranchReconciliation() {
        self.outboxBranchConnectionGeneration &+= 1
        self.reconciledOutboxBranchScopes.removeAll()
        self.answeredOutboxCommandIDs.removeAll()
        self.cancelOutboxReconciliation()
    }

    /// Tap-to-retry for a failed command: reset attempts, refresh createdAt
    /// (so even an expired row can send again), and flush if healthy.
    public func retryOutboxMessage(_ messageID: UUID) {
        guard !self.isSwitchingSessionBranch,
              let outbox,
              let commandID = self.outboxCommandIDsByMessageID[messageID],
              let failure = self.outboxFailuresByMessageID[messageID]?.version
        else { return }
        let session = self.currentSessionSnapshot()
        let expectedSessionSettings = self.durableSessionSettingsExpectation()
        Task { [weak self] in
            guard let self else { return }
            var failure = failure
            let agentID = self.outboxAgentID(for: session)
            if self.outboxRequiresAgentID(for: session), agentID == nil {
                self.errorText = String(localized: "Choose an agent first.")
                return
            }
            guard
                let deliverySessionKey = self.outboxDeliverySessionKey(for: session, agentID: agentID),
                let routingContract = self.outboxRoutingContract(for: session)
            else {
                self.errorText = String(localized: "Reconnect, then try again.")
                return
            }
            // Adopting the current branch rewrites this reason, so it means that read is still missing.
            if failure.lastError == Self.branchChangedError, let scope = self.outboxBranchScope(for: session) {
                guard await self.adoptChangedBranch(
                    scope, deliverySessionKey: deliverySessionKey, agentID: agentID)
                else {
                    if self.isCurrentSession(session) {
                        self.errorText = String(localized: "Reconnect, then try again.")
                    }
                    return
                }
                // Another chat may be on screen by now, so the new reason comes from the store.
                if let command = await outbox.loadCommands().first(where: { $0.id == commandID }),
                   command.attemptVersion == failure.attemptVersion
                {
                    failure = OpenClawChatOutboxRetryExpectation(
                        attemptVersion: command.attemptVersion,
                        retryCount: command.retryCount,
                        lastError: command.lastError)
                }
            }
            let replacementID = UUID().uuidString
            let result = await outbox.markCommandRetriedIfPresent(
                id: commandID,
                expectation: failure,
                agentID: agentID,
                deliverySessionKey: deliverySessionKey,
                routingContract: routingContract,
                expectedSessionSettings: expectedSessionSettings,
                replacementID: replacementID)
            if result == .updated {
                if let scope = self.outboxBranchScope(for: session) { self.heldOutboxScopes[scope] = nil }
                if let replacement = await outbox.loadCommands().first(where: { $0.id == replacementID }),
                   self.isCurrentSession(session)
                {
                    self.clearOutboxState(forCommandID: commandID)
                    self.readerHistoryDeletionRevision &+= 1
                    self.replaceMessages(self.messages.filter { $0.id != messageID })
                    self.presentOutboxCommands([replacement])
                    self.flushOutboxIfNeeded()
                    return
                }
                // Durable work is gateway-global. Flush even when the visible
                // session changed while the SQLite update was suspended.
                self.flushOutboxIfNeeded()
            }
            guard self.isCurrentSession(session) else { return }
            switch result {
            case .updated:
                self.outboxStatesByMessageID[messageID] = OpenClawChatSQLiteTranscriptCache
                    .deliveryIsUnconfirmed(failure.lastError) ? .sending : .queued
                self.outboxFailuresByMessageID.removeValue(forKey: messageID)
            case .missing, .confirmed, .superseded:
                self.clearOutboxState(forCommandID: commandID)
            case .unavailable:
                self.errorText = String(localized: "Couldn’t send the message. Try again.")
            }
        }
    }

    public func deleteOutboxMessage(_ messageID: UUID) {
        guard let outbox, let commandID = self.outboxCommandIDsByMessageID[messageID] else { return }
        self.removeOutboxMessage(messageID, commandID: commandID) { [weak self] in
            let result = await outbox.cancelCommand(id: commandID)
            if result == .unavailable {
                self?.errorText = String(localized: "Couldn’t delete the message. Try again.")
            }
            return result
        }
    }

    /// Edit is offered only for rows that cannot have reached the Gateway:
    /// queued or failed, never in flight, unconfirmed, or parked by a branch
    /// change (that park may follow an accepted attempt). It needs a bound
    /// durable draft to move into.
    /// A waiting message the Gateway already holds can still leave before its turn: the Gateway withdraws an
    /// input that has not started, and never stops one that has.
    public func canWithdrawQueuedMessage(_ messageID: UUID) -> Bool {
        self.healthOK && self.outboxStatesByMessageID[messageID] == .confirming && self.messageQueue.holds(messageID) &&
            !(self.outboxCommandIDsByMessageID[messageID].map(self.withdrawnQueuedCommandIDs.contains) ?? false)
    }

    /// Delete for a waiting message the Gateway holds. Nothing changes until the Gateway confirms it dropped the
    /// input; then the row retires as a confirmed cancellation.
    public func withdrawQueuedMessage(_ messageID: UUID) {
        guard self.canWithdrawQueuedMessage(messageID), let outbox,
              let commandID = self.outboxCommandIDsByMessageID[messageID] else { return }
        let origin = self.sessionKey
        self.removeOutboxMessage(messageID, commandID: commandID) { [weak self] in
            guard let self else { return .unavailable }
            guard let command = await outbox.loadCommandsIfAvailable()?.first(where: { $0.id == commandID }) else {
                if self.sessionKey == origin {
                    self.errorText = String(localized: "Couldn’t delete the message. Try again.")
                }
                return .unavailable
            }
            guard case let .available(route) = await self.transport.acquireOutboxRouteLease() else {
                if self.sessionKey == origin {
                    self.errorText = String(localized: "Couldn’t delete the message. Try again.")
                }
                return .unavailable
            }
            let withdrawn: Bool
            do {
                withdrawn = try await route.withdrawPendingInput(
                    sessionKey: command.deliverySessionKey, agentID: command.agentID, runID: commandID) ?? false
            } catch {
                if self.sessionKey == origin { self.errorText = Self.queuedDeleteFailure(error) }
                return .unavailable
            }
            guard withdrawn else {
                if self.sessionKey == origin {
                    self.errorText = String(localized: "Too late to delete: this message already left the queue.")
                }
                return .unavailable
            }
            let result = await outbox.confirmCancellation(id: commandID, attemptVersion: command.attemptVersion)
            if result == .unavailable {
                self.withdrawnQueuedCommandIDs.insert(commandID)
                // The Gateway's cancelled receipt lets the outbox's confirmation read retire the row.
                self.scheduleOutboxConfirmation(
                    targets: [Self.deliveryTarget(for: command): [commandID]],
                    routeLease: route)
                if self.sessionKey == origin {
                    self
                        .errorText =
                        String(localized: "Deleted. It won’t be sent, but the app couldn’t update its queue yet.")
                }
            }
            return result
        }
    }

    /// A refusal from the Gateway won't change on retry; a dropped request might.
    static func queuedDeleteFailure(_ error: Error) -> String {
        guard let response = error as? GatewayResponseError else {
            return (error as? GatewayNodeSessionRequestError) == .routeChangedBeforeDispatch
                ? String(localized: "Couldn’t delete the message. Try again.")
                : String(localized: "Couldn’t confirm removal.")
        }
        if response.code != "UNAVAILABLE", response.retryable != true {
            return String(
                localized: "This message can’t be deleted from the queue. It will be sent when its turn comes.")
        }
        return String(localized: "Couldn’t delete the message. Try again.")
    }

    public func canEditOutboxMessage(_ messageID: UUID) -> Bool {
        // A reply pill in the composer would claim the moved text; cancel it to edit.
        guard self.composerDraftKey != nil, self.replyTarget == nil,
              let state = self.outboxStatesByMessageID[messageID] else { return false }
        guard state.isFailed else { return state == .queued }
        guard let lastError = self.outboxFailuresByMessageID[messageID]?.version.lastError else { return true }
        return lastError != OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError &&
            !lastError.contains("\n# branch-park:")
    }

    /// Moves the message back into the composer below what is already there.
    public func editOutboxMessage(_ messageID: UUID) {
        guard self.canEditOutboxMessage(messageID) else { return }
        self.moveOutboxMessageToComposer(messageID, restoring: nil)
    }

    /// Auto-restore is an automatic Edit. It needs proof the turn never landed:
    /// a complete live history page for this chat, requested on this connection
    /// after this view saw the failure, without `<id>:user`. It runs only in the
    /// presenting view model while the chat is on screen, the app is active, and
    /// the composer is empty; never from SQL expiry or a background-wake drain.
    /// Anything else stays "Not sent" with Edit.
    func restoreRejectedOutboxMessageIfProven() {
        guard self.canRestoreOutboxMessageIntoComposer, self.cancelingOutboxCommandIDs.isEmpty else { return }
        let evidence = self.outboxRestoreEvidence
        let target = self.visibleOutboxTarget
        let candidate = self.messages.lazy.compactMap { message -> (UUID, OpenClawChatOutboxRetryExpectation)? in
            guard let failure = self.outboxFailuresByMessageID[message.id], !failure.restoreRefused,
                  (failure.agentID, failure.deliverySessionKey) == target,
                  let commandID = self.outboxCommandIDsByMessageID[message.id],
                  self.canEditOutboxMessage(message.id), Self.isRestorableOutboxFailure(failure.version),
                  evidence.latestLiveHistoryRequestID > max(failure.historyFloor, evidence.connectionHistoryFloor),
                  !self.canonicalOutboxMessageKeys.contains(Self.outboxUserIdempotencyKey(commandID))
            else { return nil }
            return (message.id, failure.version)
        }.first
        guard let candidate else { return }
        self.moveOutboxMessageToComposer(candidate.0, restoring: candidate.1)
    }

    /// Called by the presenting view; becoming visible and active may complete a restore.
    public func setComposerPresentationActive(_ active: Bool) {
        guard self.outboxRestoreEvidence.isComposerPresentationActive != active else { return }
        self.outboxRestoreEvidence.isComposerPresentationActive = active
        self.syncSessionPresence()
        if active {
            self.restoreRejectedOutboxMessageIfProven()
        }
    }

    /// Only a complete, current page can prove a failed row seen before its
    /// request never landed; a lagging or empty post-send page proves nothing.
    /// An applied delta counts: the `<id>:user` check reads every key this view
    /// has observed, so a turn seen on an earlier page still blocks.
    func noteLiveHistoryPage(_ requestID: UInt64, isComplete: Bool) {
        guard isComplete else { return }
        self.outboxRestoreEvidence.latestLiveHistoryRequestID = max(
            self.outboxRestoreEvidence.latestLiveHistoryRequestID,
            requestID)
    }

    /// Restore gates that must still hold when the composer changes.
    private var canRestoreOutboxMessageIntoComposer: Bool {
        self.outboxRestoreEvidence.isComposerPresentationActive && !self.usesWebConversation &&
            !self.isTransportDetached && self.composerDraftKey != nil && self.input.isEmpty &&
            self.attachments.isEmpty && self.replyTarget == nil
    }

    /// The proof page belongs to the visible session's delivery target; a row
    /// shown on its alias after an owner change has no proof here.
    private var visibleOutboxTarget: (agentID: String?, deliverySessionKey: String?) {
        let session = self.currentSessionSnapshot()
        let agentID = self.outboxAgentID(for: session)
        return (agentID, self.outboxDeliverySessionKey(for: session, agentID: agentID))
    }

    /// A definite rejection on the final attempt is the only failure that stores
    /// the attempt limit. An expired row must also never have been claimed; the
    /// store checks the unacknowledged-send flag this view cannot see.
    private static func isRestorableOutboxFailure(_ failure: OpenClawChatOutboxRetryExpectation) -> Bool {
        guard let lastError = failure.lastError else { return false }
        if lastError == OpenClawChatSQLiteTranscriptCache.outboxExpiredError {
            return failure.attemptVersion == 1
        }
        return failure.retryCount >= Self.maxOutboxSendAttempts
    }

    /// The draft key is the one visible now, so a later switch cannot carry
    /// this chat's message into another chat's composer.
    private func moveOutboxMessageToComposer(
        _ messageID: UUID,
        restoring failure: OpenClawChatOutboxRetryExpectation?)
    {
        guard let outbox, let key = self.composerDraftKey,
              let commandID = self.outboxCommandIDsByMessageID[messageID]
        else { return }
        let notice = failure.map { failure in
            let reason = (OpenClawChatSQLiteTranscriptCache.outboxDisplayError(failure.lastError) ?? "")
                .trimmingCharacters(in: CharacterSet(charactersIn: ". ").union(.whitespacesAndNewlines))
            #if os(iOS)
            return reason.isEmpty ? String(localized: "Not sent") : String(
                format: String(localized: "Not sent · %@"),
                reason)
            #else
            return String(format: String(localized: "Not sent: %@. Your message is back in the composer."), reason)
            #endif
        }
        self.removeOutboxMessage(messageID, commandID: commandID) { [weak self] in
            // Row text never changes, so this snapshot is what the store moves.
            let commands = await outbox.loadCommandsIfAvailable()
            guard let self else { return .unavailable }
            guard let commands else {
                // An Edit abandoned by a session switch says nothing in the new chat.
                if failure == nil, self.composerDraftKey == key {
                    self.errorText = String(localized: "Couldn’t edit the message. Try again.")
                }
                return .unavailable
            }
            guard let command = commands.first(where: { $0.id == commandID }) else { return .missing }
            let result = await self.moveOutboxCommandToComposerDraft(
                command,
                key: key,
                restoring: failure,
                notice: notice,
                isStillAllowed: { [weak self] in
                    guard let self else { return false }
                    return failure == nil || self.canRestoreOutboxMessageIntoComposer &&
                        self.visibleOutboxTarget == (command.agentID, command.deliverySessionKey)
                })
            if failure != nil, result == .missing || result == .draftFull {
                self.outboxFailuresByMessageID[messageID]?.restoreRefused = true
            }
            switch result {
            case .moved:
                return .updated
            case .confirmed:
                return .confirmed
            case .missing:
                return .missing
            case .draftFull:
                if failure == nil, let attachment = command.attachments.last {
                    self.errorText = String(format: String(localized: "Too large to send: %@"), attachment.fileName)
                }
                return .unavailable
            case .unavailable:
                if failure == nil, self.composerDraftKey == key {
                    self.errorText = String(localized: "Couldn’t edit the message. Try again.")
                }
                return .unavailable
            }
        }
    }

    /// Delete and Edit: the bubble goes only after the durable removal lands,
    /// so a process kill can never orphan a hidden-but-persisted command.
    private func removeOutboxMessage(
        _ messageID: UUID,
        commandID: String,
        remove: @escaping @MainActor () async -> OpenClawChatOutboxUpdateResult)
    {
        guard let outbox else { return }
        self.cancelingOutboxCommandIDs.insert(commandID)
        self.outboxPresentationGeneration &+= 1
        Task { [weak self] in
            let result = await remove()
            guard let self else { return }
            guard result != .unavailable else {
                self.finishOutboxCancellation(commandID)
                return
            }
            if result == .confirmed {
                self.finishOutboxCancellation(commandID)
                self.clearOutboxState(forCommandID: commandID)
                return
            }
            if result == .missing {
                let presentationGeneration = self.outboxPresentationGeneration
                let current = await outbox.loadCommands().first(where: { $0.id == commandID })
                guard presentationGeneration == self.outboxPresentationGeneration else {
                    self.finishOutboxCancellation(commandID)
                    return
                }
                if let current {
                    // Another view model claimed the row first. Keep the bubble
                    // and show its authoritative state; cancellation after claim
                    // would promise deletion while the request can still land.
                    self.finishOutboxCancellation(commandID)
                    self.presentOutboxCommands([current])
                    return
                }
            }
            if self.canonicalOutboxMessageKeys.contains("\(commandID):user") {
                self.finishOutboxCancellation(commandID)
                self.clearOutboxState(forCommandID: commandID)
                return
            }
            self.finishOutboxCancellation(commandID)
            self.clearOutboxState(forCommandID: commandID)
            // `.missing` with no current row means another view already
            // canceled (or canonical history completed) this mapping. Never
            // leave its stale bubble looking like an ordinary sent message;
            // canonical history can re-add a genuinely delivered row.
            self.removeCanceledOutboxMessage(messageID)
        }
    }

    // MARK: - Capture

    /// Durable capture path used before text or attachment delivery: persist
    /// first, then render the queued bubble. A full queue refuses the enqueue
    /// and keeps the exact draft intact.
    @discardableResult
    func enqueueOutboxCommand(
        id: String = UUID().uuidString,
        text: String,
        draftInput: String?,
        draftRevision: UInt64?,
        draftComposerKey: String,
        draftAttachments: [OpenClawPendingAttachment] = [],
        queueMode: OpenClawChatQueueMode? = nil,
        replyToId: String? = nil,
        expectedSessionID: String? = nil,
        mentions: [OpenClawChatHumanMention] = [],
        session: SessionSnapshot) async -> Bool
    {
        guard let outbox else { return false }
        let agentID = self.outboxAgentID(for: session)
        if self.outboxRequiresAgentID(for: session), agentID == nil {
            self.errorText = String(localized: "Choose an agent first.")
            return false
        }
        guard
            let deliverySessionKey = self.outboxDeliverySessionKey(for: session, agentID: agentID),
            let routingContract = self.outboxRoutingContract(for: session)
        else {
            self.errorText = String(localized: "Reconnect, then try again.")
            return false
        }
        // Capture the effective value only after model selection settles. Raw
        // preferences can outlive this process, when model metadata is absent.
        if let settingsError = await self.waitForCapabilitySettingsBarrier(
            in: session.key,
            canonicalSessionKey: deliverySessionKey,
            agentID: agentID,
            sessionRoutingContract: routingContract)
        {
            outboxLogger.error("queue held by settings: \(settingsError, privacy: .public)")
            self.errorText = String(localized: "Couldn’t update this chat’s settings.")
            return false
        }
        guard self.isCurrentSession(session) else { return false }
        let expectedSessionSettings = self.durableSessionSettingsExpectation()
        let thinking = self.effectiveThinkingLevelForSend(
            self.preferredThinkingLevel,
            sessionKey: session.key,
            canonicalSessionKey: deliverySessionKey,
            agentID: agentID,
            sessionRoutingContract: routingContract)
        var command = OpenClawChatOutboxCommand(
            id: id,
            sessionKey: session.key,
            deliverySessionKey: deliverySessionKey,
            routingContract: routingContract,
            agentID: agentID,
            text: text,
            attachments: draftAttachments.map {
                OpenClawChatOutboxAttachment(
                    type: $0.type,
                    mimeType: $0.mimeType,
                    fileName: $0.fileName,
                    data: $0.data,
                    durationSeconds: $0.durationSeconds)
            },
            thinking: thinking,
            queueMode: queueMode,
            replyToId: replyToId,
            expectedSessionSettings: expectedSessionSettings,
            newChatSettings: self.unappliedNewChatDraft(for: session)?.settings,
            createdAt: Date().timeIntervalSince1970,
            status: .queued,
            retryCount: 0,
            lastError: nil)
        command.expectedSessionID = ChatPayloadDecoding
            .trimmedNonEmptyString(expectedSessionID ?? self.composedSessionID)
        command.mentions = mentions
        await self.waitForBootstrapOutboxBranchCapture(for: session)
        // Recheck restored or stale drafts before durable admission; an oversized
        // row would otherwise retry the same connection-closing frame after reconnect.
        guard await self.validateAttachmentBudgetForSend(draftAttachments, session: session) else { return false }
        let draftConsumption: OpenClawChatComposerDraftConsumption? = if draftInput != nil {
            await self.composerDraftConsumption(
                key: draftComposerKey,
                revision: draftRevision,
                attachments: draftAttachments)
        } else {
            nil
        }
        if expectedSessionID == nil, await self.transport.hasLiveConnection() != false {
            command.expectedSessionID = nil
        }
        let accepted = if let composerDraftStore {
            await composerDraftStore.enqueueCommand(command, consumingComposerDraft: draftConsumption)
        } else {
            await outbox.enqueueCommand(command)
        }
        guard accepted else {
            if self.isCurrentSession(session) {
                self.errorText = String(localized: "Too many messages are waiting. Delete one or reconnect.")
            }
            return false
        }
        if self.newChatDraft?.key == session.key {
            self.newChatDraft?.settingsApplied = true
            if self.newChatDraft?.title == nil {
                self.newChatDraft?.title = NewChatDraft.title(
                    text: command.text, attachmentName: command.attachments.first?.fileName)
            }
        }
        if let draftConsumption {
            self.noteComposerDraftConsumed(draftConsumption)
        }
        // Acceptance is durable even if the user switched sessions during the
        // await. The caller must still retire that session's draft/history.
        // Bubble render and flush scheduling stay with the displayed session
        // (shipped behavior predating this path); the stored command delivers
        // on the next flush trigger, e.g. returning here or a health event.
        guard self.isCurrentSession(session) else { return true }
        if let draftInput, self.input == draftInput, self.composerRevision(for: session.key) == draftRevision {
            self.input = ""
        }
        let capturedAttachmentIDs = Set(draftAttachments.map(\.id))
        self.attachments.removeAll { capturedAttachmentIDs.contains($0.id) }
        self.errorText = nil
        #if os(iOS)
        self.inlineVideos.remember(draftAttachments, messageKey: Self.outboxUserIdempotencyKey(command.id))
        #endif
        self.presentOutboxCommands([command])
        // A send shown at its tap already moved the transcript to its row.
        if self.optimisticSendMessageID == nil { self.localSendRevision &+= 1 }
        // Health can recover between the send-gate check and the enqueue;
        // flushing here closes that gap instead of waiting for the next event.
        if self.healthOK {
            self.flushOutboxIfNeeded()
            if self.needsScopeReconciliation(command) { self.reconcilePendingOutboxBranchScopes() }
        }
        return true
    }

    /// Durable path for a failed live text send. Known pre-dispatch route
    /// changes remain queued; ambiguous results ask for their receipt unless
    /// the stored copy is incomplete.
    /// Returns false when the queue refuses (caller keeps the failure path).
    func preserveFailedLiveSend( // swiftlint:disable:this function_parameter_count
        runId: String,
        text: String,
        replyToId: String?,
        mentions: [OpenClawChatHumanMention],
        thinking: String,
        messageID: UUID,
        session: SessionSnapshot,
        expectedSessionSettings: OpenClawChatSessionSettingsExpectation,
        deliveryIsAmbiguous: Bool,
        needsExplicitRetry: Bool) async -> Bool
    {
        guard let outbox else { return false }
        let agentID = self.outboxAgentID(for: session)
        guard !self.outboxRequiresAgentID(for: session) || agentID != nil,
              let deliverySessionKey = self.outboxDeliverySessionKey(for: session, agentID: agentID),
              let routingContract = self.outboxRoutingContract(for: session)
        else { return false }
        var command = OpenClawChatOutboxCommand(
            id: runId,
            sessionKey: session.key,
            deliverySessionKey: deliverySessionKey,
            routingContract: routingContract,
            agentID: agentID,
            text: text,
            thinking: thinking,
            replyToId: replyToId,
            expectedSessionSettings: expectedSessionSettings,
            createdAt: Date().timeIntervalSince1970,
            status: needsExplicitRetry ? .failed : .queued,
            retryCount: 0,
            lastError: deliveryIsAmbiguous
                ? OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError
                : nil)
        command.mentions = mentions
        await self.waitForBootstrapOutboxBranchCapture(for: session)
        guard await outbox.enqueueCommand(command) else { return false }
        guard self.isCurrentSession(session) else { return true }
        self.mapOutboxCommand(command, to: messageID)
        self.errorText = nil
        self.flushOutboxIfNeeded()
        return true
    }

    // MARK: - Restore

    /// Session switches drop the visible bubbles, so per-message outbox
    /// state must go with them, and the FIFO send gate must assume a backlog
    /// again until restore adopts the new session's durable rows. Without
    /// this reset a send issued right after a switch could go live ahead of
    /// that session's persisted queue.
    func resetOutboxPresentationForSessionSwitch() {
        self.hasRestoredOutboxMessages = false
        self.outboxRestoreEvidence.olderHistoryLoads = 0
        self.outboxCommandIDsByMessageID.removeAll()
        self.outboxMessageIDsByCommandID.removeAll()
        self.outboxStatesByMessageID.removeAll()
        self.outboxSendContextByMessageID.removeAll()
        self.outboxFailuresByMessageID.removeAll()
    }

    /// Re-adopts or re-appends queued bubbles for the visible session after
    /// cold open, session switches, and wholesale history replacement.
    @discardableResult
    func restoreOutboxMessages(session: SessionSnapshot) -> Task<Void, Never>? {
        guard !self.usesWebConversation, let outbox else { return nil }
        return Task { [weak self] in
            guard let self else { return }
            guard await outbox.recoverInterruptedSends() else { return }
            while self.isCurrentSession(session) {
                let presentationGeneration = self.outboxPresentationGeneration
                guard let commands = await outbox.loadCommandsIfAvailable() else { return }
                guard self.isCurrentSession(session) else { return }
                if presentationGeneration != self.outboxPresentationGeneration {
                    // A cross-view cancellation/confirmation invalidated this
                    // snapshot. Reload so unrelated surviving rows still paint.
                    continue
                }
                let visible = commands.filter { self.commandMatchesTarget($0, session: session) }
                self.restoreQueuedNewChatDraft(from: visible)
                self.presentOutboxCommands(visible, restoring: true)
                // The FIFO send gate assumes a backlog until this point.
                self.hasRestoredOutboxMessages = true
                self.restoreRejectedOutboxMessageIfProven()
                // Relaunching while already healthy never sees an unhealthy ->
                // healthy transition, so kick the flush here as well.
                if self.healthOK, commands.contains(where: { $0.status == .queued }) {
                    self.reconcilePendingOutboxBranchScopes()
                }
                // Only a previously attempted send can have a receipt on an older page.
                // Read at most two older batches on open, even across repeated refreshes.
                // Scrolling can find a more distant receipt; a miss never authorizes a send.
                let attempted = visible.filter { $0.status != .queued || $0.attemptVersion > 1 || $0.retryCount > 0 }
                while self.isCurrentSession(session), !self.isTransportDetached, !Task.isCancelled,
                      self.outboxRestoreEvidence.olderHistoryLoads < 2, !self.olderHistoryLoadFailed,
                      let cursor = self.historyOlderCursor,
                      attempted.contains(where: { self.outboxMessageIDsByCommandID[$0.id] != nil &&
                              !self.canonicalOutboxMessageKeys.contains(Self.outboxUserIdempotencyKey($0.id))
                      })
                {
                    if self.olderHistoryLoad == nil { self.outboxRestoreEvidence.olderHistoryLoads += 1 }
                    await self.loadOlderHistory()
                    if self.historyOlderCursor == cursor { break }
                }
                return
            }
        }
    }

    /// A canonical message keeps its bubble. An explicitly cancelled input loses its bubble.
    /// An absent key proves neither outcome.
    func confirmOutboxCommands(
        in messages: [OpenClawChatMessage],
        cancelledInputs: [String: ChatDroppedInput?] = [:],
        consumedEventIDs: [String: String] = [:])
    {
        self.observeCanonicalOutboxMessageKeys(in: messages)
        Task { [weak self] in
            await self?.confirmOutboxCommandsNow(
                in: messages,
                cancelledInputs: cancelledInputs,
                consumedEventIDs: consumedEventIDs)
        }
    }

    func confirmOutboxCommandsNow(
        in messages: [OpenClawChatMessage],
        cancelledInputs: [String: ChatDroppedInput?] = [:],
        consumedEventIDs: [String: String] = [:]) async
    {
        self.observeCanonicalOutboxMessageKeys(in: messages)
        guard let outbox else { return }
        let confirmedKeys = Set(messages.compactMap { ChatPayloadDecoding.trimmedNonEmptyString($0.idempotencyKey) })
        guard !confirmedKeys.isEmpty || !cancelledInputs.isEmpty || !consumedEventIDs.isEmpty else { return }
        let commands = await outbox.loadCommands().filter { command in
            // Command UUIDs are gateway-global. Match the durable identity,
            // not a presentation alias (`main` vs `agent:<id>:main`).
            confirmedKeys.contains(Self.outboxUserIdempotencyKey(command.id)) || cancelledInputs[command.id] != nil ||
                consumedEventIDs[command.id] != nil
        }
        for command in commands {
            if let canonicalMessage = messages.first(where: {
                ChatPayloadDecoding.trimmedNonEmptyString($0.idempotencyKey) ==
                    Self.outboxUserIdempotencyKey(command.id)
            }) {
                await self.persistCanonicalOutboxEvidence(canonicalMessage, for: command)
            } else if let event = consumedEventIDs[command.id] {
                // A collect turn carries this send inside another row, which may be off the loaded pages.
                let isMerged = consumedEventIDs.values.count(where: { $0 == event }) > 1
                if isMerged || (messages + self.messages).contains(where: { $0.transcriptMessageID == event }) {
                    // Every view drops its own bubble; a send already seen in history keeps its row.
                    _ = await outbox.confirmCancellation(id: command.id, attemptVersion: command.attemptVersion)
                    continue
                }
                // Taken, but nothing here shows it: the send settles and its bubble stays as the only copy.
            } else if !self.canonicalOutboxMessageKeys.contains(Self.outboxUserIdempotencyKey(command.id)) {
                if case let dropped?? = cancelledInputs[command.id],
                   await self.keepDroppedCommand(command, as: dropped, in: outbox) { continue }
                _ = await outbox.confirmCancellation(id: command.id, attemptVersion: command.attemptVersion)
                continue
            }
            let result = await outbox.confirmCommand(id: command.id, attemptVersion: command.attemptVersion)
            if result == .updated || result == .confirmed {
                self.clearOutboxState(forCommandID: command.id)
                let scope = Self.outboxBranchScope(for: command)
                if command.startsConversation, self.startingChatChecks.removeValue(forKey: scope) != nil {
                    self.heldOutboxScopes[scope] = nil
                    self.flushOutboxIfNeeded()
                }
            }
        }
    }

    private func keepDroppedCommand(
        _ command: OpenClawChatOutboxCommand,
        as dropped: ChatDroppedInput,
        in outbox: any OpenClawChatCommandOutbox) async -> Bool
    {
        if command.lastError != dropped.error {
            let result = await outbox.markCommandDropped(
                id: command.id, attemptVersion: command.attemptVersion, lastError: dropped.error)
            guard result == .updated else { return false }
        }
        guard let shownID = self.outboxMessageIDsByCommandID[command.id],
              self.outboxStatesByMessageID[shownID] != .failed(reason: dropped.error),
              let kept = await outbox.loadCommands().first(where: { $0.id == command.id }),
              let messageID = self.outboxMessageIDsByCommandID[command.id]
        else { return true }
        self.gatewayHeldInputRunIDs.remove(command.id)
        self.outboxDispatchedCommandIDs.remove(command.id)
        self.mapOutboxCommand(kept, to: messageID)
        return true
    }

    /// A finished `/btw` question never reaches history, so its result is the only proof of delivery.
    func confirmOutboxSideQuestion(runID: String) {
        guard let outbox else { return }
        Task { [weak self] in
            guard let command = await outbox.loadCommands().first(where: { $0.id == runID }) else { return }
            let result = await outbox.confirmCommand(id: runID, attemptVersion: command.attemptVersion)
            if result == .updated || result == .confirmed {
                self?.clearOutboxState(forCommandID: runID)
            }
        }
    }

    private func persistCanonicalOutboxEvidence(
        _ message: OpenClawChatMessage,
        for command: OpenClawChatOutboxCommand) async
    {
        guard let transcriptCache = transcriptCache as? OpenClawChatSQLiteTranscriptCache else { return }
        let sessionKey = command.sessionKey
        let cacheAgentID = Self.transcriptCacheAgentID(
            sessionKey: sessionKey,
            agentID: command.agentID)
        let messageKey = Self.outboxUserIdempotencyKey(command.id)
        let canonicalMessage = Self.adoptingCanonicalMessage(
            message,
            over: Self.outboxUserMessage(for: command))
        let previous = self.pendingCacheWriteTask
        let task = Task.detached {
            await previous?.value
            await transcriptCache.mergeCanonicalTranscriptMessage(
                sessionKey: sessionKey,
                agentID: cacheAgentID,
                message: canonicalMessage,
                canonicalMessageIdempotencyKey: messageKey)
        }
        self.pendingCacheWriteTask = task
        await task.value
    }

    private func observeCanonicalOutboxMessageKeys(in messages: [OpenClawChatMessage]) {
        let keys = Set(messages.compactMap(\.idempotencyKey))
        self.canonicalOutboxMessageKeys.observe(keys)
        self.transcriptCache?.observeCanonicalMessageIdempotencyKeys(keys)
    }

    /// Appends bubbles for commands in the current session, adopting rows
    /// that already carry the command's user idempotency key from an earlier
    /// restore, and refreshes their display states.
    private func presentOutboxCommands(_ commands: [OpenClawChatOutboxCommand], restoring: Bool = false) {
        // Queue custody is Gateway-wide; a web pane only retires this window's
        // native transcript projection, not delivery for other conversations.
        guard !self.usesWebConversation else { return }
        self.pruneOutboxMappings()
        guard !commands.isEmpty else { return }
        var next = self.messages
        for command in commands.sorted(by: { $0.createdAt < $1.createdAt }) {
            if self.cancelingOutboxCommandIDs.contains(command.id) { continue }
            let key = Self.outboxUserIdempotencyKey(command.id)
            if let index = next.firstIndex(where: { $0.role.lowercased() == "user" && $0.idempotencyKey == key }) {
                let id = next[index].id
                if self.isShowingCachedTranscript, !command.attachments.isEmpty,
                   self.outboxCommandIDsByMessageID[id] == nil
                {
                    next[index] = Self.cachedMessage(
                        next[index],
                        pending: Self.outboxUserMessage(for: command),
                        visibleID: id)
                }
                self.mapOutboxCommand(command, to: id)
                continue
            }
            let message = Self.outboxUserMessage(for: command)
            next.append(message)
            if restoring, command.status == .queued || command.status == .sending {
                self.outboxSendContextByMessageID[message.id] = (command.queueMode, true)
            }
            self.mapOutboxCommand(command, to: message.id)
        }
        self.replaceMessages(next, restoringCache: self.isShowingCachedTranscript)
    }

    private static func outboxUserMessage(for command: OpenClawChatOutboxCommand) -> OpenClawChatMessage {
        var content = [
            OpenClawChatMessageContent(type: "text", text: command.text),
        ]
        content.append(contentsOf: command.attachments.map { attachment in
            .sentAttachment(
                type: attachment.type,
                mimeType: attachment.mimeType,
                fileName: attachment.fileName,
                data: attachment.data,
                durationSeconds: attachment.durationSeconds)
        })
        return OpenClawChatMessage(
            role: "user",
            content: content,
            // Message timestamps are milliseconds; outbox rows store seconds.
            timestamp: command.createdAt * 1000,
            idempotencyKey: self.outboxUserIdempotencyKey(command.id))
    }

    /// A send made now waits for another reply to end, or to read it when it steers, unless it interrupts that
    /// reply. The send's own run may already count as live once it is delivered, so any other live run is the
    /// reply ahead.
    func sendWaitsForReply(runID: String, queueMode: OpenClawChatQueueMode?) -> Bool {
        let mode = queueMode?.rawValue ?? self.activeSessionEntry()?.effectiveQueueMode
        let live = self.liveLocalRunIDs.union(self.liveAdvertisedRunIDs)
        let otherReply = live.isEmpty ? self.hasActiveSessionRunWithoutChatSnapshot : !live.subtracting([runID]).isEmpty
        return mode != "interrupt" && (otherReply || mode != "steer" && self.awaitsPromisedResult)
    }

    private func mapOutboxCommand(_ command: OpenClawChatOutboxCommand, to messageID: UUID) {
        self.outboxCommandIDsByMessageID[messageID] = command.id
        self.outboxMessageIDsByCommandID[command.id] = messageID
        self.outboxStatesByMessageID[messageID] = Self.outboxDisplayState(for: command)
        // An ACK and the previous reply ending can both precede canonical history. Keep the
        // reason for dimming on this row instead of consulting the current run at render time.
        let context = self.outboxSendContextByMessageID[messageID]
        if context == nil || (command.status == .queued && context?.waitsForReply == false) {
            let waitedAtSend = self.optimisticSendMessageID == messageID && self.optimisticSendWaitsForReply
            self.outboxSendContextByMessageID[messageID] = (
                command.queueMode,
                waitedAtSend || command.status == .queued && !self.healthOK
                    || self.sendWaitsForReply(runID: command.id, queueMode: command.queueMode))
        }
        if command.status == .failed {
            let version = OpenClawChatOutboxRetryExpectation(
                attemptVersion: command.attemptVersion,
                retryCount: command.retryCount,
                lastError: command.lastError)
            // Only history requested after this view first saw this failure can prove it.
            if self.outboxFailuresByMessageID[messageID]?.version != version {
                self.outboxFailuresByMessageID[messageID] = OutboxFailure(
                    version: version,
                    agentID: command.agentID,
                    deliverySessionKey: command.deliverySessionKey,
                    historyFloor: self.lastIssuedHistoryRequestID)
            }
        } else {
            self.outboxFailuresByMessageID.removeValue(forKey: messageID)
        }
    }

    private func pruneOutboxMappings() {
        let visibleMessageIDs = Set(self.messages.map(\.id))
        let staleMessageIDs = self.outboxCommandIDsByMessageID.keys.filter {
            !visibleMessageIDs.contains($0)
        }
        for messageID in staleMessageIDs {
            if let commandID = self.outboxCommandIDsByMessageID.removeValue(forKey: messageID) {
                self.outboxMessageIDsByCommandID.removeValue(forKey: commandID)
            }
            self.outboxStatesByMessageID.removeValue(forKey: messageID)
            self.outboxSendContextByMessageID.removeValue(forKey: messageID)
            self.outboxFailuresByMessageID.removeValue(forKey: messageID)
        }
    }

    // MARK: - Health

    func pollHealthIfNeeded(
        force: Bool,
        sessionSnapshot: SessionSnapshot? = nil,
        refreshSessionsOnReconnect: Bool = true,
        timeoutMs: Int = 5000) async
    {
        if !force, let last = lastHealthPollAt, Date().timeIntervalSince(last) < 10 {
            return
        }
        self.lastHealthPollAt = Date()
        do {
            let ok = try await self.transport.requestHealth(timeoutMs: timeoutMs)
            if let sessionSnapshot, !self.isCurrentSession(sessionSnapshot) { return }
            self.applyTransportHealth(ok, refreshSessionsOnReconnect: refreshSessionsOnReconnect)
        } catch {
            if let sessionSnapshot, !self.isCurrentSession(sessionSnapshot) { return }
            self.applyTransportHealth(false)
        }
    }

    /// Single choke point for health updates so the offline outbox flushes
    /// exactly on the unhealthy -> healthy transition.
    func applyTransportHealth(_ ok: Bool, refreshSessionsOnReconnect: Bool = true) {
        let wasHealthy = self.healthOK
        // Every poll lands here; an equal write would still notify the views that read health.
        if ok != wasHealthy { self.healthOK = ok }
        if !ok {
            self.hasWholeRoster = false
            // A later page comes from another connection.
            if wasHealthy { self.outboxRestoreEvidence.connectionHistoryFloor = self.lastIssuedHistoryRequestID }
            self.heldOutboxScopes.removeAll()
            self.answeredOutboxCommandIDs.removeAll()
            self.startingChatChecks.removeAll()
            self.cancelOutboxReconciliation()
            self.resetSessionReactions()
        } else if !wasHealthy {
            self.syncSessionReactions(refreshMetadata: refreshSessionsOnReconnect)
        }
        if !ok, wasHealthy || self.hasCurrentSessionMetadata {
            self.invalidateSessionMetadataReadiness()
        }
        if ok { self.sendUnsentStops() }
        if ok, !wasHealthy {
            self.reloadUnsettledComposerCapabilities()
            guard self.outbox != nil else { return }
            if self.hasCurrentSessionMetadata {
                self.reconcilePendingOutboxBranchScopes()
            } else if refreshSessionsOnReconnect {
                let session = self.currentSessionSnapshot()
                Task { await self.fetchSessions(limit: 50, sessionSnapshot: session, openChatOnly: true) }
            }
        }
    }

    // MARK: - Flush

    func flushOutboxIfNeeded() {
        guard self.outbox != nil, self.healthOK else { return }
        // Health is intentionally established before sessions.list. Replays
        // need the current connection's model/runtime metadata first.
        guard self.hasCurrentSessionMetadata else { return }
        guard self.outboxDeliveryTask == nil else {
            // Coalesce triggers that land mid-pass (tap-to-retry, enqueue
            // race) so their commands are not stranded until the next
            // health transition.
            self.isOutboxFlushRequestedWhileActive = true
            self.wakeActiveOutboxFlush?()
            return
        }
        self.outboxDeliveryTask = Task { [weak self] in
            guard let self else { return }
            await self.performOutboxFlush()
            self.outboxDeliveryTask = nil
            if self.isOutboxFlushRequestedWhileActive {
                self.isOutboxFlushRequestedWhileActive = false
                self.flushOutboxIfNeeded()
            }
            await self.outboxConfirmationTask?.value
        }
    }

    /// Background wakes report completion as soon as their own work ends, and
    /// the OS may suspend the app right after. Holds the wake open for up to
    /// `timeoutMs` while the outbox's own flush and retry schedule deliver the
    /// rows that were unsent when the wait began. `waitForRoute` runs only when
    /// such rows exist and reports whether the Gateway route came up in time.
    public func drainOutboxForBackgroundWake(
        timeoutMs: Int,
        waitForRoute: (_ remainingMs: Int) async -> Bool) async -> OpenClawChatOutboxWakeDrain
    {
        guard let outbox, !self.isTransportDetached else { return .idle }
        let deadline = Date().addingTimeInterval(Double(max(0, timeoutMs)) / 1000)
        guard let initial = await outbox.loadCommandStatusesIfAvailable() else { return .pending }
        let unsent = Set(initial.filter { $0.status == .queued || $0.status == .sending }.map(\.id))
        guard !unsent.isEmpty else { return .idle }
        guard await waitForRoute(Int(deadline.timeIntervalSinceNow * 1000)) else { return .noRoute }
        var forceHealthPoll = true
        while !Task.isCancelled, Date() < deadline {
            let remainingMs = Int(deadline.timeIntervalSinceNow * 1000)
            if !self.healthOK, remainingMs > 0 {
                // A reconnect whose health event has not landed yet. The healthy
                // edge starts the outbox's own flush; the drain never flushes
                // directly, so retry backoff and attempt limits stay in charge.
                // The probe gets only the time left, so it cannot outlast the wake.
                await self.pollHealthIfNeeded(force: forceHealthPoll, timeoutMs: min(5000, remainingMs))
                forceHealthPoll = false
            }
            if self.outboxFlushTask == nil, let commands = await outbox.loadCommandStatusesIfAvailable() {
                let tracked = commands.filter { unsent.contains($0.id) }
                if !tracked.contains(where: { $0.status == .queued || $0.status == .sending }) {
                    // Accepted rows await history confirmation or are already gone.
                    return tracked.contains { $0.status == .failed } ? .failed : .delivered
                }
            }
            let remaining = deadline.timeIntervalSinceNow
            guard remaining > 0 else { return .pending }
            try? await Task.sleep(for: .seconds(min(0.1, remaining)))
        }
        return .pending
    }

    private func performOutboxFlush() async {
        guard let outbox else { return }
        let presentationGeneration = self.outboxPresentationGeneration
        guard let initialCommands = await outbox.loadCommandsIfAvailable() else {
            self.applyTransportHealth(false)
            return
        }
        guard presentationGeneration == self.outboxPresentationGeneration else {
            self.isOutboxFlushRequestedWhileActive = true
            return
        }
        let visibleSession = self.currentSessionSnapshot()
        self.presentOutboxCommands(initialCommands.filter { self.commandMatchesTarget($0, session: visibleSession) })
        if initialCommands.contains(where: { $0.status != .failed && self.needsScopeReconciliation($0) }) {
            self.reconcilePendingOutboxBranchScopes()
        }
        let rechecksOpenChat = self.rechecksOpenChatCommands
        self.rechecksOpenChatCommands = false
        self.answeredOutboxCommandIDs.formIntersection(initialCommands.lazy.filter {
            $0.status == .failed && !(rechecksOpenChat && self.commandMatchesTarget($0, session: visibleSession))
        }.map(\.id))
        // Do not capability-gate ordinary live chat when no durable work
        // needs a replay lease (notably against older gateways).
        let sendable = initialCommands.filter {
            $0.status == .failed ? !self.answeredOutboxCommandIDs.contains($0.id) :
                self.reconciledOutboxBranchScopes.contains(Self.outboxBranchScope(for: $0))
        }
        let sending = sendable.contains(where: Self.canDispatchOutboxCommand)
        guard sending || sendable.contains(where: { Self.needsOutboxDeliveryReconciliation($0) }) else { return }
        let routeResult = await GatewayChannelActor.$preparingChatSend.withValue(sending) {
            await self.transport.acquireOutboxRouteLease()
        }
        guard case let .available(routeLease) = routeResult else {
            // The store owner no longer matches the active gateway route.
            // Leave every row queued; the replacement view model owns the
            // new gateway and a later matching reconnect can resume this one.
            if case let .unavailable(reason, allowsLiveSend) = routeResult {
                if let reason { self.errorText = reason }
                if allowsLiveSend { await self.parkInterruptedSends(outbox: outbox) }
            }
            self.applyTransportHealth(false)
            return
        }
        guard await outbox.recoverInterruptedSends() else {
            self.applyTransportHealth(false)
            return
        }
        if initialCommands.contains(where: { $0.status == .sending }),
           let recovered = await outbox.loadCommandsIfAvailable()
        {
            let visibleSession = self.currentSessionSnapshot()
            self.presentOutboxCommands(recovered.filter { self.commandMatchesTarget($0, session: visibleSession) })
        }
        var confirmationTargets: [OutboxDeliveryTarget: Set<String>] = [:]
        self.confirmStartingChats(in: sendable, routeLease: routeLease)
        for command in sendable where Self.needsOutboxDeliveryReconciliation(command) &&
            !command.startsConversation
        {
            confirmationTargets[Self.deliveryTarget(for: command), default: []].insert(command.id)
        }
        for (target, ids) in await self.sendQueuedCommands(
            initialCommands, outbox: outbox, routeLease: routeLease)
        {
            confirmationTargets[target, default: []].formUnion(ids)
        }
        self.scheduleOutboxConfirmation(targets: confirmationTargets, routeLease: routeLease)
    }

    private func sendQueuedCommands(
        _ commands: [OpenClawChatOutboxCommand],
        outbox: any OpenClawChatCommandOutbox,
        routeLease: OpenClawChatTransportRouteLease) async -> [OutboxDeliveryTarget: Set<String>]
    {
        var confirmationTargets: [OutboxDeliveryTarget: Set<String>] = [:]
        await withTaskGroup(of: (OpenClawChatOutboxCommand, OutboxFlushDisposition)?.self) { group in
            var isStopped = false
            var sending = 0
            var contract = routeLease.sessionRoutingContract
            var unchecked = commands
            defer { self.wakeActiveOutboxFlush = nil }
            repeat {
                let hasNewWork = self.isOutboxFlushRequestedWhileActive
                self.isOutboxFlushRequestedWhileActive = false
                if self.wakeActiveOutboxFlush == nil {
                    let (wake, signal) = AsyncStream<Void>.makeStream()
                    self.wakeActiveOutboxFlush = { signal.finish() }
                    group.addTask {
                        for await _ in wake {}
                        return nil
                    }
                }
                if hasNewWork, contract == nil { unchecked = await outbox.loadCommandsIfAvailable() ?? [] }
                if hasNewWork, !self.startingChatChecks.isEmpty,
                   let commands = await outbox.loadCommandsIfAvailable()
                {
                    self.confirmStartingChats(in: commands, routeLease: routeLease)
                }
                if contract == nil, self.needsRoutingContract(toSend: unchecked) {
                    contract = await GatewayChannelActor.$preparingChatSend.withValue(true) {
                        await routeLease.loadSessionRoutingContract?()
                    }
                    if contract == nil {
                        self.applyTransportHealth(false)
                        isStopped = true
                    }
                }
                unchecked = []
                while !isStopped, self.healthOK,
                      let next = await self.claimDeliverableCommand(from: outbox, contract: contract)
                {
                    sending += 1
                    group.addTask {
                        await (next, self.deliverOutboxCommand(next, outbox: outbox, routeLease: routeLease))
                    }
                }
                if sending == 0 {
                    if self.isOutboxFlushRequestedWhileActive, !isStopped, self.healthOK { continue }
                    break
                }
                guard let result = await group.next() else { break }
                guard let (command, disposition) = result else {
                    self.wakeActiveOutboxFlush = nil
                    continue
                }
                sending -= 1
                switch disposition {
                case .continueFlush:
                    break
                case let .continueAndReconcile(target):
                    if command.startsConversation, let commands = await outbox.loadCommandsIfAvailable(),
                       commands.first(where: { $0.id == command.id })?.startsConversation != false
                    {
                        self.confirmStartingChats(in: commands, routeLease: routeLease)
                    } else {
                        confirmationTargets[target, default: []].insert(command.id)
                    }
                case .stop:
                    isStopped = true
                case let .stopAndReconcile(target):
                    confirmationTargets[target, default: []].insert(command.id)
                    isStopped = true
                }
            } while true
            group.cancelAll()
        }
        return confirmationTargets
    }

    private func claimDeliverableCommand(
        from outbox: any OpenClawChatCommandOutbox,
        contract: String?) async -> OpenClawChatOutboxCommand?
    {
        while self.healthOK {
            let scopes = self.reconciledOutboxBranchScopes.subtracting(self.heldOutboxScopes.keys)
            guard let next = await outbox.claimNextCommand(in: scopes) else { return nil }
            guard self.reconciledOutboxBranchScopes.contains(Self.outboxBranchScope(for: next)) else {
                _ = await outbox.markCommandQueued(
                    id: next.id,
                    attemptVersion: next.attemptVersion,
                    retryCount: next.retryCount,
                    lastError: next.lastError)
                return nil
            }
            guard next.branchEpoch == next.scopeBranchEpoch else {
                let update = await self.failOutboxCommand(
                    next,
                    outbox: outbox,
                    retryCount: next.retryCount,
                    reason: Self.branchChangedError)
                guard update != .unavailable else { return nil }
                continue
            }
            guard self.transport.outboxRequiresSessionRoutingContract else { return next }
            if contract == nil, Self.writesBeforeSending(next) {
                self.isOutboxFlushRequestedWhileActive = true
                self.wakeActiveOutboxFlush?()
                _ = await outbox.markCommandQueued(
                    id: next.id,
                    attemptVersion: next.attemptVersion,
                    retryCount: next.retryCount,
                    lastError: next.lastError)
                return nil
            }
            if let contract, next.routingContract != contract {
                guard await self.parkOutboxCommand(
                    next, outbox: outbox, reason: OpenClawChatSQLiteTranscriptCache.outboxChangedTargetError)
                else { return nil }
                continue
            }
            return next
        }
        return nil
    }

    private func needsRoutingContract(toSend commands: [OpenClawChatOutboxCommand]) -> Bool {
        self.transport.outboxRequiresSessionRoutingContract &&
            commands.contains { $0.status == .queued && Self.writesBeforeSending($0) }
    }

    private static func writesBeforeSending(_ command: OpenClawChatOutboxCommand) -> Bool {
        command.newChatSettings.map { $0 != OpenClawChatSessionSettingsPatch() } == true ||
            command.attachments.contains { $0.mimeType.hasPrefix("video/") }
    }

    private func scheduleOutboxConfirmation(
        targets: [OutboxDeliveryTarget: Set<String>],
        routeLease: OpenClawChatTransportRouteLease)
    {
        guard !targets.isEmpty else { return }
        let waiting = self.pendingOutboxConfirmation?.targets ?? [:]
        self.pendingOutboxConfirmation = (waiting.merging(targets) { $0.union($1) }, routeLease)
        guard self.outboxConfirmationTask == nil else { return }
        self.outboxConfirmationTask = Task { [weak self] in
            guard let self else { return }
            defer { self.outboxConfirmationTask = nil }
            while let confirmation = self.pendingOutboxConfirmation {
                self.pendingOutboxConfirmation = nil
                await self.refreshHistoriesAfterOutboxFlush(
                    targets: confirmation.targets,
                    routeLease: confirmation.routeLease)
                await self.continueStartingChats()
            }
        }
    }

    private func confirmStartingChats(
        in commands: [OpenClawChatOutboxCommand],
        routeLease: OpenClawChatTransportRouteLease)
    {
        for command in commands
            where command.startsConversation && Self.needsOutboxDeliveryReconciliation(command)
        {
            guard command.status != .failed || !self.answeredOutboxCommandIDs.contains(command.id) else { continue }
            let scope = Self.outboxBranchScope(for: command)
            guard self.heldOutboxScopes[scope] == nil else { continue }
            self.startingChatChecks[scope, default: 0] += 0
            self.scheduleOutboxConfirmation(
                targets: [Self.deliveryTarget(for: command): [command.id]], routeLease: routeLease)
        }
    }

    /// A Gateway can drop the first message of a chat when the next one arrives before the chat exists.
    private func continueStartingChats() async {
        guard self.healthOK, let commands = await self.outbox?.loadCommandsIfAvailable() else { return }
        let unstarted = commands.filter(\.startsConversation)
        let starting = Set(unstarted.filter { $0.status == .awaitingConfirmation }.map(Self.outboxBranchScope(for:)))
        let unfinished = unstarted.filter { $0.status != .queued || Self.needsOutboxDeliveryReconciliation($0) }
        let started = Set(self.startingChatChecks.keys).subtracting(unfinished.map(Self.outboxBranchScope(for:)))
        for scope in started {
            self.startingChatChecks[scope] = nil
        }
        for scope in starting where self.heldOutboxScopes[scope] == nil {
            let checks = (self.startingChatChecks[scope] ?? 0) + 1
            self.startingChatChecks[scope] = checks
            self.holdOutboxScope(scope, afterAttempts: checks)
        }
        if !started.isEmpty { self.flushOutboxIfNeeded() }
    }

    private func deliverOutboxCommand(
        _ command: OpenClawChatOutboxCommand,
        outbox: any OpenClawChatCommandOutbox,
        routeLease: OpenClawChatTransportRouteLease) async -> OutboxFlushDisposition
    {
        // A failed capability mutation must not release a queued message under
        // the previous, broader authority. Return the claim to the queue until
        // the operator successfully saves new settings or changes sessions.
        if let settingsError = await self.waitForCapabilitySettingsBarrier(
            in: command.sessionKey,
            canonicalSessionKey: command.deliverySessionKey,
            agentID: command.agentID,
            sessionRoutingContract: command.routingContract)
        {
            self.holdOutboxScope(Self.outboxBranchScope(for: command), afterAttempts: 1)
            let update = await self.failOutboxCommand(
                command,
                outbox: outbox,
                retryCount: command.retryCount,
                reason: settingsError)
            // The message's own line says it wasn't sent.
            outboxLogger.error("outbox send held by settings: \(settingsError, privacy: .public)")
            return update == .unavailable ? .stop : .continueFlush
        }
        let settingsFailure: String? = if self.transport.outboxRequiresSessionRoutingContract,
                                          !routeLease.supportsSessionSettingsCAS
        {
            OpenClawChatSQLiteTranscriptCache.outboxSettingsGatewayUpgradeRequiredError
        } else if routeLease.supportsSessionSettingsCAS, command.expectedSessionSettings == nil {
            OpenClawChatSQLiteTranscriptCache.outboxSettingsReviewRequiredError
        } else {
            nil
        }
        if let reason = settingsFailure {
            let update = await self.failOutboxCommand(
                command,
                outbox: outbox,
                retryCount: command.retryCount,
                reason: reason)
            outboxLogger.error("outbox send needs settings review: \(reason, privacy: .public)")
            return update == .unavailable ? .stop : .continueFlush
        }
        let isReplayingUnconfirmedSend = OpenClawChatSQLiteTranscriptCache.deliveryIsUnconfirmed(command.lastError)
        let savesOnArrival = routeLease.savesOnArrival(command)
        if !isReplayingUnconfirmedSend { self.outboxFirstSendDates[command.id] = Date() }
        let isRecent = self.outboxFirstSendDates[command.id].map { Date().timeIntervalSince($0) < 5 * 60 } ?? false
        if command.lastError == OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError,
           !savesOnArrival, !routeLease.supportsInputCustody || !isRecent
        {
            return await self.leaveUnconfirmedDeliveryToUser(command, outbox: outbox)
        }
        self.outboxDispatchedCommandIDs.remove(command.id)
        self.setOutboxState(.sending, forCommandID: command.id)
        if !isReplayingUnconfirmedSend,
           let disposition = await self.applyNewChatSettings(of: command, outbox: outbox) { return disposition }
        let attachments: [OpenClawChatAttachmentPayload]
        var isKnownMissing = false
        do {
            if isReplayingUnconfirmedSend,
               routeLease.hasTextOrPhotoCustody(for: command) ||
               command.attachments.contains(where: { $0.mimeType.hasPrefix("video/") })
            {
                let history = try await routeLease.requestHistory(
                    sessionKey: command.deliverySessionKey, agentID: command.agentID, inputRunIDs: [command.id])
                let rows = await Self.decodeMessages(from: history)
                let key = Self.outboxUserIdempotencyKey(command.id)
                let cancelled = history.cancelledInputs.filter { $0.key == command.id }
                if !cancelled.isEmpty || rows.contains(where: { $0.idempotencyKey == key }) {
                    await self.confirmOutboxCommandsNow(in: rows, cancelledInputs: cancelled)
                    return .continueFlush
                }
                if history.hasInputReceipt(for: command.id) {
                    return await self.finishAcceptedOutboxCommand(command, outbox: outbox)
                }
                isKnownMissing = history.answersInputReceipts
                let isUnanswered = !isKnownMissing && !isRecent &&
                    command.lastError == OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError
                if savesOnArrival, isUnanswered || command.retryCount >= Self.maxOutboxSendAttempts {
                    return await self.leaveUnconfirmedDeliveryToUser(command, outbox: outbox)
                }
            }
            attachments = try await routeLease.attachments(for: command)
        } catch let error as URLError where isReplayingUnconfirmedSend && error.code == .dataLengthExceedsMaximum {
            return await self.leaveUnconfirmedDeliveryToUser(command, outbox: outbox)
        } catch where isReplayingUnconfirmedSend {
            // Neither a failed history read nor a failed re-upload disproves the first send.
            let failures = (self.outboxFailedReceiptChecks[command.id] ?? 0) + 1
            let asksAgain = failures < Self.maxOutboxSendAttempts && savesOnArrival && !Self.isFinalRefusal(error)
            self.outboxFailedReceiptChecks[command.id] = asksAgain ? failures : nil
            return await self.stopAfterUnconfirmedDelivery(
                command,
                outbox: outbox,
                asksAgainAfter: asksAgain ? command.retryCount : nil)
        } catch {
            // No chat request was made. Keep the complete command for an explicit retry.
            let update = await self.failOutboxCommand(
                command,
                outbox: outbox,
                retryCount: command.retryCount,
                reason: error.localizedDescription)
            return update == .unavailable ? .stop : .continueFlush
        }
        return await self.sendPreparedOutboxCommand(
            command,
            attachments: attachments,
            outbox: outbox,
            routeLease: routeLease,
            isRecent: isRecent,
            isReplayingUnconfirmedSend: isReplayingUnconfirmedSend,
            isKnownMissing: isKnownMissing)
    }

    private func applyNewChatSettings(
        of command: OpenClawChatOutboxCommand,
        outbox: any OpenClawChatCommandOutbox) async -> OutboxFlushDisposition?
    {
        guard let settings = command.newChatSettings, settings != OpenClawChatSessionSettingsPatch() else { return nil }
        do {
            try await self.applyInitialSettings(settings, key: command.deliverySessionKey, agentID: command.agentID)
            return nil
        } catch where error is OpenClawChatTransportSendError || error is GatewayRequestSocketLost ||
            error is CancellationError || Self.isRetryableAdmissionRejection(error)
        {
            let isRefused = Self.isRetryableAdmissionRejection(error)
            if isRefused { self.holdOutboxScope(Self.outboxBranchScope(for: command), afterAttempts: 1) }
            _ = await outbox.markCommandQueued(
                id: command.id,
                attemptVersion: command.attemptVersion,
                retryCount: command.retryCount,
                lastError: command.lastError)
            self.setOutboxState(.queued, forCommandID: command.id)
            if isRefused { return .continueFlush }
            self.applyTransportHealth(false)
            return .stop
        } catch {
            outboxLogger.error("new chat settings failed: \(error.localizedDescription, privacy: .public)")
            return await self.outboxRejectionDisposition(
                command, outbox: outbox, reason: settings.startFailure)
        }
    }

    private func sendPreparedOutboxCommand(
        _ command: OpenClawChatOutboxCommand,
        attachments: [OpenClawChatAttachmentPayload],
        outbox: any OpenClawChatCommandOutbox,
        routeLease: OpenClawChatTransportRouteLease,
        isRecent: Bool,
        isReplayingUnconfirmedSend: Bool,
        isKnownMissing: Bool) async -> OutboxFlushDisposition
    {
        let hasCustody = routeLease.hasTextOrPhotoCustody(for: command)
        let nextAttempt = routeLease.savesOnArrival(command) ? command.retryCount + 1 : nil
        do {
            var target = OpenClawChatSendTarget(
                agentID: command.agentID,
                expectedSessionRoutingContract: command.routingContract,
                expectedSessionSettings: command.expectedSessionSettings,
                queueMode: command.queueMode)
            target.replyToId = command.replyToId
            target.mentions = command.mentions
            if routeLease.supportsInputCustody {
                target.expectedLeafEntryID = command.expectedLeafEntryID
                target.expectedSessionID = command.expectedSessionID
            }
            self.outboxDispatchedCommandIDs.insert(command.id)
            let response = try await routeLease.sendMessage(
                sessionKey: command.deliverySessionKey,
                target: target,
                message: command.text,
                // Preserve the queued level when supported, but never send an
                // explicit unsupported level after the gate changes.
                thinking: self.effectiveThinkingLevelForSend(
                    command.thinking,
                    sessionKey: command.sessionKey,
                    canonicalSessionKey: command.deliverySessionKey,
                    agentID: command.agentID,
                    sessionRoutingContract: command.routingContract),
                idempotencyKey: command.id,
                attachments: attachments)
            if response.status == "error" || response.status == "timeout" {
                if isReplayingUnconfirmedSend {
                    return await self.stopAfterUnconfirmedDelivery(command, outbox: outbox)
                }
                // Gateway rejection consumes a retry attempt, unlike a
                // transport failure that proved the request was not sent.
                return await self.outboxRejectionDisposition(
                    command,
                    outbox: outbox,
                    reason: "Run failed to start (\(response.status)).",
                    retry: !hasCustody)
            }
            return await self.finishAcceptedOutboxCommand(command, outbox: outbox)
        } catch let error where error is GatewayRequestSocketLost ||
            (hasCustody && (error as NSError).domain == "Gateway" && (error as NSError).code == 5)
        {
            let replaysOnce = routeLease.supportsInputCustody && !isReplayingUnconfirmedSend && isRecent &&
                !Task.isCancelled
            return await self.stopAfterUnconfirmedDelivery(
                command, outbox: outbox, asksAgainAfter: nextAttempt ?? (replaysOnce ? command.retryCount : nil))
        } catch where isReplayingUnconfirmedSend &&
            (nextAttempt == nil || !((isKnownMissing && Self.isFinalRefusal(error)) ||
                    error is OpenClawChatTransportSendError || Self.isRetryableAdmissionRejection(error)))
        {
            // A refusal of this attempt says nothing about the first attempt.
            return await self.stopAfterUnconfirmedDelivery(command, outbox: outbox, asksAgainAfter: nextAttempt)
        } catch let error as OpenClawChatQueueModeUnsupportedError {
            let update = await self.failOutboxCommand(
                command, outbox: outbox, retryCount: command.retryCount, reason: error.localizedDescription)
            outboxLogger.error("outbox send mode unsupported: \(error.localizedDescription, privacy: .public)")
            return update == .unavailable ? .stop : .continueFlush
        } catch let error where error is OpenClawChatTransportSendError || Self.isRetryableAdmissionRejection(error) {
            // A local non-send or admission refusal proves no run started. Keep the same command for reconnect without
            // spending retries.
            _ = await outbox.markCommandQueued(
                id: command.id,
                attemptVersion: command.attemptVersion,
                retryCount: command.retryCount,
                lastError: command.lastError)
            self.setOutboxState(isReplayingUnconfirmedSend ? .sending : .queued, forCommandID: command.id)
            self.applyTransportHealth(false)
            return .stop
        } catch is CancellationError {
            // Cancellation while the request is suspended does not prove that
            // the gateway rejected it.
            return await self.stopAfterUnconfirmedDelivery(command, outbox: outbox, asksAgainAfter: nextAttempt)
        } catch let error as GatewayResponseError {
            var command = command
            command.lastError = nil
            if error.detailsReason == OpenClawChatSessionRoutingContract.changedErrorReason {
                let parked = await self.parkOutboxCommand(
                    command, outbox: outbox, reason: OpenClawChatSQLiteTranscriptCache.outboxChangedTargetError)
                return parked ? .continueFlush : .stop
            }
            if error.detailsReason == Self.activeLeafChangedReason ||
                error.detailsReason == "session-incarnation-changed"
            {
                let parked = await self.parkOutboxCommand(
                    command, outbox: outbox, reason: Self.branchChangedError)
                guard parked else { return .stop }
                let scope = Self.outboxBranchScope(for: command)
                self.reconciledOutboxBranchScopes.remove(scope)
                if await !self.adoptChangedBranch(
                    scope, deliverySessionKey: command.deliverySessionKey, agentID: command.agentID)
                {
                    self.reconcilePendingOutboxBranchScopes()
                }
                return .continueFlush
            }
            if error.detailsReason == OpenClawChatSessionSettingsContract.changedErrorReason {
                let parked = await self.parkOutboxCommand(
                    command, outbox: outbox, reason: OpenClawChatSQLiteTranscriptCache.outboxSettingsChangedError)
                return parked ? .continueFlush : .stop
            }
            return await self.outboxRejectionDisposition(
                command,
                outbox: outbox,
                reason: error.localizedDescription,
                retry: !hasCustody || error.retryable == true)
        } catch {
            // A socket error or timeout is ambiguous.
            outboxLogger.error("outbox flush send failed \(error.localizedDescription, privacy: .public)")
            return await self.stopAfterUnconfirmedDelivery(command, outbox: outbox, asksAgainAfter: nextAttempt)
        }
    }

    private func finishAcceptedOutboxCommand(
        _ command: OpenClawChatOutboxCommand,
        outbox: any OpenClawChatCommandOutbox) async -> OutboxFlushDisposition
    {
        // Deliberately no pendingRuns adoption for background flushes: the
        // reply still lands via handleChatEvent's external-run final branch,
        // handleSessionMessageEvent, and the post-drain history refresh. Run
        // tracking (typing indicator, streaming, timeouts) stays owned by
        // interactive performSend. chat.send ACK precedes durable user-turn
        // persistence. The durable outbox remains the sole owner of the
        // optimistic bubble until canonical history carries its key; writing
        // it into the cache would require cross-database cancellation logic.
        let update = await outbox.markCommandAwaitingConfirmation(
            id: command.id,
            attemptVersion: command.attemptVersion)
        guard update != .unavailable else {
            self.applyTransportHealth(false)
            return .stop
        }
        self.outboxFirstSendDates[command.id] = nil
        self.outboxFailedReceiptChecks[command.id] = nil
        if let draft = self.newChatDraft, draft.key == command.sessionKey, draft.settingsApplied {
            self.startedChatTitle = draft.title.map { (draft.key, $0) }
            self.newChatDraft = nil
        }
        if update == .updated {
            self.setOutboxState(.confirming, forCommandID: command.id)
        } else {
            // A concurrent canonical history/session.message confirmation
            // already removed the row.
            self.clearOutboxState(forCommandID: command.id)
        }
        return .continueAndReconcile(Self.deliveryTarget(for: command))
    }

    private func leaveUnconfirmedDeliveryToUser(
        _ command: OpenClawChatOutboxCommand,
        outbox: any OpenClawChatCommandOutbox) async -> OutboxFlushDisposition
    {
        let update = await self.failOutboxCommand(
            command,
            outbox: outbox,
            retryCount: command.retryCount,
            reason: OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError)
        return update == .updated ? .continueAndReconcile(Self.deliveryTarget(for: command)) : .stop
    }

    private func stopAfterUnconfirmedDelivery(
        _ command: OpenClawChatOutboxCommand,
        outbox: any OpenClawChatCommandOutbox,
        asksAgainAfter attempts: Int? = nil) async -> OutboxFlushDisposition
    {
        if let attempts {
            let update = await outbox.markCommandQueued(
                id: command.id,
                attemptVersion: command.attemptVersion,
                retryCount: attempts,
                lastError: OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError)
            if update == .missing || update == .confirmed {
                self.clearOutboxState(forCommandID: command.id)
            }
            self.applyTransportHealth(false)
            return .stop
        }
        let update = await self.failOutboxCommand(
            command,
            outbox: outbox,
            retryCount: command.retryCount,
            reason: OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError)
        self.applyTransportHealth(false)
        guard update == .updated else { return .stop }
        return .stopAndReconcile(Self.deliveryTarget(for: command))
    }

    private nonisolated static func canDispatchOutboxCommand(_ command: OpenClawChatOutboxCommand) -> Bool {
        command.status == .queued || command.status == .sending
    }

    private static func needsOutboxDeliveryReconciliation(_ command: OpenClawChatOutboxCommand) -> Bool {
        command.status == .awaitingConfirmation ||
            OpenClawChatSQLiteTranscriptCache.deliveryIsUnconfirmed(command.lastError)
    }

    private static func deliveryTarget(for command: OpenClawChatOutboxCommand) -> OutboxDeliveryTarget {
        OutboxDeliveryTarget(
            presentationSessionKey: command.sessionKey,
            deliverySessionKey: command.deliverySessionKey,
            agentID: command.agentID)
    }

    private func failOutboxCommand(
        _ command: OpenClawChatOutboxCommand,
        outbox: any OpenClawChatCommandOutbox,
        retryCount: Int,
        reason: String) async -> OpenClawChatOutboxUpdateResult
    {
        // A settings or branch check may stop a replay before it even reaches the transport.
        let failure = OpenClawChatSQLiteTranscriptCache.deliveryIsUnconfirmed(command.lastError)
            ? OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError : reason
        let update = if command.status == .queued {
            await outbox.markCommandDropped(
                id: command.id, attemptVersion: command.attemptVersion, lastError: failure)
        } else {
            await outbox.markCommandFailedIfPresent(
                id: command.id,
                attemptVersion: command.attemptVersion,
                retryCount: retryCount,
                lastError: failure)
        }
        switch update {
        case .updated:
            // The retry action needs the same failed version as its badge;
            // history may stay unavailable after this durable transition.
            var failed = command
            failed.status = .failed
            failed.retryCount = retryCount
            failed.lastError = failure
            if let messageID = self.outboxMessageIDsByCommandID[command.id] {
                self.mapOutboxCommand(failed, to: messageID)
            } else if self.commandMatchesTarget(failed, session: self.currentSessionSnapshot()) {
                self.presentOutboxCommands([failed])
            }
        case .missing, .confirmed, .superseded:
            self.clearOutboxState(forCommandID: command.id)
        case .unavailable:
            self.applyTransportHealth(false)
        }
        return update
    }

    private func parkInterruptedSends(outbox: any OpenClawChatCommandOutbox) async {
        guard await outbox.recoverInterruptedSends(), let commands = await outbox.loadCommandsIfAvailable()
        else { return }
        let reason = OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError
        for command in commands where command.status == .queued && command.lastError == reason {
            _ = await self.failOutboxCommand(command, outbox: outbox, retryCount: 0, reason: reason)
        }
    }

    private func parkOutboxCommand(
        _ command: OpenClawChatOutboxCommand,
        outbox: any OpenClawChatCommandOutbox,
        reason: String) async -> Bool
    {
        await self.failOutboxCommand(
            command,
            outbox: outbox,
            retryCount: command.retryCount,
            reason: reason) != .unavailable
    }

    private func outboxRejectionDisposition(
        _ command: OpenClawChatOutboxCommand,
        outbox: any OpenClawChatCommandOutbox,
        reason: String,
        retry: Bool = true) async -> OutboxFlushDisposition
    {
        outboxLogger.error("outbox flush send rejected \(reason, privacy: .public)")
        let attempts = retry ? command.retryCount + 1 : Self.maxOutboxSendAttempts
        if attempts >= Self.maxOutboxSendAttempts {
            // Terminal failure needs user action; let younger commands
            // flush instead of blocking behind it forever.
            let update = await self.failOutboxCommand(
                command,
                outbox: outbox,
                retryCount: attempts,
                reason: reason)
            // A rejection may still have committed the turn; the history read
            // that confirms it is also what lets a restore prove it did not.
            switch update {
            case .unavailable: return .stop
            case .updated: return .continueAndReconcile(Self.deliveryTarget(for: command))
            case .missing, .confirmed, .superseded: return .continueFlush
            }
        }
        self.holdOutboxScope(Self.outboxBranchScope(for: command), afterAttempts: attempts)
        _ = await outbox.markCommandQueued(
            id: command.id,
            attemptVersion: command.attemptVersion,
            retryCount: attempts,
            lastError: reason)
        self.setOutboxState(.queued, forCommandID: command.id)
        return .continueFlush
    }

    private func holdOutboxScope(_ scope: OpenClawChatOutboxScope, afterAttempts attempts: Int) {
        let delays = self.outboxRetryDelaysMs
        let delayMs = delays.isEmpty ? 0 : delays[min(max(attempts - 1, 0), delays.count - 1)]
        self.heldOutboxScopes[scope] = .now + .milliseconds(delayMs)
        self.scheduleHeldOutboxRetry()
    }

    private func scheduleHeldOutboxRetry() {
        self.outboxRetryTask?.cancel()
        self.outboxRetryTask = nil
        guard let deadline = self.heldOutboxScopes.values.min() else { return }
        self.outboxRetryTask = Task { [weak self] in
            try? await Task.sleep(until: deadline, clock: .continuous)
            guard !Task.isCancelled, let self else { return }
            self.outboxRetryTask = nil
            self.heldOutboxScopes = self.heldOutboxScopes.filter { $0.value > .now }
            self.scheduleHeldOutboxRetry()
            self.flushOutboxIfNeeded()
        }
    }

    func outboxAgentID(for session: SessionSnapshot) -> String? {
        guard self.outboxRequiresAgentID(for: session) else { return nil }
        return ChatPayloadDecoding.trimmedNonEmptyString(session.deliveryAgentID)?.lowercased()
    }

    private func outboxRequiresAgentID(for session: SessionSnapshot) -> Bool {
        guard self.transport.outboxRequiresSessionRoutingContract else { return false }
        return session.key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() != "unknown"
    }

    private func outboxRoutingContract(for session: SessionSnapshot) -> String? {
        if !self.transport.outboxRequiresSessionRoutingContract {
            return OpenClawChatOutboxCommand.legacyUnboundRoutingContract
        }
        return ChatPayloadDecoding.trimmedNonEmptyString(session.sessionRoutingContract)
    }

    /// Resolve once, before persistence. Re-resolving a presentation alias
    /// after reconnect could deliver to a newly selected/default agent.
    private func outboxDeliverySessionKey(
        for session: SessionSnapshot,
        agentID: String?) -> String?
    {
        let raw = session.key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return nil }
        guard self.transport.outboxRequiresSessionRoutingContract else { return raw }
        if raw.lowercased() == "unknown" { return raw }
        guard let agentID else { return nil }
        let normalized = raw.lowercased()
        if normalized == "global" { return "global" }
        if OpenClawChatSessionKey.agentID(from: raw) != nil { return raw }
        // A malformed ownership prefix must fail closed, not become a nested
        // key such as agent:<id>:agent::main.
        guard !normalized.hasPrefix("agent:") else { return nil }
        // The gateway owns structural normalization and preserves opaque
        // Matrix/Signal peer IDs. Keep the request key byte-for-byte here.
        return "agent:\(agentID):\(raw)"
    }

    private func commandMatchesTarget(
        _ command: OpenClawChatOutboxCommand,
        session: SessionSnapshot) -> Bool
    {
        guard command.sessionKey == session.key || self.matchesCurrentSessionKey(
            incoming: command.sessionKey, agentId: command.agentID, current: session.key)
        else { return false }
        // Failed rows never auto-send. Keep them reachable on their original
        // presentation alias after an owner change for explicit retry/delete.
        if command.status == .failed { return true }
        // Migrated v2 aliases have no owner and are parked as failed. Show
        // them so explicit retry can adopt the currently selected agent.
        guard let commandAgentID = command.agentID else { return true }
        guard let currentAgentID = self.outboxAgentID(for: session) else {
            // Cold offline launch has not recovered gateway ownership yet.
            // Keep the durable turn visible; the route lease verifies its
            // captured owner and contract before any later delivery.
            return true
        }
        return commandAgentID == currentAgentID
    }

    private func setOutboxState(_ state: OpenClawChatOutboxMessageState, forCommandID commandID: String) {
        guard let messageID = self.outboxMessageIDsByCommandID[commandID] else { return }
        self.outboxStatesByMessageID[messageID] = state
    }

    private func clearOutboxState(forCommandID commandID: String) {
        guard let messageID = self.outboxMessageIDsByCommandID[commandID] else {
            self.outboxDispatchedCommandIDs.remove(commandID)
            return
        }
        self.keepReleasedPlace(of: messageID)
        self.outboxDispatchedCommandIDs.remove(commandID)
        self.gatewayHeldInputRunIDs.remove(commandID)
        self.withdrawnQueuedCommandIDs.remove(commandID)
        self.outboxMessageIDsByCommandID.removeValue(forKey: commandID)
        self.outboxCommandIDsByMessageID.removeValue(forKey: messageID)
        self.outboxStatesByMessageID.removeValue(forKey: messageID)
        self.outboxSendContextByMessageID.removeValue(forKey: messageID)
        self.outboxFailuresByMessageID.removeValue(forKey: messageID)
    }

    /// A message that left the queue shows after the reply it waited for, while the outbox still names it. Its
    /// canonical row can sit before that reply, so the place is written into the transcript before the outbox lets
    /// go of it.
    private func keepReleasedPlace(of messageID: UUID) {
        let queue = self.messageQueue
        guard queue.released.contains(messageID) || queue.holds(messageID),
              self.messages.first(where: { $0.id == messageID })?.steerTargetRunID == nil else { return }
        // The ones still waiting follow it: counted as said, they would hold it ahead of the reply. One that
        // history already carries keeps the place history gave it.
        let waiting = queue.held.filter { message in
            message.id != messageID && message.idempotencyKey.map(self.canonicalOutboxMessageKeys.contains) != true
        }
        let waitingIDs = Set(waiting.map(\.id))
        let said = self.messages.filter { !waitingIDs.contains($0.id) }
        let placed = ChatMessageQueue(released: [messageID]).transcript(said) + waiting
        if placed.map(\.id) != self.messages.map(\.id) { self.replaceMessages(placed) }
    }

    func removeCanceledOutboxMessage(_ messageID: UUID) {
        // A retained reader prefix must not restore an authoritatively canceled row.
        self.readerHistoryDeletionRevision &+= 1
        self.replaceMessages(self.messages.filter { $0.id != messageID })
        guard self.newChatDraft?.key == self.sessionKey, self.newChatDraft?.settingsApplied == true else { return }
        let first = self.messages.first { $0.role == "user" }
        self.newChatDraft?.settingsApplied = first != nil
        self.newChatDraft?.title = first.flatMap {
            NewChatDraft.title(
                text: $0.content.compactMap(\.text).joined(separator: "\n"),
                attachmentName: $0.content.compactMap(\.fileName).first)
        }
    }

    func handleOutboxChange(_ change: OpenClawChatOutboxChange) {
        if case .newChatQueued = change { return }
        // Invalidates every command snapshot that started loading before the
        // store mutation, including snapshots owned by another view model.
        self.outboxPresentationGeneration &+= 1
        switch change {
        case .newChatQueued:
            break
        case let .canceled(_, commandID):
            self.flushOutboxIfNeeded()
            // The initiating view owns its async result so canonical proof
            // observed before that continuation can still preserve the row.
            // Other views have no local cancellation task and apply the event.
            guard !self.cancelingOutboxCommandIDs.contains(commandID) else { return }
            guard let messageID = self.outboxMessageIDsByCommandID[commandID] else { return }
            self.clearOutboxState(forCommandID: commandID)
            self.removeCanceledOutboxMessage(messageID)
        case let .confirmed(_, commandID):
            // Canonical history owns the message row; only its outbox badge
            // and command mapping disappear.
            self.clearOutboxState(forCommandID: commandID)
        case let .invalidated(_, scope):
            let session = self.currentSessionSnapshot()
            guard self.usesWebConversation || self.outboxBranchScope(for: session) == scope else { return }
            self.reconciledOutboxBranchScopes.remove(scope)
            self.restoreOutboxMessages(session: session)
            if self.usesWebConversation { self.reconcilePendingOutboxBranchScopes() }
        }
    }

    private func finishOutboxCancellation(_ commandID: String) {
        // Loads started while cancellation was in flight carry the previous
        // generation and cannot re-present their stale command snapshot.
        self.outboxPresentationGeneration &+= 1
        self.cancelingOutboxCommandIDs.remove(commandID)
    }

    private static func outboxDisplayState(for command: OpenClawChatOutboxCommand)
        -> OpenClawChatOutboxMessageState
    {
        switch command.status {
        case .queued where OpenClawChatSQLiteTranscriptCache.deliveryIsUnconfirmed(command.lastError):
            .sending
        case .queued:
            .queued
        case .sending:
            .sending
        case .awaitingConfirmation:
            .confirming
        case .failed where command.lastError == OpenClawChatSQLiteTranscriptCache.outboxChangedTargetError:
            .failed(reason: "Gateway session routing changed; review and retry this message.")
        case .failed:
            .failed(reason: OpenClawChatSQLiteTranscriptCache.outboxDisplayError(command.lastError))
        }
    }

    /// Matches the optimistic-send convention (`"<runId>:user"`), which is
    /// also the key the gateway persists on the durable user row.
    static func outboxUserIdempotencyKey(_ commandID: String) -> String {
        "\(commandID):user"
    }
}
