import Foundation
import OpenClawKit
import OpenClawProtocol

@MainActor
private final class PendingRunOwnerReference {
    weak var value: OpenClawChatViewModel?

    init(_ value: OpenClawChatViewModel) {
        self.value = value
    }
}

extension OpenClawChatViewModel {
    /// Returns the task that settles the reconciliation this event starts, when it starts one.
    @discardableResult
    func handleTransportEvent(_ evt: OpenClawChatTransportEvent) -> Task<Void, Never>? {
        guard !self.isTransportDetached, !self.isAwaitingSessionOpen else { return nil }
        #if os(iOS)
        self.refreshForwardedAccessIfNeeded(evt)
        #endif
        self.handleSidebarEvent(evt)
        if case .sessionObserver = evt, self.sidebarData != nil { return nil }
        if self.usesWebConversation {
            self.handleWebConversationEvent(evt)
            return nil
        }
        switch evt {
        case .personalPinsChanged, .modelFavoritesChanged:
            return self.handlePreferenceEvent(evt)
        case let .health(ok):
            self.handleTransportHealth(ok)
        case .tick:
            guard !self.healthOK else { return nil }
            let context = self.currentSessionSnapshot()
            return Task { await self.pollHealthIfNeeded(force: false, sessionSnapshot: context) }
        case .chatMetadataChanged, .modelSelectionChanged:
            if case .modelSelectionChanged = evt {
                self.invalidateModelChoices(awaitingRefresh: true)
            }
            self.refreshSourceContext()
            self.refreshAgentsIfRequested()
            self.knownSwarmSupport = nil
            let session = self.currentSessionSnapshot()
            let models = evt.refreshesModelCatalog(forAgentID: session.deliveryAgentID)
                ? Task { [weak self] in await self?.fetchModels(sessionSnapshot: session) } : nil
            let swarm = Task { [weak self] in await self?.refreshSwarmCapability(sessionSnapshot: session) }
            return Task { _ = await (models?.value, swarm.value) }
        case let .sessionsChanged(change):
            self.observeActivityChildChange(change)
            return self.handleSessionsChangedEvent(change)
        case let .sessionObserver(digest):
            self.projectSessionRow(key: digest.sessionkey) { rows, agentID in
                ChatSessionSidebarModel.applying(observerDigest: digest, to: rows, activeAgentId: agentID)
            }
        case let .chat(chat):
            return self.handleChatEvent(chat)
        case let .sideResult(result):
            self.showSideReply(result.text, runID: result.runId)
            self.confirmOutboxSideQuestion(runID: result.runId)
        case let .sessionMessage(message):
            self.clearTypist(sentBy: message.message)
            self.handleSessionMessageEvent(message)
        case let .agent(agent):
            return self.handleAgentEvent(agent)
        case let .sessionReaction(event):
            self.handleSessionReactionEvent(event)
        case .progressCardChanged, .sessionPullRequestsChanged:
            return self.handleActivityEvent(evt)
        case .questionRequested, .questionResolved:
            return self.handleQuestionEvent(evt)
        case .presence, .sessionTyping, .sessionParticipantApproval, .sessionSuggestion:
            self.handlePeopleEvent(evt)
        case .routeChanged, .reconnected, .seqGap:
            return self.handleTransportRecoveryEvent(evt)
        }
        return nil
    }

    public func recoverAfterReconnect() {
        self.handleTransportEvent(.seqGap)
    }

    private func handleTransportRecoveryEvent(_ evt: OpenClawChatTransportEvent) -> Task<Void, Never> {
        self.forgetActivityChildrenOnRouteChange(evt)
        self.resetSessionPresence()
        self.resetSessionParticipation()
        self.resetSessionReactions()
        self.invalidateSessionMetadataReadiness()
        self.invalidateOutboxBranchReconciliation()
        self.syncSessionReactions(refreshMetadata: true)
        self.cancelHistoryInvalidationRefresh()
        #if os(iOS)
        let keepsSavedModelName = self.showsSavedModelName
        #endif
        self.invalidateModelChoices(awaitingRefresh: true)
        #if os(iOS)
        if keepsSavedModelName, let key = self.modelCatalogCacheKey, let saved = ChatModelCatalogCache.load(key) {
            self.modelChoices = saved
            self.isAwaitingModelCatalog = false
            self.restoreSavedModelName()
        }
        #endif
        self.sourcePreviewState.invalidate()
        self.invalidateAgentCatalog(clear: true)
        self.knownSwarmSupport = nil
        switch evt {
        case .routeChanged, .reconnected:
            #if os(iOS)
            self.pendingRewind = nil
            self.appliedRewindRevision = nil
            #endif
            self.messages = self.messages.map(\.retiringPrivateCommandDisplay)
            self.resetSessionPullRequests()
            self.questionAttentionOwnerID = UUID()
            self.outboxRestoreEvidence.connectionHistoryFloor = self.lastIssuedHistoryRequestID
            self.applyProgressCard(nil)
            self.swarmEnabled = false
            self.resetSwarmProgress()
            // A gap keeps its connection, so a settled run failure stays visible.
            self.errorText = nil
        default: break
        }
        // Apple transports publish replacement sockets through either event.
        // Old known-absent state must not authorize legacy plans on the new Gateway.
        self.progressCardStoreAvailable = nil
        self.invalidateProgressCardTarget()
        // A sequence gap also needs a fresh watch, but does not change the owner.
        self.pullRequestWatch.key = nil
        self.modelAvailabilityIsSessionScoped = false
        if case .seqGap = evt {
            #if os(iOS)
            self.sessionAccessRevision &+= 1
            #endif
            self.invalidateComposerCapabilities(keepingCatalog: true)
        } else {
            self.invalidateComposerCapabilities()
        }
        self.hasWholeRoster = false
        self.invalidateHistoryAfterTransportEvent(evt)
        self.invalidateRunSnapshots()
        self.invalidateIncompleteLiveRunUsage()
        if case .seqGap = evt {
            self.holdRunsAcrossGap()
        } else {
            self.runsHeldAcrossGap = nil
            self.gapReleasedRunIDs.removeAll()
            self.clearPendingRuns()
            self.clearStreamingActivity()
        }
        var context = self.beginHistoryRequest()
        context.pendingRunIDs.subtract(self.runsHeldAcrossGap?.runIDs ?? [])
        let recoveryID = UUID()
        self.pendingTransportRecoveryID = recoveryID
        self.transportRecoveryCount &+= 1
        let recoveryCount = self.transportRecoveryCount
        return Task { [context] in
            let requestsPage = context.outboxReceiptIDs.isEmpty
            let canBundle = await self.transport.subscriptionCanReturnHistory(sessionKey: context.session.key)
            let subscription = canBundle ? Task {
                try await self.attachActiveSession(
                    startingWith: context.session.key,
                    requestingOpeningPage: requestsPage,
                    cursor: context.deltaCursor)
            } : nil
            let healthConfirmed = await self.confirmHealthAfterRecovery(session: context.session)
            var openingPage: OpenClawChatOpeningPage?
            if requestsPage {
                if let subscription { openingPage = { await (try? subscription.value)?() } }
            } else {
                _ = await subscription?.result
            }
            let history = await self.refreshHistoryOnOpen(
                request: context, policy: HistoryRefreshPolicy(), openingPage: openingPage)
            if self.pendingTransportRecoveryID == recoveryID { self.releaseRunsHeldAcrossGap() }
            if let error = history.error, !history.cancelled {
                await self.reportFailedRecovery(error, recoveryCount: recoveryCount, session: context.session)
            }
            let missingUpdates = Task {
                guard case .failure? = await subscription?.result, history.applied,
                      let error = self.liveUpdatesError else { return }
                await self.reportFailedRecovery(error, recoveryCount: recoveryCount, session: context.session)
            }
            await self.finishTransportRecovery(
                recoveryID,
                session: context.session,
                history: history,
                healthConfirmed: healthConfirmed && history.applied)
            await missingUpdates.value
        }
    }

    private func handleTransportHealth(_ ok: Bool) {
        let reconnected = ok && !self.healthOK
        applyTransportHealth(ok)
        if reconnected {
            self.refreshAfterHealthRecovery()
        } else if !ok {
            self.messages = self.messages.map(\.retiringPrivateCommandDisplay)
            self.sourcePreviewState.invalidate()
            self.invalidateAgentCatalog()
            self.modelAvailabilityIsSessionScoped = false
            self.invalidateComposerCapabilities()
        }
    }

    private func confirmHealthAfterRecovery(session: SessionSnapshot) async -> Bool {
        guard await self.transport.hasLiveConnection() == true, self.isCurrentSession(session) else { return false }
        self.lastHealthPollAt = Date()
        self.applyTransportHealth(true, refreshSessionsOnReconnect: false)
        return true
    }

    private func reportFailedRecovery(_ error: any Error, recoveryCount: UInt64, session: SessionSnapshot) async {
        guard await self.transport.hasLiveConnection() != false,
              self.transportRecoveryCount == recoveryCount, self.isCurrentSession(session) else { return }
        self.reportChatLoadFailure(error, catchingUp: self.hasTranscriptContent)
    }

    /// Transcript recovery gets the first round trip. A newer reconnect replaces
    /// this pass, so a flapping route does not stack catalog bursts.
    private func finishTransportRecovery(
        _ recoveryID: UUID,
        session: SessionSnapshot,
        history: RunHistoryRefreshResult,
        healthConfirmed: Bool) async
    {
        // iOS may also own a bootstrap history read on the replacement route.
        await self.bootstrapTask?.value
        guard self.pendingTransportRecoveryID == recoveryID, !self.isTransportDetached else { return }
        defer {
            if self.pendingTransportRecoveryID == recoveryID { self.pendingTransportRecoveryID = nil }
        }
        guard self.isCurrentSession(session) else { return }
        // Applied history schedules the progress card itself. A failed read must still
        // refetch it, since this pass also stands in for health recovery's fetch.
        if !history.applied { self.scheduleProgressCardFetch(for: session) }
        async let catalogs: Void = self.refreshCatalogsAfterRecovery(session: session)
        async let composer: Void = self.loadComposerCapabilities()
        if !healthConfirmed { await self.pollHealthIfNeeded(force: true, sessionSnapshot: session) }
        if self.healthOK, !self.hasCurrentSessionMetadata {
            await self.fetchSessions(limit: 50, sessionSnapshot: session, openChatOnly: true)
        }
        if history.applied { await self.markCurrentSessionReadIfPresented(session) }
        _ = await (catalogs, composer)
    }

    private func refreshAfterHealthRecovery() {
        // A pending reconnect pass refreshes these and the progress card once its
        // transcript read settles, whether or not the read succeeds.
        guard self.pendingTransportRecoveryID == nil else { return }
        let session = self.currentSessionSnapshot()
        self.scheduleProgressCardFetch()
        Task { [weak self] in await self?.refreshCatalogsAfterRecovery(session: session) }
    }

    /// Repopulates catalogs whose stale values the recovery already cleared.
    private func refreshCatalogsAfterRecovery(session: SessionSnapshot) async {
        self.refreshSourceContext()
        self.refreshAgentsIfRequested()
        async let models: Void = self.fetchModels(sessionSnapshot: session)
        async let questions: Void = self.refreshQuestions()
        async let swarm: Void = self.refreshSwarmCapability()
        _ = await (models, questions, swarm)
    }

    @discardableResult
    private func projectSessionChange(_ change: OpenClawChatSessionsChangedEvent) -> Bool {
        self.projectSessionRow(key: change.sessionKey ?? change.session?.key) { rows, agentID in
            ChatSessionSidebarModel.applying(sessionChange: change, to: rows, activeAgentId: agentID)
        }
    }

    @discardableResult
    private func projectSessionRow(
        key: String?,
        apply: ([OpenClawChatSessionEntry], String?) -> [OpenClawChatSessionEntry]?) -> Bool
    {
        let agentID = self.currentSessionSnapshot().deliveryAgentID
        // A global observer can need cleanup even when a different row received the event.
        guard self.sidebarData == nil, let key, let positions = self.sessionRosterIndex?.exact,
              positions["global"] == nil, let index = positions[key]
        else {
            guard let rows = apply(self.sessions, agentID) else { return false }
            self.sessions = rows
            return true
        }

        let current = self.legacySessions[index]
        guard let next = apply([current], agentID)?.first else { return false }
        if next != current {
            self.updateLegacySessions {
                self.legacySessions[index] = next
                if next.key != current.key || next.agentId != current.agentId {
                    self.sessionRosterIndex = nil
                }
            }
        }
        // Even an unchanged row can confirm that a previously live run has ended.
        self.syncContextUsageFraction()
        self.syncActiveSessionMetadata()
        return true
    }

    private func canChangeOpenChatRow(_ change: OpenClawChatSessionsChangedEvent) -> Bool {
        guard self.openChatRowKey != nil, let row = change.session,
              row.isSideChat || (row.parentSessionKey == nil && row.spawnedBy == nil) else { return true }
        return self.matchesCurrentSessionKey(
            incoming: change.sessionKey ?? row.key, agentId: change.agentId, current: self.sessionKey)
    }

    private func holdsChangedRow(_ change: OpenClawChatSessionsChangedEvent) -> Bool {
        guard self.openChatRowKey != nil, let row = change.session, row.sessionId != nil, row.kind != nil,
              !row.isArchived, (change.sessionKey ?? row.key) == row.key else { return false }
        return self.sessions.contains { $0.key == row.key } &&
            !self.sessions.contains { $0.parentSessionKey == row.key || $0.spawnedBy == row.key }
    }

    func applySessionChangeProjection(
        _ change: OpenClawChatSessionsChangedEvent,
        ownedSwarmActivityNote: Bool)
    {
        if !self.projectSessionChange(change), !ownedSwarmActivityNote, change.reason != "patch",
           change.reason != "command-metadata", self.canChangeOpenChatRow(change)
        {
            let context = self.currentSessionSnapshot()
            Task { await self.fetchSessions(limit: 50, sessionSnapshot: context, openChatOnly: true) }
        }
    }

    private func handleSessionsChangedEvent(_ change: OpenClawChatSessionsChangedEvent) -> Task<Void, Never>? {
        // Broad subscribers see every agent's canonical global row. Gate
        // ownership before the shared-key projection can replace local state.
        let eventSessionKey = change.sessionKey ?? change.session?.key
        guard ChatSessionSidebarModel.sessionMatchesActiveAgent(
            sessionKey: eventSessionKey,
            agentId: change.agentId,
            activeAgentId: self.currentSessionSnapshot().deliveryAgentID)
        else { return nil }
        let matchesCurrentSession = { (key: String?) in
            key.map { self.matchesCurrentSessionKey(incoming: $0, agentId: change.agentId, current: self.sessionKey) }
                ?? false
        }
        #if os(iOS)
        if change.reason == "sharing", eventSessionKey == nil || matchesCurrentSession(eventSessionKey) {
            self.sessionAccessRevision &+= 1
            self.sessionSharingRevision = self.sessionAccessRevision
            self.refreshSessions(limit: 50, openChatOnly: true)
        }
        #endif
        let swarmEvent = self.observeSwarmEvent(change)
        let ownedSwarmActivityNote = swarmEvent && SelfContainedSwarmHelpers.isActivityNote(change)

        let phase = change.phase?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let phase,
           phase == "start" || phase == "end" || phase == "error"
        {
            return self.handleLifecycleSessionChange(change, phase: phase)
        }

        if let eventSessionKey, matchesCurrentSession(eventSessionKey), self.currentSessionEntry() == nil {
            var entry = self.retainedActiveSession ?? OpenClawChatSessionEntry(key: eventSessionKey)
            entry.key = eventSessionKey
            self.retainedActiveSession = ChatSessionSidebarModel.applying(
                sessionChange: change,
                to: [entry],
                activeAgentId: self.currentSessionSnapshot().deliveryAgentID)?.first
        }
        if change.reason == "subagent-status", self.sidebarData == nil {
            let context = self.currentSessionSnapshot()
            return Task { await self.fetchSessions(limit: 50, sessionSnapshot: context, openChatOnly: true) }
        }
        self.applySessionChangeProjection(change, ownedSwarmActivityNote: ownedSwarmActivityNote)
        // Group-catalog mutations from any client arrive as reason "groups"
        // (mirrors web ui/src/lib/sessions); bump the revision so views keyed
        // on it refetch. Rename/delete also rewrite member sessions' category.
        if change.reason == "groups" {
            self.sessionGroupsRevision += 1
            self.refreshSessions(limit: 50)
            return nil
        }
        if change.reason == "rewind" || change.reason == "branch-switch" {
            guard matchesCurrentSession(change.sessionKey) else { return nil }
            #if os(iOS)
            if change.reason == "rewind", let revision = change.session?.lifecycleRevision, !revision.isEmpty {
                if let pendingRewind = self.pendingRewind {
                    pendingRewind.revisions.insert(revision)
                    return nil
                }
                if revision == self.appliedRewindRevision { return nil }
                let rewind = PendingRewind()
                rewind.revisions.insert(revision)
                self.pendingRewind = rewind
                let session = self.currentSessionSnapshot()
                return Task { await self.reconcileRewindNotifications(rewind, for: session) }
            }
            #endif
            return self.refreshAfterSessionCut(branchSwitch: change.reason == "branch-switch")
        }
        if phase == "message", matchesCurrentSession(eventSessionKey) {
            self.cancelHistoryInvalidationRefresh()
            self.invalidateHistorySnapshots()
            let context = self.beginHistoryRequest()
            let owner = PendingRunOwnerReference(self)
            self.historyInvalidationRefresh = (context.id, Task {
                await Self.refreshInvalidatedHistory(owner: owner, request: context)
            })
        }
        guard change.reason == "patch" || change.reason == "command-metadata" else { return nil }
        guard matchesCurrentSession(eventSessionKey) else {
            if !self.holdsChangedRow(change) { self.refreshSessions(limit: 50) }
            return nil
        }
        self.refreshSessions(limit: 50, openChatOnly: true)
        let session = self.currentSessionSnapshot()
        return Task { [weak self] in await self?.fetchModels(sessionSnapshot: session) }
    }

    func refreshAfterSessionCut(branchSwitch: Bool) -> Task<Void, Never> {
        self.invalidateHistoryCursor(replacingCanonicalHistory: true, cuttingTranscript: true)
        self.clearPreviousTranscriptState()
        let context = self.beginHistoryRequest()
        if branchSwitch {
            let switchActivity = self.beginSessionBranchSwitchActivity(for: context.session)
            return Task {
                defer { self.endSessionBranchSwitchActivity(switchActivity) }
                await self.reconcileSessionBranchChange(
                    switchActivity,
                    confirmFromBranchRefresh: true)
            }
        }
        return Task {
            await self.refreshHistoryAfterRun(historyRequest: context)
            guard self.isCurrentSession(context.session) else { return }
            await self.finishRewindRefresh(context)
        }
    }

    private func handleLifecycleSessionChange(
        _ change: OpenClawChatSessionsChangedEvent,
        phase: String) -> Task<Void, Never>?
    {
        let eventSessionKey = change.sessionKey ?? change.session?.key
        let changesCurrentSession = eventSessionKey.map {
            self.matchesCurrentSessionKey(
                incoming: $0,
                agentId: change.agentId,
                current: self.sessionKey)
        } ?? false
        let isTerminal = phase == "end" || phase == "error"
        let runID = isTerminal
            ? self.terminalRunID(
                explicitRunID: change.runId,
                sessionKey: eventSessionKey,
                agentID: change.agentId,
                includeAdvertisedRuns: true)
            : ChatPayloadDecoding.trimmedNonEmptyString(change.runId)
        let ownsCurrentRun = changesCurrentSession && runID.map {
            self.pendingRuns.contains($0) || self.ownsLiveTelemetryRun($0)
        } == true

        if isTerminal, ownsCurrentRun, let runID {
            let wasSelectedRun = self.liveUsageRunID == runID
            self.retirePendingRun(
                runID,
                hapticEvent: phase == "error" ? .runFailed : .runCompleted)
            if wasSelectedRun {
                self.clearStreamingActivity()
            }
            if self.liveUsageRunID == nil {
                self.updateActiveSessionRunWithoutChatSnapshot(false)
            }
        }

        let mergedSnapshot: Bool
        if change.session != nil {
            mergedSnapshot = self.mergeLifecycleSessionSnapshot(change, phase: phase, runID: runID)
        } else {
            self.projectSessionChange(change)
            mergedSnapshot = false
        }

        // Without the shared sidebar owner, a merged child snapshot does not refresh
        // its ancestors. Reload canonical rows to clear omitted helper flags too.
        if !mergedSnapshot || self.sidebarData == nil, self.canChangeOpenChatRow(change) {
            let context = self.currentSessionSnapshot()
            return Task { await self.fetchSessions(limit: 50, sessionSnapshot: context, openChatOnly: true) }
        }
        return nil
    }

    private func mergeLifecycleSessionSnapshot(
        _ change: OpenClawChatSessionsChangedEvent,
        phase: String,
        runID: String?) -> Bool
    {
        guard let snapshot = change.session else { return false }
        guard self.lifecycleSnapshotMatchesEvent(snapshot, change: change) else { return false }
        let index = self.lifecycleSessionIndex(snapshot, change: change)
        let existing: OpenClawChatSessionEntry
        if let index {
            existing = self.sessions[index]
        } else {
            guard self.matchesCurrentSessionKey(
                incoming: snapshot.key, agentId: change.agentId, current: self.sessionKey)
            else { return false }
            existing = self.retainedActiveSession ?? OpenClawChatSessionEntry(key: snapshot.key)
        }
        guard Self.canMergeLifecycleSnapshot(
            snapshot: snapshot,
            existing: existing,
            phase: phase,
            runID: runID)
        else { return false }

        let merged = Self.mergedLifecycleSession(
            existing: existing,
            snapshot: snapshot,
            phase: phase,
            change: change)
        guard let index else {
            self.retainedActiveSession = merged
            return false
        }
        var updated = self.sessions
        updated[index] = merged
        if self.sidebarData != nil {
            self.sessions = updated // Preserve live membership order across this field-only write.
            updated = self.sessions // Only cache rows accepted by the roster owner.
        }
        let organized = OpenClawChatSessionListOrganizer.organize(updated)
        if self.sidebarData == nil { self.sessions = organized }
        self.persistSessionsToCache(
            organized,
            agentID: self.currentSessionSnapshot().deliveryAgentID)
        return true
    }

    private func lifecycleSnapshotMatchesEvent(
        _ snapshot: OpenClawChatSessionEntry,
        change: OpenClawChatSessionsChangedEvent) -> Bool
    {
        guard let eventKey = change.sessionKey, snapshot.key != eventKey else { return true }
        return self.matchesCurrentSessionKey(
            incoming: snapshot.key,
            agentId: change.agentId,
            current: eventKey)
    }

    private func lifecycleSessionIndex(
        _ snapshot: OpenClawChatSessionEntry,
        change: OpenClawChatSessionsChangedEvent) -> Int?
    {
        if let exactIndex = self.sessions.firstIndex(where: { $0.key == snapshot.key }) {
            return exactIndex
        }
        if let eventKey = change.sessionKey,
           let eventKeyIndex = self.sessions.firstIndex(where: { $0.key == eventKey })
        {
            return eventKeyIndex
        }
        return self.sessions.firstIndex(where: { session in
            self.matchesCurrentSessionKey(
                incoming: snapshot.key,
                agentId: change.agentId,
                current: session.key)
        })
    }

    private static func canMergeLifecycleSnapshot(
        snapshot: OpenClawChatSessionEntry,
        existing: OpenClawChatSessionEntry,
        phase: String,
        runID: String?) -> Bool
    {
        if phase == "start" {
            guard let snapshotUpdatedAt = snapshot.updatedAt else { return false }
            if let existingUpdatedAt = existing.updatedAt, snapshotUpdatedAt <= existingUpdatedAt {
                return false
            }
        } else if let snapshotUpdatedAt = snapshot.updatedAt,
                  let existingUpdatedAt = existing.updatedAt,
                  snapshotUpdatedAt < existingUpdatedAt
        {
            return false
        }

        guard phase == "end" || phase == "error", let runID else { return true }
        let activeRunIDs = existing.activeRunIds?.compactMap { ChatPayloadDecoding.trimmedNonEmptyString($0) } ?? []
        if !activeRunIDs.isEmpty {
            return activeRunIDs == [runID]
        }
        return existing.hasActiveRun != true
    }

    private static func mergedLifecycleSession(
        existing: OpenClawChatSessionEntry,
        snapshot: OpenClawChatSessionEntry,
        phase: String,
        change: OpenClawChatSessionsChangedEvent) -> OpenClawChatSessionEntry
    {
        var merged = existing
        if change.sessionFields?.contains("backgroundProcessCount") == true {
            merged.backgroundProcessCount = snapshot.backgroundProcessCount
        }
        if change.sessionFields?.contains("yieldWaitReasons") == true {
            merged.yieldWaitReasons = snapshot.yieldWaitReasons
        }
        if change.colorPresent {
            merged.color = change.color
        }
        merged.updatedAt = snapshot.updatedAt ?? existing.updatedAt
        merged.status = snapshot.status ?? existing.status
        merged.hasActiveRun = snapshot.hasActiveRun ?? existing.hasActiveRun
        if let reasoningLevel = snapshot.reasoningLevel {
            merged.reasoningLevel = reasoningLevel
        }
        if phase == "start" || phase == "end" {
            merged.lastRunError = snapshot.lastRunError
        } else {
            merged.lastRunError = snapshot.lastRunError ?? existing.lastRunError
        }

        if change.activeRunIdsPresent {
            merged.activeRunIds = change.activeRunIds
        }

        merged.startedAt = snapshot.startedAt ?? existing.startedAt
        if phase == "start" {
            merged.endedAt = nil
            merged.runtimeMs = nil
            merged.outputTokens = nil
        } else {
            merged.endedAt = snapshot.endedAt ?? existing.endedAt
            merged.runtimeMs = snapshot.runtimeMs ?? existing.runtimeMs
            merged.outputTokens = snapshot.outputTokens ?? existing.outputTokens
        }
        return merged
    }

    private func terminalRunID(
        explicitRunID: String?,
        sessionKey: String?,
        agentID: String?,
        includeAdvertisedRuns: Bool) -> String?
    {
        if let explicitRunID = ChatPayloadDecoding.trimmedNonEmptyString(explicitRunID) {
            return explicitRunID
        }
        if sessionKey == nil {
            return self.pendingRuns.count == 1 ? self.pendingRuns.first : nil
        }
        guard let sessionKey,
              self.matchesCurrentSessionKey(
                  incoming: sessionKey,
                  agentId: agentID,
                  current: self.sessionKey)
        else {
            return nil
        }
        let ownedRunIDs = includeAdvertisedRuns
            ? self.pendingRuns.union(Set(self.liveAdvertisedRunIDs))
            : self.pendingRuns
        return ownedRunIDs.count == 1 ? ownedRunIDs.first : nil
    }

    private func handleSessionMessageEvent(_ payload: OpenClawSessionMessageEventPayload) {
        let isCurrentSession = payload.sessionKey.map {
            self.matchesCurrentSessionKey(incoming: $0, agentId: payload.agentId, current: self.sessionKey)
        } ?? true
        if isCurrentSession, payload.hasActiveRun != nil || payload.activeRunIdsPresent {
            let change = OpenClawChatSessionsChangedEvent(
                sessionKey: payload.sessionKey,
                agentId: payload.agentId,
                reason: "message",
                hasActiveRun: payload.hasActiveRun,
                activeRunIds: payload.activeRunIds,
                activeRunIdsPresent: payload.activeRunIdsPresent)
            self.projectSessionChange(change)
            if payload.activeRunIdsPresent {
                self.updateActiveSessionRunIDs(payload.activeRunIds ?? [])
            }
        }
        guard var message = payload.message else { return }
        message.transcriptMessageID = message.transcriptMessageID ?? payload.messageId
        let ingested = message.ingestedMessages.map { incoming in
            var row = Self.stripInboundMetadata(from: incoming)
            // A streamed result can arrive without prepared activity after history recorded an unpaired call.
            // Carry the matching terminal item with the result so its provisional outcome is replaced on merge.
            if isCurrentSession, row.isToolResult, row.activity == nil, let id = row.toolCallId,
               let run = row.workRunID, let call = self.turnToolCallsById[id], call.runID == run,
               let activity = call.activity, activity.phase == "end"
            {
                row.activity = [activity]
            }
            return row
        }
        // Confirmation is gateway-scoped, not presentation-scoped. A flush
        // can drain session A while session B is visible, and A's event must
        // still retire its durable row before this handler returns early.
        confirmOutboxCommands(in: ingested)
        guard isCurrentSession else { return }
        self.observeOutboxTranscriptTip(message, session: self.currentSessionSnapshot())

        self.invalidateHistorySnapshots()
        // The active client also receives the gateway's echo of the user turn it
        // just sent. performSend already appended an optimistic row carrying a
        // local client timestamp, while the echo carries a server timestamp, so
        // the timestamp-keyed identity/dedupe paths below never collapse them.
        // Adopt the server record onto the exactly correlated row even when the
        // run's final event already cleared pending state. Same-content turns
        // without this key remain distinct.
        let last = ingested[ingested.count - 1]
        if adoptCorrelatedUserMessage(incoming: last, precedingMessages: Array(ingested.dropLast())) {
            self.clearActiveSessionRunIndicatorIfLatestUserAnswered()
            self.applyDeferredExternalStateIfReady()
            return
        }
        if adoptProvisionalFinalMessage(incoming: last) {
            self.clearActiveSessionRunIndicatorIfLatestUserAnswered()
            return
        }

        replaceMessages(Self.dedupeMessages(self.messages + ingested))
        pruneProvisionalFinalMessages()
        pruneRunMessageScopes()
        self.clearActiveSessionRunIndicatorIfLatestUserAnswered()
        self.applyDeferredExternalStateIfReady()
    }

    private func handleChatEvent(_ chat: OpenClawChatEventPayload) -> Task<Void, Never>? {
        let explicitRunID = ChatPayloadDecoding.trimmedNonEmptyString(chat.runId)
        let isOurRun = explicitRunID.map { self.pendingRuns.contains($0) } ?? false

        // Gateway may publish canonical session keys (for example "agent:main:main")
        // even when this view currently uses an alias key (for example "main").
        // Never drop events for our own pending run on key mismatch, or the UI can stay
        // stuck at "thinking" until the user reopens and forces a history reload.
        let matchesCurrentSession = chat.sessionKey.map {
            self.matchesCurrentSessionKey(
                incoming: $0,
                agentId: chat.agentId,
                current: self.sessionKey)
        } ?? true
        guard matchesCurrentSession || isOurRun else { return nil }
        if chat.state == "status" {
            if let runID = explicitRunID,
               let state = ChatRunStartup.state(phase: chat.phase, retry: chat.retry),
               // A retry without its sequence cannot be ordered against what is already shown.
               chat.retry == nil || chat.seq != nil
            {
                if matchesCurrentSession { self.adoptRunReportingStatus(runID) }
                self.reconcileRunStartup(ChatRunStartup(runID: runID, state: state, seq: chat.seq))
            }
            return nil
        }
        if chat.state == "delta", let runID = explicitRunID {
            self.settleRunsHeldAcrossGap(liveRunID: runID)
            guard self.pendingRuns.isEmpty || self.pendingRuns.contains(runID) else { return nil }
            self.invalidateRunSnapshots()
            let text = OpenClawChatEventText.assistantText(from: chat) ?? ""
            self.adoptRun(runId: runID, bufferedText: text, replacing: chat.replace == true)
            if !text.isEmpty {
                self.reconcileRunStartup(ChatRunStartup(runID: runID, state: .answering, seq: nil))
            }
            return nil
        }

        let isTerminal = chat.state == "final" || chat.state == "aborted" || chat.state == "error"
        let terminalRunID = isTerminal
            ? self.terminalRunID(
                explicitRunID: explicitRunID,
                sessionKey: chat.sessionKey,
                agentID: chat.agentId,
                includeAdvertisedRuns: false)
            : nil
        let ownsTerminalRun = terminalRunID.map { self.pendingRuns.contains($0) } == true
        let releasedByGap = isTerminal && explicitRunID.map { self.gapReleasedRunIDs.remove($0) != nil } == true
        let settlesAdvertisedRun = matchesCurrentSession && explicitRunID.map {
            self.activeSessionRunIDs.contains($0)
        } == true
        let settlesBooleanOnlyRun =
            matchesCurrentSession && explicitRunID == nil && self.pendingRuns.isEmpty &&
            self.activeSessionRunIDs.isEmpty && self.hasActiveSessionRunWithoutChatSnapshot
        #if os(iOS)
        self.recordInterruption(chat, run: terminalRunID)
        #endif
        if isTerminal {
            self.invalidateHistorySnapshots()
            if settlesAdvertisedRun, !ownsTerminalRun {
                self.retireTerminalRun(explicitRunID)
            }
            if ownsTerminalRun || settlesBooleanOnlyRun {
                self.updateActiveSessionRunWithoutChatSnapshot(false)
            }
        }
        self.invalidateRunSnapshots()

        if !ownsTerminalRun { self.adoptLifecycleFailedRunError(chat, runID: explicitRunID) }
        guard isOurRun || ownsTerminalRun else {
            // Another client's completion refreshes durable history, but cannot
            // erase singleton activity owned by this client's selected run.
            if isTerminal {
                if chat.state == "error", let explicitRunID {
                    self.presentSettledRunFailure(chat, runID: explicitRunID, releasedByGap: releasedByGap)
                }
                if self.liveLocalRunIDs.isEmpty {
                    self.updateStreamingAssistantText(nil)
                    self.turnToolCallsById = [:]
                }
                self.appendFinalChatMessageIfPresent(chat)
                let context = self.beginHistoryRequest()
                return Task { _ = await self.refreshHistoryAfterRun(historyRequest: context) }
            }
            return nil
        }

        guard isTerminal, let terminalRunID else { return nil }
        if chat.state == "error" { self.presentRunFailure(chat, runID: terminalRunID) }
        let hapticEvent: OpenClawChatHaptics.Event? = switch chat.state {
        case "final": .runCompleted
        case "error": .runFailed
        default: nil
        }
        self.retirePendingRun(terminalRunID, hapticEvent: hapticEvent)
        self.appendFinalChatMessageIfPresent(chat)
        let context = self.beginHistoryRequest()
        self.applyDeferredExternalStateIfReady()
        return self.clearStreamingActivityAfterHistory(context, endedRun: terminalRunID)
    }

    private func presentSettledRunFailure(_ chat: OpenClawChatEventPayload, runID: String, releasedByGap: Bool) {
        if releasedByGap {
            self.presentRunFailure(chat, runID: runID)
            return
        }
        #if os(iOS)
        if ChatRunBlockingFailure(chat) == .replyNotSaved { _ = self.postRunBlockingFailure(chat) }
        #endif
    }

    private func presentRunFailure(_ chat: OpenClawChatEventPayload, runID: String) {
        chatUILogger.error("chat run failed: \(chat.errorMessage ?? "no message", privacy: .public)")
        #if os(iOS)
        if !self.postRunBlockingFailure(chat) { self.showFailedReply(runID: runID) }
        #else
        self.errorText = String(localized: "Couldn’t finish the reply.")
        #endif
    }

    /// A lifecycle failure already settled this client's run; its later chat error only adds the cause.
    private func adoptLifecycleFailedRunError(_ chat: OpenClawChatEventPayload, runID: String?) {
        guard chat.state == "error", let runID,
              let index = self.lifecycleFailedLocalRunIDs.firstIndex(of: runID) else { return }
        self.lifecycleFailedLocalRunIDs.remove(at: index)
        #if os(iOS)
        if self.postRunBlockingFailure(chat) { self.errorText = nil }
        #endif
    }

    #if os(iOS)
    /// Posts the strip line for a failure that blocks the next message; false when the failure has none.
    private func postRunBlockingFailure(_ chat: OpenClawChatEventPayload) -> Bool {
        guard let failure = ChatRunBlockingFailure(chat) else { return false }
        self.statusStrip.clear(ChatRunFailure.stripID)
        self.statusStrip.clear(ChatRunFailure.receiptStripID)
        self.statusStrip.post(failure.status { [weak self] in
            guard let self, await self.refreshHistoryAfterRun().applied else { return }
            self.statusStrip.clear(ChatRunBlockingFailure.stripID)
        })
        return true
    }
    #endif

    private func appendFinalChatMessageIfPresent(_ chat: OpenClawChatEventPayload) {
        guard chat.state == "final", let text = OpenClawChatEventText.assistantText(from: chat) else { return }

        let decoded = chat.message.flatMap {
            try? GatewayPayloadDecoding.decode($0, as: OpenClawChatMessage.self)
        }
        let message = if let decoded,
                         Self.isAssistantMessage(decoded)
        {
            Self.messageWithTimestampIfNeeded(decoded)
        } else {
            OpenClawChatMessage(
                role: "assistant",
                content: [
                    OpenClawChatMessageContent(
                        type: "text",
                        text: text),
                ],
                timestamp: Date().timeIntervalSince1970 * 1000,
                stopReason: "stop")
        }

        self.appendTerminalReply(message, runId: ChatPayloadDecoding.trimmedNonEmptyString(chat.runId))
    }

    /// Advertised run IDs also list queued inputs, so only the run's own events or output count.
    func runStarted(_ run: String) -> Bool {
        // Retiring a run records a terminal entry with no sequence or output; that is not a start.
        self.startedRunIDs.contains(run) ||
            self.streamingAssistantRunID == run ||
            self.turnToolCallsById.values.contains { $0.runID == run } ||
            self.messages.contains { $0.workRunID == run && Self.isAssistantMessage($0) }
    }

    #if os(iOS)
    private static func isTimeout(_ reason: String?) -> Bool {
        reason == "timeout" || reason == "timed_out"
    }

    private func recordInterruption(_ chat: OpenClawChatEventPayload, run: String?) {
        guard chat.state == "aborted", !Self.isTimeout(chat.stopReason), let run else { return }
        self.appendInterruptedReply(run: run, event: chat)
    }

    private func appendInterruptedReply(run: String, event: OpenClawChatEventPayload? = nil, started: Bool = false) {
        let received = event?.message.flatMap { try? GatewayPayloadDecoding.decode($0, as: OpenClawChatMessage.self) }
        let words = event.flatMap(OpenClawChatEventText.assistantText(from:)) ??
            (self.streamingAssistantRunID == run ? self.liveText(self.streamingAssistantText) : nil)
        // The Gateway leaves out text the run already saved in its own rows. Older Gateways send the whole
        // buffer, which starts with exactly that saved text when it is the reply's opening.
        let displayed = event?.message.flatMap(Self.gatewayDisplayContent(in:))
        let receivedContent = received.flatMap { Self.isAssistantMessage($0) && !$0.content.isEmpty ? $0.content : nil }
        let saved = displayed == nil ? self.savedText(of: run) : nil
        let trimmed = receivedContent.flatMap { Self.removingSavedText(saved, from: $0) }
        let content = displayed ?? trimmed ?? receivedContent ??
            words.map { [OpenClawChatMessageContent(type: "text", text: $0)] } ?? []
        // A queued input withdrawn before it ran is also aborted, but there is no reply to mark.
        guard !content.isEmpty || started || self.runStarted(run) else {
            if self.unconfirmedStopRunIDs.count >= 32 { self.unconfirmedStopRunIDs.removeAll() }
            self.unconfirmedStopRunIDs.insert(run)
            return
        }
        self.unconfirmedStopRunIDs.remove(run)
        var message = OpenClawChatMessage(
            role: "assistant",
            content: content,
            timestamp: received?.timestamp ?? Date().timeIntervalSince1970 * 1000,
            transcriptRunID: run,
            stopReason: "aborted")
        message.isOwnerAborted = true
        message.removedSavedText = trimmed == nil ? nil : saved
        if let index = self.messages.lastIndex(where: { $0.isInterruptedReply && $0.workRunID == run }) {
            let existing = self.messages[index]
            // A stop carrying a message is authoritative; a message-less repeat keeps the richer row.
            let detailed = displayed != nil || receivedContent != nil
            let changed = message.content != existing.content || message.removedSavedText != existing.removedSavedText
            if self.provisionalFinalMessagesByID[existing.id] != nil, changed,
               detailed || (!content.isEmpty && message.rawText.hasPrefix(existing.rawText))
            {
                var updated = self.messages
                updated[index].content = content
                updated[index].removedSavedText = message.removedSavedText
                self.replaceMessages(updated)
                self.provisionalFinalMessagesByID[existing.id]?.reconciliationKey =
                    Self.finalMessageReconciliationKey(for: updated[index]) ?? "interrupted:\(run)"
            }
            return
        }
        if let index = self.messages.lastIndex(where: {
            Self.isAssistantMessage($0) && $0.workRunID == run &&
                ["aborted", "canceled", "cancelled"].contains($0.stopReason?.lowercased() ?? "")
        }) {
            var updated = self.messages
            updated[index].isOwnerAborted = true
            self.replaceMessages(updated)
            return
        }
        self.appendTerminalReply(message, runId: run)
    }

    private func savedText(of run: String) -> [String]? {
        let rows = self.messages.filter {
            Self.isAssistantMessage($0) && $0.workRunID == run && !$0.isInterruptedReply && !$0.rawText.isEmpty
        }
        return rows.isEmpty ? nil : rows.map(\.rawText)
    }

    /// Content without the saved rows when its text starts with exactly those words and none of them
    /// appears again; nil otherwise.
    static func removingSavedText(
        _ saved: [String]?,
        from content: [OpenClawChatMessageContent]) -> [OpenClawChatMessageContent]?
    {
        let isText = { (block: OpenClawChatMessageContent) in
            ChatMessageVisibleText.isVisibleContentType(block.type, role: "assistant")
        }
        let text = content.filter(isText).compactMap(\.text).joined(separator: "\n")
        let rows = (saved ?? []).map { $0.split(whereSeparator: \.isWhitespace) }.filter { !$0.isEmpty }
        let savedWords = Array(rows.joined())
        guard !savedWords.isEmpty else { return nil }
        var rest = Substring(text).drop(while: \.isWhitespace)
        for (index, word) in savedWords.enumerated() {
            if index > 0 {
                guard rest.first?.isWhitespace == true else { return nil }
                rest = rest.drop(while: \.isWhitespace)
            }
            guard rest.hasPrefix(word) else { return nil }
            rest = rest.dropFirst(word.count)
        }
        guard rest.isEmpty || rest.first?.isWhitespace == true else { return nil }
        let tail = rest.drop(while: \.isWhitespace)
        // A saved row that appears again leaves which copy was saved unknown; keep the buffer as sent.
        let tailWords = tail.split(whereSeparator: \.isWhitespace)
        let repeats = rows.contains { row in
            tailWords.count >= row.count && (0...(tailWords.count - row.count)).contains {
                tailWords[$0..<($0 + row.count)].elementsEqual(row)
            }
        }
        if repeats { return nil }
        var placed = false
        return content.compactMap { block in
            guard isText(block) else { return block }
            defer { placed = true }
            return placed || tail.isEmpty ? nil : OpenClawChatMessageContent(type: "text", text: String(tail))
        }
    }

    private static func gatewayDisplayContent(in message: AnyCodable) -> [OpenClawChatMessageContent]? {
        guard let display = message.dictionaryValue?["openclawDisplayContent"] else { return nil }
        return try? GatewayPayloadDecoding.decode(display, as: [OpenClawChatMessageContent].self)
    }
    #endif

    /// Shows a `/btw` answer or refusal under its question. Only the client that asked holds that question.
    private func showSideReply(_ text: String, runID: String) {
        guard let text = ChatPayloadDecoding.trimmedNonEmptyString(text),
              let questionIndex = self.messages.lastIndex(where: { Self.sideQuestionRunID($0) == runID }),
              !self.sideExchangeMessageIDs.contains(self.messages[questionIndex].id)
        else { return }
        var reply = OpenClawChatMessage(
            role: "assistant",
            content: [OpenClawChatMessageContent(type: "text", text: text)],
            timestamp: Date().timeIntervalSince1970 * 1000,
            stopReason: "stop")
        reply.transcriptRunID = runID
        self.sideQuestionIDsByReplyID[reply.id] = self.messages[questionIndex].id
        var updated = self.messages
        updated.insert(reply, at: questionIndex + 1)
        self.replaceMessages(updated)
    }

    var sideExchangeMessageIDs: Set<UUID> {
        Set(self.sideQuestionIDsByReplyID.keys).union(self.sideQuestionIDsByReplyID.values)
    }

    /// The main conversation's rows. A side question, answered or not, must not start, answer or complete its turns.
    var conversationMessages: [OpenClawChatMessage] {
        self.messages.filter { self.sideQuestionIDsByReplyID[$0.id] == nil && Self.sideQuestionRunID($0) == nil }
    }

    private static func sideQuestionRunID(_ message: OpenClawChatMessage) -> String? {
        guard message.role.lowercased() == "user",
              let key = ChatPayloadDecoding.trimmedNonEmptyString(message.idempotencyKey),
              let text = message.content.lazy.compactMap(\.text).first,
              text.first(where: { !$0.isWhitespace }) == "/",
              text.range(
                  of: #"^\s*/(btw|side)(:|\s|$)"#,
                  options: [.regularExpression, .caseInsensitive]) != nil
        else { return nil }
        return key.hasSuffix(":user") ? String(key.dropLast(":user".count)) : key
    }

    private func appendTerminalReply(_ terminal: OpenClawChatMessage, runId: String?) {
        var message = terminal
        let scope = runMessageScope(for: runId)
        guard self.isCurrentSession(scope.session) else { return }
        self.refreshShownReply(with: message, runID: runId)
        guard let reconciliationKey = Self.finalMessageReconciliationKey(for: message) else { return }
        if message.privateCommandRedactedContent != nil {
            if message.workRunID == nil { message.transcriptRunID = runId }
            if let index = self.canonicalFinalMessageIndex(message, scope: scope) {
                var updated = self.messages
                let canonical = updated[index].retiringPrivateCommandDisplay
                updated[index].content = message.content
                updated[index].privateCommandRedactedContent = canonical.content
                self.replaceMessages(updated)
                return
            }
        }
        if let runId, hasRecordedFinalMessage(runId: runId) {
            return
        }

        if let index = canonicalFinalMessageIndex(message, scope: scope) {
            if let runId {
                // Correlate only after the canonical match, preserving its durable row identity.
                // The final row must share the live run's reading-position key regardless of arrival order.
                if self.messages[index].workRunID == nil {
                    var updated = self.messages
                    updated[index].transcriptRunID = runId
                    replaceMessages(updated)
                }
                self.runMessageScopesByRunID.removeValue(forKey: runId)
            }
            return
        }

        // Only the provisional row joins its live run (reading position and grouping). Stamping before
        // the canonical checks made a run-less canonical session message look foreign: duplicate reply.
        if message.workRunID == nil { message.transcriptRunID = runId }
        replaceMessages(Self.dedupeMessages(self.messages + [message]))
        if self.messages.contains(where: { $0.id == message.id }) {
            self.provisionalFinalMessagesByID[message.id] = ProvisionalFinalMessage(
                reconciliationKey: reconciliationKey,
                runId: runId,
                scope: scope)
        }
        pruneProvisionalFinalMessages()
        pruneRunMessageScopes()
    }

    static func isAssistantMessage(_ message: OpenClawChatMessage) -> Bool {
        message.modelFallback == nil &&
            message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "assistant"
    }

    private static func messageWithTimestampIfNeeded(_ message: OpenClawChatMessage) -> OpenClawChatMessage {
        guard message.timestamp == nil else { return message }
        var timestamped = message
        timestamped.timestamp = Date().timeIntervalSince1970 * 1000
        return timestamped
    }

    func reconcileRunStartup(_ next: ChatRunStartup) {
        guard next.runID == self.liveUsageRunID else { return }
        let reconciled = ChatRunStartup.reconciled(current: self.runStartup, next: next)
        if reconciled != self.runStartup { self.runStartup = reconciled }
    }

    func recordLiveWake(from event: OpenClawAgentEventPayload) {
        guard event.stream == "lifecycle", event.data["phase"]?.stringValue == "start",
              self.liveWake?.runID != event.runId, let startedAt = event.ts,
              let source = event.data["continuation"]?.dictionaryValue?["source"]?.stringValue
        else { return }
        self.liveWake = ChatLiveWake(runID: event.runId, source: source, at: Double(startedAt))
    }

    /// Only output the native UI accepts ends its startup label. History uses the same projection.
    func startupState(for event: OpenClawAgentEventPayload) -> ChatRunStartup? {
        let data = event.data
        switch event.stream {
        case "run_status":
            let phase = data["phase"]?.stringValue
            let state: ChatRunStartup.State?
            if phase == "retrying" {
                guard event.seq != nil else { return nil }
                if let attempt = data["attempt"]?.intValue, let maxAttempts = data["maxAttempts"]?.intValue {
                    state = ChatRunStartup.state(phase: nil, retry: .init(attempt: attempt, maxAttempts: maxAttempts))
                } else if let message = ChatPayloadDecoding.trimmedNonEmptyString(data["message"]?.stringValue) {
                    state = .status(String(message.prefix(256)), retrying: true)
                } else { return nil }
            } else {
                state = ChatRunStartup.state(phase: phase, retry: nil)
            }
            return state.map { ChatRunStartup(runID: event.runId, state: $0, seq: event.seq) }
        case "assistant":
            // History retains the assistant sequence but stores text separately.
            guard self.isApplyingRunSnapshot || data["text"]?.stringValue?.isEmpty == false else { return nil }
            return ChatRunStartup(runID: event.runId, state: .answering, seq: event.seq)
        case "tool":
            guard let phase = data["phase"]?.stringValue,
                  ["start", "input_delta", "result"].contains(phase),
                  data["name"]?.stringValue != nil, let toolCallID = data["toolCallId"]?.stringValue
            else { return nil }
            if phase == "input_delta" {
                guard self.turnToolCallsById[toolCallID] != nil,
                      let diff = data["diff"]?.dictionaryValue,
                      let added = diff["added"]?.intValue, let removed = diff["removed"]?.intValue,
                      added >= 0, removed >= 0
                else { return nil }
            } else if phase == "result" {
                // Snapshot results record historical output. A live result for an unknown call is a no-op.
                guard self.isApplyingRunSnapshot || self.turnToolCallsById[toolCallID] != nil else { return nil }
            }
        case "item":
            if data["kind"]?.stringValue == "preamble" {
                let text = (data["progressText"]?.stringValue ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                let silent = text.trimmingCharacters(in: .whitespacesAndNewlines.union(
                    CharacterSet(charactersIn: "*_`~"))).caseInsensitiveCompare("NO_REPLY") == .orderedSame
                guard !text.isEmpty, !silent,
                      data["phase"]?.stringValue != "start", data["phase"]?.stringValue != "update"
                else { return nil }
            } else {
                guard let item = try? GatewayPayloadDecoding.decode(
                    AnyCodable(data), as: OpenClawAgentActivityItem.self), item.isVisible
                else { return nil }
            }
        case "plan":
            guard self.progressCardStoreAvailable == false, data["phase"]?.stringValue == "update",
                  !Self.parseLegacyProgressCardSteps(data["steps"]).isEmpty
            else { return nil }
        default: return nil
        }
        return ChatRunStartup(runID: event.runId, state: .activity, seq: event.seq)
    }

    private func startsRunInCurrentSession(_ evt: OpenClawAgentEventPayload) -> Bool {
        guard evt.runId != self.sessionId, !self.pendingRuns.contains(evt.runId),
              let sessionKey = evt.sessionKey,
              self.matchesCurrentSessionKey(incoming: sessionKey, agentId: evt.agentId, current: self.sessionKey)
        else { return false }
        return switch evt.stream {
        case "lifecycle": evt.data["phase"]?.stringValue == "start"
        case "assistant", "item", "tool": self.activeSessionEntry()?.hasActiveRun == true
        default: false
        }
    }

    private func handleAgentEvent(_ evt: OpenClawAgentEventPayload) -> Task<Void, Never>? {
        if evt.stream == "usage" {
            self.handleAgentUsageEvent(evt)
            return nil
        }

        if self.startsRunInCurrentSession(evt) { self.adoptRunReportingStatus(evt.runId) }
        let isPendingRun = self.pendingRuns.contains(evt.runId)
        let isAdvertisedRun = self.activeSessionRunIDs.contains(evt.runId)
        let isLegacySessionStream = self.pendingRuns.isEmpty && self.sessionId == evt.runId
        if evt.stream == "lifecycle" {
            guard isPendingRun || isAdvertisedRun || isLegacySessionStream ||
                self.unconfirmedStopRunIDs.contains(evt.runId) else { return nil }
            return self.handleAgentLifecycleEvent(
                evt,
                isPendingRun: isPendingRun,
                isAdvertisedRun: isAdvertisedRun,
                isSelectedRun: self.liveUsageRunID == evt.runId,
                isLegacySessionStream: isLegacySessionStream)
        }

        let isSelectedPendingRun = isPendingRun && self.liveUsageRunID == evt.runId
        if evt.stream == "item", evt.data["kind"]?.value as? String == "preamble" {
            if self.ownsLiveTelemetryRun(evt.runId), let startup = self.startupState(for: evt) {
                self.reconcileRunStartup(startup)
            }
            self.handleAgentNarration(evt)
            return nil
        }
        guard isSelectedPendingRun || isLegacySessionStream else { return nil }
        #if os(iOS)
        // Live reasoning is output: a previous “Waiting for a response” or retry phase is no longer current.
        if evt.stream == "thinking", evt.data["phase"]?.stringValue != "persisted",
           evt.data["text"]?.stringValue?.isEmpty == false || evt.data["delta"]?.stringValue?.isEmpty == false ||
           (evt.data["progressTokens"]?.intValue ?? 0) > 0
        {
            self.reconcileRunStartup(.init(runID: evt.runId, state: .activity, seq: evt.seq))
        }
        #endif
        if let startup = self.startupState(for: evt) { self.reconcileRunStartup(startup) }
        self.recordLiveUpdate(for: evt.runId, carriesText: evt.stream == "assistant")

        switch evt.stream {
        case "assistant":
            if let text = evt.data["text"]?.value as? String {
                self.recordAgentAssistantText(for: evt.runId)
                self.updateActiveSessionRunWithoutChatSnapshot(false)
                if evt.data["itemId"]?.value as? String == "cli-assistant:\(evt.runId)" {
                    self.updateCLIAssistantText(text, runID: evt.runId)
                } else {
                    self.updateStreamingAssistantText(text, runID: evt.runId)
                }
            }
        case "plan":
            // Released Gateways through v2026.8.x lack progressCard.get and only emit stream:"plan".
            // Rendering these only when the store is known-absent keeps a dual-emitting Gateway from
            // fighting the durable card. SUNSET 2026-10-18: this fallback is a fixed cutover window,
            // not a permanent contract. On that date delete it together with the Gateway's legacy
            // stream:"plan" dual-emit and the Android twin in ChatController.kt. Tracked: #125639.
            guard self.progressCardStoreAvailable == false else { return nil }
            guard evt.data["phase"]?.value as? String == "update" else { return nil }
            let steps = Self.parseLegacyProgressCardSteps(evt.data["steps"])
            guard !steps.isEmpty else {
                self.clearProgressCard()
                return nil
            }
            self.legacyProgressCardRevision &+= 1
            let explanation = (evt.data["explanation"]?.value as? String)?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            self.applyProgressCard(ProgressCard(
                sessionkey: self.sessionKey,
                revision: self.legacyProgressCardRevision,
                updatedat: evt.ts ?? 0,
                markdown: explanation?.isEmpty == false ? explanation : nil,
                steps: steps))
        case "item":
            self.updateTurnToolCalls { Self.applyActivityItem(evt, to: &$0) }
        case "tool":
            self.updateTurnToolCalls { self.applyToolEvent(evt, to: &$0) }
        default:
            break
        }
        return nil
    }

    private func handleAgentUsageEvent(_ evt: OpenClawAgentEventPayload) {
        guard let sequence = evt.seq,
              let outputTokens = evt.data["outputTokens"]?.value as? Int
        else {
            return
        }
        self.acceptLiveRunSequence(
            runID: evt.runId,
            sequence: sequence,
            outputTokens: outputTokens)
    }

    private func handleAgentLifecycleEvent(
        _ evt: OpenClawAgentEventPayload,
        isPendingRun: Bool,
        isAdvertisedRun: Bool,
        isSelectedRun: Bool,
        isLegacySessionStream: Bool) -> Task<Void, Never>?
    {
        let phase = Self.lowercasedAgentEventString(evt.data["phase"])
        let status = Self.lowercasedAgentEventString(evt.data["status"])
        let aborted = Self.agentEventBool(evt.data["aborted"])
        let isFailure =
            phase == "error" || phase == "failed" || phase == "aborted" ||
            status == "error" || status == "failed" || status == "aborted"
        let isSuccessfulStatus =
            status == "ok" || status == "success" || status == "succeeded" ||
            status == "complete" || status == "completed"
        let isTerminalPhase = phase == "end" || phase == "complete" || phase == "completed"

        if phase == "start" {
            guard let sequence = evt.seq else { return nil }
            if self.acceptLiveRunSequence(runID: evt.runId, sequence: sequence) { self.recordLiveWake(from: evt) }
            return nil
        }
        guard isTerminalPhase || isFailure || aborted || isSuccessfulStatus else { return nil }
        #if os(iOS)
        // Accepting this stop creates live run state, so check what started before it. The Gateway sends
        // startedAt only for a run that executed, even if this client never saw its output.
        let startedBeforeStop = (self.runStarted(evt.runId) || evt.data["startedAt"] != nil) &&
            evt.data["executionStarted"]?.boolValue != false
        let stopsRun = !isLegacySessionStream &&
            (aborted || [phase, status].contains("aborted") || status == "cancelled" || status == "canceled") &&
            !Self.isTimeout(Self.lowercasedAgentEventString(evt.data["stopReason"]))
        if self.unconfirmedStopRunIDs.remove(evt.runId) != nil, stopsRun, startedBeforeStop {
            self.appendInterruptedReply(run: evt.runId, started: true)
        }
        #endif
        let acceptedLifecycle = if isLegacySessionStream {
            true
        } else if let sequence = evt.seq {
            self.acceptLiveRunSequence(runID: evt.runId, sequence: sequence)
        } else {
            isPendingRun || isAdvertisedRun || isSelectedRun
        }
        guard acceptedLifecycle else { return nil }

        #if os(iOS)
        // A legacy stream carries the session ID, not a run ID, so it keeps the stop notice instead of a row.
        let interrupted = stopsRun && startedBeforeStop
        if interrupted { self.appendInterruptedReply(run: evt.runId, started: true) }
        #else
        let interrupted = false
        #endif
        self.invalidateHistorySnapshots()
        if isPendingRun, isFailure, !aborted {
            self.lifecycleFailedLocalRunIDs.append(evt.runId)
            self.lifecycleFailedLocalRunIDs = Array(self.lifecycleFailedLocalRunIDs.suffix(8))
        }
        if isPendingRun {
            self.retirePendingRun(
                evt.runId,
                hapticEvent: interrupted ? nil : (isFailure || aborted ? .runFailed : .runCompleted))
        } else if !isLegacySessionStream || evt.seq == nil {
            // Sequenced legacy streams carry a session ID.
            self.retireTerminalRun(evt.runId)
        }
        guard isSelectedRun || isLegacySessionStream else {
            self.refreshSessions(limit: 50)
            return nil
        }

        self.updateActiveSessionRunWithoutChatSnapshot(false)
        if !interrupted, isFailure || aborted {
            #if os(iOS)
            if aborted {
                self.errorText = Self.agentLifecycleErrorMessage(evt, aborted: true)
            } else {
                self.showFailedReply(runID: evt.runId)
            }
            #else
            self.errorText = Self.agentLifecycleErrorMessage(evt, aborted: aborted)
            #endif
        }
        let context = self.beginHistoryRequest()
        self.applyDeferredExternalStateIfReady()
        return self.clearStreamingActivityAfterHistory(context, endedRun: evt.runId)
    }

    /// Words the transcript already records leave with the run. Otherwise a finished run keeps its
    /// live words until the history read after it, whose durable row replaces them in one update
    /// (`liveText` hides recorded words). Clearing them at a terminal event that carried no reply
    /// left the turn with neither for that round trip; the transcript collapsed and lost its
    /// scroll position.
    private func clearStreamingActivityAfterHistory(
        _ context: HistoryRequest,
        endedRun runID: String) -> Task<Void, Never>
    {
        #if os(iOS)
        let waitingForToolReceipts = !self.toolActivities.isEmpty
        #else
        // CLI narration adopts its following call from the post-run history.
        let waitingForToolReceipts = self.cliAssistantStream != nil && !self.toolActivities.isEmpty
        #endif
        if !waitingForToolReceipts, self.liveText(self.streamingAssistantText) == nil {
            self.clearStreamingActivity(ofEndedRun: runID)
        }
        return Task {
            _ = await self.refreshHistoryAfterRun(historyRequest: context)
            // A run started meanwhile owns the live text now.
            guard self.isCurrentSession(context.session), !self.hasBlockingRunActivity else { return }
            #if os(iOS)
            // A stopped run's visible steps stay, settled, until history records their calls.
            if self.messages.last?.isInterruptedReply == true {
                self.settleToolActivities(ofStoppedRun: runID)
                return
            }
            #endif
            self.clearStreamingActivity(ofEndedRun: runID)
        }
    }

    private static func lowercasedAgentEventString(_ value: AnyCodable?) -> String? {
        (value?.value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private static func agentEventBool(_ value: AnyCodable?) -> Bool {
        if let boolValue = value?.value as? Bool {
            return boolValue
        }
        guard let stringValue = lowercasedAgentEventString(value) else {
            return false
        }
        return stringValue == "true" || stringValue == "yes" || stringValue == "1"
    }

    /// Plain words for the screen; the agent's own error text goes to the log.
    private static func agentLifecycleErrorMessage(_ evt: OpenClawAgentEventPayload, aborted: Bool) -> String {
        if aborted {
            return String(localized: "The reply was stopped.")
        }
        for key in ["error", "message"] {
            if let message = evt.data[key]?.value as? String,
               !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            {
                chatUILogger.error("agent run failed: \(message, privacy: .public)")
                break
            }
        }
        return String(localized: "Couldn’t finish the reply.")
    }

    func finishPendingRunAfterTerminalOkSendAck(_ response: OpenClawChatSendResponse) {
        self.retirePendingRun(response.runId, hapticEvent: .runCompleted)
        self.clearStreamingActivity(ofEndedRun: response.runId)
    }

    func finishPendingRunIfTerminalSendAck(_ response: OpenClawChatSendResponse) -> Bool {
        guard response.status == "timeout" || response.status == "error" else { return false }
        self.removePendingLocalUserEcho(for: response.runId)
        self.clearStreamingActivity(ofEndedRun: response.runId)
        self.errorText = String(localized: "Couldn’t send your message.")
        self.retirePendingRun(response.runId, hapticEvent: .runFailed)
        self.logDiagnostic(
            "chat.ui send terminal ack sessionKey=\(self.sessionKey) "
                + "runId=\(response.runId) status=\(response.status)")
        return true
    }

    func removePendingLocalUserEcho(for runId: String) {
        guard let messageID = pendingLocalUserEchoMessageIDsByRunID[runId] else { return }
        self.removeMessage(id: messageID)
        self.pendingLocalUserEchoMessageIDsByRunID[runId] = nil
    }

    private func refreshIfPending(
        runId: String,
        sessionSnapshot: SessionSnapshot,
        armID: UInt64,
        after timestamp: Double?,
        terminalState: OpenClawChatRunTerminalState? = nil,
        allowNoOutputCompletion: Bool = false) async -> Bool
    {
        guard self.isCurrentPendingRunOwner(
            runId: runId,
            sessionSnapshot: sessionSnapshot,
            armID: armID)
        else {
            return false
        }
        let historyContext = self.beginHistoryRequest(for: sessionSnapshot)
        let refresh = await refreshHistoryAfterRun(historyRequest: historyContext)
        guard self.isCurrentPendingRunOwner(
            runId: runId,
            sessionSnapshot: sessionSnapshot,
            armID: armID)
        else { return false }
        // Live events advance ownership while history is in flight. A superseded snapshot
        // must not let message shape retire a run the gateway still reports in flight.
        if refresh.applied, !refresh.runSnapshotApplied { return true }
        if case let .failed(message)? = terminalState {
            if refresh.applied,
               !refresh.hasInFlightRun,
               let timestamp,
               self.clearPendingRunIfAssistantMessagePresent(runId: runId, after: timestamp)
            {
                return false
            }
            chatUILogger.error("chat run failed: \(message, privacy: .public)")
            #if os(iOS)
            self.showFailedReply(runID: runId)
            #else
            self.errorText = String(localized: "Couldn’t finish the reply.")
            #endif
            self.retirePendingRun(runId, hapticEvent: .runFailed)
            self.clearStreamingActivity(ofEndedRun: runId)
            return false
        }
        if refresh.applied, refresh.supportsInFlightRunState {
            if refresh.hasInFlightRun {
                return true
            }
            if refresh.sessionHasActiveRun,
               Self.hasUnansweredLatestUser(in: self.conversationMessages)
            {
                // A session-level active bit cannot identify a new chat run,
                // but it is enough to retain the run ID this client already owns.
                self.clearStreamingActivity()
                return true
            }
        }
        guard !refresh.hasInFlightRun else { return true }
        if let timestamp,
           self.clearPendingRunIfAssistantMessagePresent(runId: runId, after: timestamp)
        {
            return false
        }
        if refresh.applied, terminalState == .completed, allowNoOutputCompletion {
            self.retirePendingRun(runId, hapticEvent: .runCompleted)
            self.clearStreamingActivity(ofEndedRun: runId)
            return false
        }
        return true
    }

    private func isCurrentPendingRunOwner(
        runId: String,
        sessionSnapshot: SessionSnapshot,
        armID: UInt64) -> Bool
    {
        self.isCurrentSession(sessionSnapshot) &&
            self.pendingRuns.contains(runId) &&
            self.pendingRunOwnerArmIDs[runId] == armID
    }

    @discardableResult
    func clearPendingRunIfAssistantMessagePresent(runId: String, after timestamp: Double) -> Bool {
        guard let hapticEvent = assistantHapticEvent(after: timestamp) else { return false }
        self.retirePendingRun(runId, hapticEvent: hapticEvent)
        self.clearStreamingActivity(ofEndedRun: runId)
        return true
    }

    static func hasUnansweredLatestUser(in messages: [OpenClawChatMessage]) -> Bool {
        guard let lastUserIndex = messages.lastIndex(where: { $0.role.lowercased() == "user" }) else { return false }
        return !self.hasAssistantMessage(after: lastUserIndex, in: messages)
    }

    static func latestUserTurn(in messages: [OpenClawChatMessage]) -> LatestUserTurn? {
        guard let lastUserIndex = messages.lastIndex(where: { $0.role.lowercased() == "user" }) else {
            return nil
        }
        return self.userTurn(at: lastUserIndex, in: messages)
    }

    static func userTurn(
        at userIndex: [OpenClawChatMessage].Index,
        in messages: [OpenClawChatMessage]) -> LatestUserTurn?
    {
        guard messages.indices.contains(userIndex),
              messages[userIndex].role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "user"
        else {
            return nil
        }
        let refreshKey = self.userRefreshIdentityKey(for: messages[userIndex])
        let occurrence = refreshKey.map { key in
            messages[...userIndex].count { self.userRefreshIdentityKey(for: $0) == key }
        } ?? 0
        return LatestUserTurn(
            idempotencyKey: ChatPayloadDecoding.trimmedNonEmptyString(messages[userIndex].idempotencyKey),
            refreshKey: refreshKey,
            occurrence: occurrence,
            timestamp: messages[userIndex].timestamp)
    }

    static func hasAnsweredUser(
        _ user: LatestUserTurn,
        in messages: [OpenClawChatMessage])
        -> Bool
    {
        // Hooks may transform persisted user content while preserving this key.
        // Prefer the durable turn identity so a completed refresh rejects older history.
        if let idempotencyKey = user.idempotencyKey {
            guard let userIndex = messages.lastIndex(where: { message in
                message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "user" &&
                    ChatPayloadDecoding.trimmedNonEmptyString(message.idempotencyKey) == idempotencyKey
            }) else {
                return false
            }
            return self.hasAssistantMessage(after: userIndex, in: messages)
        }
        guard let refreshKey = user.refreshKey else { return false }
        var occurrence = 0
        var latestMatchingUserIndex: [OpenClawChatMessage].Index?
        for (index, message) in messages.enumerated() {
            guard userRefreshIdentityKey(for: message) == refreshKey else { continue }
            occurrence += 1
            latestMatchingUserIndex = index
            guard occurrence == user.occurrence else { continue }
            return self.hasAssistantMessage(after: index, in: messages)
        }
        guard let latestMatchingUserIndex,
              messages.lastIndex(where: { $0.role.lowercased() == "user" }) == latestMatchingUserIndex
        else {
            return false
        }
        if let requestTimestamp = user.timestamp,
           let latestTimestamp = messages[latestMatchingUserIndex].timestamp,
           latestTimestamp < requestTimestamp
        {
            return false
        }
        return self.hasAssistantMessage(after: latestMatchingUserIndex, in: messages)
    }

    private static func hasAssistantMessage(
        after userIndex: [OpenClawChatMessage].Index,
        in messages: [OpenClawChatMessage]) -> Bool
    {
        let nextIndex = messages.index(after: userIndex)
        return messages[nextIndex...].contains { message in
            guard self.isAssistantMessage(message), message.streamSegmentID == nil else { return false }
            let text = message.content.compactMap(\.text).joined(separator: "\n")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return !text.isEmpty || message.errorMessage != nil
        }
    }

    private static func assistantHapticEvent(
        for message: OpenClawChatMessage) -> OpenClawChatHaptics.Event?
    {
        guard self.isAssistantMessage(message), message.streamSegmentID == nil else { return nil }
        let text = message.content.compactMap(\.text).joined(separator: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty || message.errorMessage != nil else { return nil }
        let stopReason = message.stopReason?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return stopReason == "error" || stopReason == "aborted" ? .runFailed : .runCompleted
    }

    func assistantHapticEventAfterLatestUser() -> OpenClawChatHaptics.Event? {
        let messages = self.conversationMessages
        guard let userIndex = messages.lastIndex(where: { $0.role.lowercased() == "user" }) else { return nil }
        return messages[messages.index(after: userIndex)...].reversed().lazy
            .compactMap(Self.assistantHapticEvent).first
    }

    private func assistantHapticEvent(after timestamp: Double) -> OpenClawChatHaptics.Event? {
        self.conversationMessages.reversed().lazy.compactMap { message in
            guard (message.timestamp ?? 0) >= timestamp else { return nil }
            return Self.assistantHapticEvent(for: message)
        }.first
    }

    /// Pull canonical history for every session touched by one route-bound
    /// outbox pass. Background sessions only retire confirmed rows; the
    /// visible session also runs the normal reconciliation/cache pipeline.
    func refreshHistoriesAfterOutboxFlush(
        targets: [OutboxDeliveryTarget: Set<String>],
        routeLease: OpenClawChatTransportRouteLease) async
    {
        let sortedTargets = targets.keys.sorted { lhs, rhs in
            if lhs.deliverySessionKey != rhs.deliverySessionKey {
                return lhs.deliverySessionKey < rhs.deliverySessionKey
            }
            return (lhs.agentID ?? "") < (rhs.agentID ?? "")
        }
        for target in sortedTargets {
            // chat.history accepts up to the native outbox's 50-command capacity per request.
            let connection = self.outboxBranchConnectionGeneration
            let inputRunIDs = Array((targets[target] ?? []).sorted()
                .prefix(OpenClawChatSQLiteTranscriptCache.maxQueuedCommands))
            let visibleRequest = !self.usesWebConversation && matchesCurrentSessionKey(
                incoming: target.presentationSessionKey,
                agentId: target.agentID,
                current: self.sessionKey)
                ? self.beginHistoryRequest()
                : nil
            do {
                if let visibleRequest {
                    // Confirmation reads through this captured socket, so it queues behind
                    // the owner without sharing a different history source.
                    let result = await self.refreshHistory(
                        request: visibleRequest,
                        policy: HistoryRefreshPolicy(canonicalReadID: UUID()),
                        canonicalRead: { cursor in
                            let payload = try await routeLease.requestHistory(
                                sessionKey: target.deliverySessionKey,
                                agentID: target.agentID,
                                cursor: cursor,
                                inputRunIDs: inputRunIDs)
                            if payload.kind == "reset" { return (payload, nil) }
                            let decoded = if payload.kind == "delta" {
                                await Self.decodeHistoryDelta(payload)
                            } else {
                                await Self.decodeMessages(from: payload)
                            }
                            guard let incoming = decoded else { return (payload, nil) }
                            try Task.checkCancellation()
                            self.noteGatewayHeldInputs(payload, asked: inputRunIDs, connection: connection)
                            await self.confirmOutboxCommandsNow(
                                in: incoming,
                                cancelledInputs: payload.cancelledInputs.filter { inputRunIDs.contains($0.key) },
                                consumedEventIDs: payload.consumedInputEventIDs.filter { inputRunIDs.contains($0.key) })
                            return (payload, incoming)
                        })
                    if result.cancelled { return }
                } else {
                    let payload = try await routeLease.requestHistory(
                        sessionKey: target.deliverySessionKey,
                        agentID: target.agentID,
                        inputRunIDs: inputRunIDs)
                    let incoming = await Self.decodeMessages(from: payload)
                    try Task.checkCancellation()
                    self.noteGatewayHeldInputs(payload, asked: inputRunIDs, connection: connection)
                    await confirmOutboxCommandsNow(
                        in: incoming,
                        cancelledInputs: payload.cancelledInputs.filter { inputRunIDs.contains($0.key) },
                        consumedEventIDs: payload.consumedInputEventIDs.filter { inputRunIDs.contains($0.key) })
                }
            } catch is CancellationError {
                // The gateway route changed during confirmation. Keep every
                // unconfirmed row durable for a later matching reconnect.
                return
            } catch {
                self.logDiagnostic(
                    "chat.ui outbox history failed sessionKey=\(target.deliverySessionKey) "
                        + "error=\(error.localizedDescription)")
            }
        }
    }

    private func noteGatewayHeldInputs(
        _ payload: OpenClawChatHistoryPayload,
        asked: [String],
        connection: UInt64)
    {
        let held = payload.heldInputRunIDs.intersection(asked)
        self.gatewayHeldInputRunIDs.subtract(asked)
        self.gatewayHeldInputRunIDs.formUnion(held)
        if self.healthOK, payload.answersInputReceipts, connection == self.outboxBranchConnectionGeneration {
            self.answeredOutboxCommandIDs.formUnion(asked.filter { !payload.hasInputReceipt(for: $0) })
        }
    }

    func canRefreshInvalidatedHistory(_ request: HistoryRequest) -> Bool {
        !Task.isCancelled && self.canApplyHistory(request) &&
            self.historyInvalidationRefresh?.requestID == request.id
    }

    private static func refreshInvalidatedHistory(
        owner: PendingRunOwnerReference,
        request: HistoryRequest) async
    {
        defer {
            if let model = owner.value, model.historyInvalidationRefresh?.requestID == request.id {
                model.historyInvalidationRefresh = nil
            }
        }
        var delayMs = 250
        while let result = await Self.refreshCurrentInvalidatedHistory(owner: owner, request: request),
              let retryAfterMs = result.retryAfterMs
        {
            do {
                try await Task.sleep(for: .milliseconds(max(delayMs, retryAfterMs)))
            } catch {
                return
            }
            delayMs = min(delayMs * 2, 4000)
        }
    }

    private static func refreshCurrentInvalidatedHistory(
        owner: PendingRunOwnerReference,
        request: HistoryRequest) async -> RunHistoryRefreshResult?
    {
        // Release the model before backoff so abandoning a presentation can retire its retry.
        guard let model = owner.value, model.canRefreshInvalidatedHistory(request) else { return nil }
        let result = await model.refreshHistoryAfterRun(historyRequest: request, requireCurrentInvalidation: true)
        guard model.canRefreshInvalidatedHistory(request) else { return nil }
        return result
    }

    func armPendingRunOwner(
        runId: String,
        sessionSnapshot: SessionSnapshot? = nil,
        userMessageTimestamp: Double? = nil)
    {
        self.pendingRunOwnerTasks[runId]?.cancel()
        self.nextPendingRunOwnerArmID &+= 1
        let armID = self.nextPendingRunOwnerArmID
        let scope = self.runMessageScopesByRunID[runId]
        let session = sessionSnapshot ?? scope?.session ?? self.currentSessionSnapshot()
        let timestamp = userMessageTimestamp ?? scope?.latestUserTurn?.timestamp
        self.pendingRunOwnerArmIDs[runId] = armID
        // One arm owns both completion waits and history polling. Rearms cancel
        // every child so stale route/session results cannot retire a successor run.
        let owner = PendingRunOwnerReference(self)
        let transport = self.transport
        self.pendingRunOwnerTasks[runId] = Task {
            await Self.runPendingRunOwner(
                owner: owner,
                runId: runId,
                sessionSnapshot: session,
                userMessageTimestamp: timestamp,
                armID: armID,
                transport: transport)
        }
    }

    private nonisolated static func runPendingRunOwner(
        owner: PendingRunOwnerReference,
        runId: String,
        sessionSnapshot: SessionSnapshot,
        userMessageTimestamp: Double?,
        armID: UInt64,
        transport: any OpenClawChatTransport) async
    {
        await withTaskGroup(of: Void.self) { group in
            group.addTask {
                await Self.observePendingRunCompletion(
                    owner: owner,
                    runId: runId,
                    sessionSnapshot: sessionSnapshot,
                    userMessageTimestamp: userMessageTimestamp,
                    armID: armID,
                    transport: transport)
            }
            group.addTask {
                await Self.pollPendingRunHistory(
                    owner: owner,
                    runId: runId,
                    sessionSnapshot: sessionSnapshot,
                    userMessageTimestamp: userMessageTimestamp,
                    armID: armID)
            }
            _ = await group.next()
            group.cancelAll()
        }
    }

    private nonisolated static func observePendingRunCompletion(
        owner: PendingRunOwnerReference,
        runId: String,
        sessionSnapshot: SessionSnapshot,
        userMessageTimestamp: Double?,
        armID: UInt64,
        transport: any OpenClawChatTransport) async
    {
        var terminalState: OpenClawChatRunTerminalState?
        var completedObservedAtMs: Double?
        while let timeoutMs = await Self.pendingRunWaitTimeout(
            owner: owner,
            runId: runId,
            sessionSnapshot: sessionSnapshot,
            armID: armID)
        {
            let observation = await transport.waitForRunCompletion(
                runId: runId,
                timeoutMs: timeoutMs)
            if case let .terminal(observedTerminalState) = observation {
                terminalState = observedTerminalState
                if observedTerminalState == .completed, completedObservedAtMs == nil {
                    completedObservedAtMs = Date().timeIntervalSince1970 * 1000
                }
            }
            let effectiveObservation = terminalState.map(OpenClawChatRunObservation.terminal) ?? observation
            guard let retryDelayMs = await Self.processPendingRunObservation(
                owner: owner,
                runId: runId,
                sessionSnapshot: sessionSnapshot,
                userMessageTimestamp: userMessageTimestamp,
                armID: armID,
                observation: effectiveObservation,
                completedObservedAtMs: completedObservedAtMs)
            else { return }
            do {
                try await Task.sleep(nanoseconds: retryDelayMs * 1_000_000)
            } catch {
                return
            }
        }
    }

    private static func pendingRunWaitTimeout(
        owner: PendingRunOwnerReference,
        runId: String,
        sessionSnapshot: SessionSnapshot,
        armID: UInt64) -> Int?
    {
        guard let model = owner.value,
              model.isCurrentPendingRunOwner(
                  runId: runId,
                  sessionSnapshot: sessionSnapshot,
                  armID: armID)
        else { return nil }
        return Int(model.pendingRunWaitTimeoutMs)
    }

    private static func processPendingRunObservation(
        owner: PendingRunOwnerReference,
        runId: String,
        sessionSnapshot: SessionSnapshot,
        userMessageTimestamp: Double?,
        armID: UInt64,
        observation: OpenClawChatRunObservation,
        completedObservedAtMs: Double?) async -> UInt64?
    {
        guard let model = owner.value,
              model.isCurrentPendingRunOwner(
                  runId: runId,
                  sessionSnapshot: sessionSnapshot,
                  armID: armID)
        else { return nil }
        let terminalState: OpenClawChatRunTerminalState?
        switch observation {
        case let .terminal(state):
            terminalState = state
        case let .sideReply(text):
            // The live event was missed. The reply settles this run; history has nothing to add.
            model.showSideReply(text, runID: runId)
            model.retirePendingRun(runId, hapticEvent: .runCompleted)
            return nil
        case .checkAgain:
            terminalState = nil
        case .unavailable:
            return model.pendingRunUnavailableRetryMs
        }
        let allowNoOutputCompletion = terminalState != nil && completedObservedAtMs.map {
            (Date().timeIntervalSince1970 * 1000) - $0 >= Double(model.pendingRunTerminalHistoryGraceMs)
        } == true
        let shouldContinue = await model.refreshIfPending(
            runId: runId,
            sessionSnapshot: sessionSnapshot,
            armID: armID,
            after: userMessageTimestamp,
            terminalState: terminalState,
            allowNoOutputCompletion: allowNoOutputCompletion)
        return shouldContinue ? model.pendingRunTerminalRetryMs : nil
    }

    private nonisolated static func pollPendingRunHistory(
        owner: PendingRunOwnerReference,
        runId: String,
        sessionSnapshot: SessionSnapshot,
        userMessageTimestamp: Double?,
        armID: UInt64) async
    {
        var delayIndex = 0
        while let delayMs = await Self.pendingRunRefreshDelay(
            owner: owner,
            runId: runId,
            sessionSnapshot: sessionSnapshot,
            armID: armID,
            delayIndex: delayIndex)
        {
            delayIndex += 1
            do {
                try await Task.sleep(nanoseconds: delayMs * 1_000_000)
            } catch {
                return
            }
            let shouldContinue = await Self.refreshPendingRunOwner(
                owner: owner,
                runId: runId,
                sessionSnapshot: sessionSnapshot,
                armID: armID,
                after: userMessageTimestamp)
            guard shouldContinue else { return }
        }
    }

    private static func pendingRunRefreshDelay(
        owner: PendingRunOwnerReference,
        runId: String,
        sessionSnapshot: SessionSnapshot,
        armID: UInt64,
        delayIndex: Int) -> UInt64?
    {
        guard let model = owner.value,
              model.isCurrentPendingRunOwner(
                  runId: runId,
                  sessionSnapshot: sessionSnapshot,
                  armID: armID)
        else { return nil }
        return delayIndex < model.pendingRunRefreshDelaysMs.count
            ? model.pendingRunRefreshDelaysMs[delayIndex]
            : model.pendingRunSteadyRefreshDelayMs
    }

    private static func refreshPendingRunOwner(
        owner: PendingRunOwnerReference,
        runId: String,
        sessionSnapshot: SessionSnapshot,
        armID: UInt64,
        after timestamp: Double?) async -> Bool
    {
        guard let model = owner.value else { return false }
        return await model.refreshIfPending(
            runId: runId,
            sessionSnapshot: sessionSnapshot,
            armID: armID,
            after: timestamp)
    }

    func clearPendingRun(
        _ runId: String,
        hapticEvent: OpenClawChatHaptics.Event? = nil)
    {
        self.clearLiveRunState(for: runId)
        self.removePendingRun(runId, hapticEvent: hapticEvent)
    }

    func retirePendingRun(
        _ runId: String,
        hapticEvent: OpenClawChatHaptics.Event? = nil)
    {
        self.retireTerminalRun(runId)
        self.removePendingRun(runId, hapticEvent: hapticEvent)
    }

    private func removePendingRun(
        _ runId: String,
        hapticEvent: OpenClawChatHaptics.Event?)
    {
        let wasPending = self.pendingRuns.contains(runId)
        self.pendingRuns.remove(runId)
        self.pendingLocalUserEchoMessageIDsByRunID[runId] = nil
        self.pendingRunOwnerTasks[runId]?.cancel()
        self.pendingRunOwnerTasks[runId] = nil
        self.pendingRunOwnerArmIDs[runId] = nil
        if wasPending {
            if self.pendingRuns.isEmpty, let hapticEvent {
                self.haptics.perform(hapticEvent)
            }
        }
    }

    func clearPendingRuns(hapticEvent: OpenClawChatHaptics.Event? = nil) {
        let hadPendingRuns = !self.pendingRuns.isEmpty
        for runId in self.pendingRuns {
            self.pendingRunOwnerTasks[runId]?.cancel()
            self.clearLiveRunState(for: runId)
        }
        self.pendingRunOwnerTasks.removeAll()
        self.pendingRunOwnerArmIDs.removeAll()
        self.pendingRuns.removeAll()
        self.pendingLocalUserEchoMessageIDsByRunID.removeAll()
        if hadPendingRuns, let hapticEvent {
            self.haptics.perform(hapticEvent)
        }
    }
}
