import Foundation

// Offline transcript cache integration. The cache only pre-paints cold opens
// and covers offline browsing; live gateway responses are always the source
// of truth and replace cached rows wholesale.

extension OpenClawChatViewModel {
    /// True once the open chat has applied a live history response, cached rows or not. Hosts use
    /// it to tell a chat that is still connecting or loading from one that has loaded.
    public var hasLoadedLiveHistory: Bool {
        self.hasAppliedLiveHistory
    }

    /// The presenter must prove the same Gateway/account before calling. The old transport must
    /// already be detached. Only display rows cross the handoff; fresh history owns all live state.
    public func inheritTranscriptPresentation(from previous: OpenClawChatViewModel) {
        guard previous.isTransportDetached, !self.isTransportDetached,
              self.messages.isEmpty, !self.hasAppliedLiveHistory,
              previous.canRetainTranscriptPresentation(
                  sessionKey: self.sessionKey,
                  agentID: self.activeAgentId,
                  routingContract: self.sessionRoutingContract)
        else { return }
        self.replaceMessages(previous.retainedTranscriptPresentation)
        self.transcriptPresentationTarget = previous.transcriptPresentationTarget
        self.isShowingCachedTranscript = !self.messages.isEmpty
    }

    func recordTranscriptPresentationTarget(from payload: OpenClawChatHistoryPayload, isDelta: Bool) {
        if let key = ChatPayloadDecoding.trimmedNonEmptyString(payload.sessionInfo?.key),
           let agentID = ChatPayloadDecoding.trimmedNonEmptyString(payload.sessionInfo?.agentId)
        {
            self.transcriptPresentationTarget = OpenClawChatSessionTarget(
                sessionKey: OpenClawChatSessionKey.comparisonKey(key), agentID: agentID.lowercased())
        } else if !isDelta {
            self.transcriptPresentationTarget = nil
        }
    }

    var retainedTranscriptPresentation: [OpenClawChatMessage] {
        // Queued rows need their durable outbox status, which the new owner restores itself.
        self.transcriptMessages.filter { self.outboxCommandIDsByMessageID[$0.id] == nil }
            .map(\.retiringPrivateCommandDisplay)
    }

    func canRetainTranscriptPresentation(
        sessionKey: String, agentID: String?, routingContract: String?) -> Bool
    {
        guard let previous = self.transcriptPresentationTarget,
              let routing = OpenClawChatSessionRoutingContract.parse(routingContract)
        else { return false }
        let target = OpenClawChatSendOwnership.Scope(
            sessionKey: sessionKey,
            agentID: agentID,
            scope: routing.scope,
            mainKey: routing.mainKey,
            defaultAgentID: routing.defaultAgentID)
        return previous.sessionKey == target.sessionKey && previous.agentID == target.agentID
    }

    func appendMessage(_ message: OpenClawChatMessage) {
        self.messages.append(message)
        self.markTimelineChanged()
    }

    func removeMessage(id: UUID) {
        let previousCount = self.messages.count
        self.messages.removeAll { $0.id == id }
        if self.messages.count != previousCount {
            self.markTimelineChanged()
        }
    }

    struct SessionSnapshot: Equatable {
        var key: String
        var generation: UInt64
        var agentID: String?
        var deliveryAgentID: String?
        var sessionRoutingContract: String?
    }

    func replaceMessages(
        _ messages: [OpenClawChatMessage], narrationSettled: Bool = false, restoringCache: Bool = false)
    {
        // Do not publish a narration mutation for an unchanged history response.
        var narration = self.narration
        let reconciled = narration.reconcile(messages, settled: narrationSettled)
        if reconciled.changed { self.narration = narration }
        guard self.messages != reconciled.messages || reconciled.changed else { return }
        self.retireStreamingSource(for: reconciled.messages)
        if let cut = reconciled.messages.last(where: \.isTruncated),
           let shown = self.messages.last(where: { $0.id == cut.id }), !shown.isTruncated
        {
            self.shownReply = shown
        }
        self.seedInputHistory(from: reconciled.messages, restoringCache: restoringCache)
        self.messages = reconciled.messages
        if reconciled.messages.isEmpty { self.clearCachedFullMessages() }
        #if os(iOS)
        self.retireRecordedStoppedTools()
        #endif
        self.flushPendingStreamingAssistantDisplay()
        self.markTimelineChanged()
    }

    /// Consume each fresh owned final once: a history refresh must not retire a later follow-up.
    func retireStreamingSource(for messages: [OpenClawChatMessage]) {
        guard let runID = self.streamingAssistantRunID, let raw = self.streamingAssistantText else { return }
        let boundary = messages.lastIndex { self.streamingPriorMessageIDs.contains($0.id) }
        guard self.streamingPriorMessageIDs.isEmpty || boundary != nil else { return }
        let start = boundary.map { messages.index(after: $0) } ?? messages.startIndex
        for message in messages[start...] where message.isCompletedReply &&
            (message.workRunID == runID || self.provisionalFinalMessagesByID[message.id]?.runId == runID)
        {
            guard self.streamingRetiredFinalIDs.insert(message.id).inserted else { continue }
            self.streamingRetiredSource = (message.id, raw, self.displayedStreamingAssistantTextUntracked)
            self.shownReply = OpenClawChatMessage(
                id: message.id, role: "assistant", content: [.init(type: "text", text: raw)], timestamp: nil)
        }
    }

    func refreshShownReply(with final: OpenClawChatMessage, runID: String?) {
        guard let id = self.shownReply?.id, !final.isTruncated, final.inlinePreview().content == final.content,
              let row = self.messages.first(where: { $0.id == id }),
              row.workRunID == nil || row.workRunID == runID else { return }
        self.shownReply = final
        self.shownReply?.id = id
    }

    func shownReply(for message: OpenClawChatMessage) -> OpenClawChatMessage? {
        self.shownReply?.id == message.id ? self.shownReply : nil
    }

    /// A structural read must not subscribe the whole transcript to every new word.
    var liveAssistantTextShape: String? {
        _ = self.liveTextShape
        return self.liveText(self.displayedStreamingAssistantTextUntracked)
    }

    var hasStreamingAssistantText: Bool {
        _ = self.liveTextShape
        return self.displayedStreamingAssistantTextUntracked != nil
    }

    func streamingTextShape(_ text: String?) -> AssistantTextParser.Visibility? {
        guard let text else { return nil }
        guard let live = self.liveText(text) else { return .empty }
        return AssistantTextParser.visibility(in: live)
    }

    func liveText(_ streaming: String?) -> String? {
        guard let text = streaming else { return nil }
        let live = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !live.isEmpty else { return text }
        // Exact recorded text also covers narration and durable-before-stream delivery.
        // Only the partial-prefix case below needs a newly arrived completed reply.
        let alreadyRemoved = self.messageIDsBeforeHeldReply
        let exact = self.transcriptMessages.reversed().prefix { $0.role.lowercased() != "user" }.contains {
            $0.role.lowercased() == "assistant" && $0.rawText == live && !alreadyRemoved.contains($0.id) &&
                (self.streamingAssistantRunID == nil || ($0.workRunID == nil && alreadyRemoved.isEmpty) ||
                    $0.workRunID == self.streamingAssistantRunID)
        }
        if exact { return nil }
        if let retired = self.streamingRetiredSource, !alreadyRemoved.contains(retired.finalID),
           self.messages.contains(where: { $0.id == retired.finalID && $0.isCompletedReply }),
           retired.raw.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix(live) ||
           retired.displayed?.trimmingCharacters(in: .whitespacesAndNewlines) == live
        {
            return nil
        }
        if let runID = self.streamingAssistantRunID {
            // Durable output may overtake the display pacer. Run ownership, not
            // equality with its partial string, identifies the superseded copy.
            // Exclude existing rows so a reused run ID cannot hide a new answer.
            let boundary = self.messages.lastIndex { self.streamingPriorMessageIDs.contains($0.id) }
            guard self.streamingPriorMessageIDs.isEmpty || boundary != nil else { return text }
            let start = boundary.map { self.messages.index(after: $0) } ?? self.messages.startIndex
            let recorded = self.messages[start...].contains { message in
                #if os(iOS)
                // An interrupted row ends its run, whatever part of the live words it shows.
                let settled = message
                    .isInterruptedReply || (message.isCompletedReply && message.rawText.hasPrefix(live))
                #else
                let settled = message.isCompletedReply && message.rawText.hasPrefix(live)
                #endif
                return settled && !alreadyRemoved.contains(message.id) &&
                    (message.workRunID == runID || self.provisionalFinalMessagesByID[message.id]?.runId == runID)
            }
            return recorded ? nil : text
        }
        return text
    }

    nonisolated static func durableSessionCacheProjection(
        _ session: OpenClawChatSessionEntry) -> OpenClawChatSessionEntry
    {
        var projected = session
        let wasActive =
            projected.hasActiveRun == true ||
            projected.activeRunIds?.isEmpty == false ||
            projected.hasActiveSubagentRun == true ||
            projected.status?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "running"
        projected.hasActiveRun = nil
        projected.activeRunIds = nil
        projected.hasActiveSubagentRun = nil
        if wasActive {
            projected.startedAt = nil
            projected.status = nil
        }
        return projected
    }

    func persistTranscriptToCache(
        session: SessionSnapshot,
        activeEntryID: String? = nil,
        messages: [OpenClawChatMessage],
        canonicalMessageIdempotencyKeys: Set<String>)
    {
        let transcriptCache = self.transcriptCache
        let outbox = self.outbox
        let scope = outbox == nil ? nil : self.outboxBranchScope(for: session)
        let tip = scope == nil ? nil : ChatPayloadDecoding.trimmedNonEmptyString(activeEntryID)
            ?? Self.transcriptLeafEntryID(in: messages)
        guard transcriptCache != nil || tip != nil else { return }
        let branchStateTask: Task<OpenClawChatOutboxBranchState?, Never>? = if let outbox, let scope, tip != nil {
            Task { await outbox.branchState(for: scope) }
        } else {
            nil
        }
        // Chain writes so an older snapshot can never land after a newer one;
        // detached tasks alone give no ordering guarantee across awaits.
        let confirmedOlderIDs = self.olderHistoryMessageIDs.subtracting(self.provisionalOlderHistoryIDs)
        let previous = pendingCacheWriteTask
        pendingCacheWriteTask = Task.detached {
            await previous?.value
            if let transcriptCache {
                let redacted = messages.contains { $0.privateCommandRedactedContent != nil }
                    ? messages.map(\.retiringPrivateCommandDisplay) : messages
                let agentID = await Self.transcriptCacheAgentID(
                    sessionKey: session.key,
                    agentID: session.deliveryAgentID)
                if let store = transcriptCache as? OpenClawChatSQLiteTranscriptCache {
                    await store.storeCanonicalTranscript(
                        sessionKey: session.key,
                        agentID: agentID,
                        messages: redacted,
                        canonicalMessageIdempotencyKeys: canonicalMessageIdempotencyKeys,
                        confirmedOlderIDs: confirmedOlderIDs)
                } else {
                    await transcriptCache.storeCanonicalTranscript(
                        sessionKey: session.key,
                        agentID: agentID,
                        messages: redacted,
                        canonicalMessageIdempotencyKeys: canonicalMessageIdempotencyKeys)
                }
            }
            if let outbox,
               let scope,
               let tip,
               let branchStateTask,
               let expectedEpoch = await branchStateTask.value?.epoch
            {
                _ = await outbox.updateLastActiveLeafEntryID(
                    tip,
                    expectedEpoch: expectedEpoch,
                    for: scope)
            }
        }
    }

    static func transcriptLeafEntryID(in messages: some BidirectionalCollection<OpenClawChatMessage>) -> String? {
        messages.reversed().lazy.compactMap(\.branchEntryID).first
    }

    func saveFetchedSessions(
        _ sessions: [OpenClawChatSessionEntry],
        isWholeRoster: Bool,
        isCutOff: Bool,
        session: SessionSnapshot) async
    {
        guard isWholeRoster else { return }
        #if os(iOS)
        if isCutOff, let transcriptCache {
            await self.pendingCacheWriteTask?.value
            var saved = await transcriptCache.loadSessions(agentID: session.deliveryAgentID)
            if saved.isEmpty {
                self.persistSessionsToCache(sessions, agentID: session.deliveryAgentID)
                await self.pendingCacheWriteTask?.value
                saved = await transcriptCache.loadSessions(agentID: session.deliveryAgentID)
            }
            if !saved.isEmpty {
                await self.fetchSessions(limit: Self.sessionListFetchLimit, sessionSnapshot: session)
            }
            return
        }
        #endif
        self.persistSessionsToCache(sessions, agentID: session.deliveryAgentID)
    }

    func persistSessionsToCache(_ sessions: [OpenClawChatSessionEntry], agentID: String?) {
        guard let transcriptCache else { return }
        let durableSessions = sessions.map(Self.durableSessionCacheProjection)
        let previous = pendingCacheWriteTask
        pendingCacheWriteTask = Task.detached {
            await previous?.value
            await transcriptCache.storeSessions(durableSessions, agentID: agentID)
        }
    }

    /// Cache-first cold open: pre-paint the cached transcript/session list
    /// while the live requests are in flight (or failing while offline).
    /// Live history replaces the painted rows wholesale via the normal
    /// applyHistoryPayload reconciliation path.
    func paintFromCacheIfNeeded(session: SessionSnapshot, transcriptAlreadyRead: Bool = false) {
        guard let transcriptCache else { return }
        if sessions.isEmpty, !hasAppliedLiveSessions {
            let rosterRead = self.sidebarData?.beginRead()
            let loadCachedSessions = self.loadCachedSessions
            Task { [weak self] in
                let cached: [OpenClawChatSessionEntry] = if let loadCachedSessions {
                    await loadCachedSessions(session.deliveryAgentID)
                } else {
                    await transcriptCache.loadSessions(agentID: session.deliveryAgentID)
                }
                guard let self, !cached.isEmpty else { return }
                // A live sessions response (even an empty one) is authoritative;
                // a slow cache read must never repaint over it.
                // Session lists are always agent-scoped, even when the chat key
                // itself has immutable routing and ignores active-agent changes.
                guard self.isCurrentSession(session),
                      self.currentSessionSnapshot().deliveryAgentID == session.deliveryAgentID,
                      self.sessions.isEmpty,
                      !self.hasAppliedLiveSessions
                else {
                    return
                }
                var durableSessions = cached.map(Self.durableSessionCacheProjection)
                #if os(iOS)
                if self.hasAppliedLiveHistory, let live = self.retainedActiveSession,
                   let index = durableSessions.firstIndex(where: { $0.key == live.key }),
                   (live.updatedAt ?? 0) >= (durableSessions[index].updatedAt ?? 0)
                {
                    durableSessions[index].model = live.model
                    durableSessions[index].modelProvider = live.modelProvider
                }
                #endif
                let organized = OpenClawChatSessionListOrganizer.organize(durableSessions)
                let agentScoped = organized.filter {
                    ChatSessionSidebarModel.isSessionInActiveAgentScope(
                        key: $0.key,
                        agentID: $0.agentId,
                        activeAgentID: session.deliveryAgentID)
                }
                let scoped = ChatSessionSidebarModel.clearingForeignGlobalObserverDigest(
                    in: agentScoped,
                    activeAgentId: session.deliveryAgentID)
                if let owner = self.sidebarData {
                    guard let rosterRead else { return }
                    owner.receive(scoped, read: rosterRead, replacingAgent: session.deliveryAgentID ?? "")
                } else {
                    self.sessions = self.applyingLocalUnreadOverrides(to: scoped)
                }
                #if os(iOS)
                self.restoreSavedModelName()
                #endif
            }
        }
        guard !transcriptAlreadyRead, self.canPaintCachedTranscript else { return }
        let agentID = Self.transcriptCacheAgentID(sessionKey: session.key, agentID: session.deliveryAgentID)
        self.transcriptCacheReadTask = Task.detached(priority: .userInitiated) { [weak self] in
            guard !Task.isCancelled else { return }
            let cached = await transcriptCache.loadTranscript(sessionKey: session.key, agentID: agentID)
            guard !Task.isCancelled, !cached.isEmpty else { return }
            await self?.paintCachedTranscript(cached, session: session)
        }
    }

    func cancelTranscriptCacheRead() {
        self.transcriptCacheReadTask?.cancel()
        self.transcriptCacheReadTask = nil
    }

    private var canPaintCachedTranscript: Bool {
        !self.hasAppliedLiveHistory && self.messages.allSatisfy { self.outboxCommandIDsByMessageID[$0.id] != nil }
    }

    func paintCachedTranscript(_ cached: [OpenClawChatMessage], session: SessionSnapshot) {
        guard self.isCurrentSession(session), self.canPaintCachedTranscript else { return }
        var restored = cached
        for pending in self.messages {
            if let key = pending.idempotencyKey,
               let index = cached.firstIndex(where: { $0.role.lowercased() == "user" && $0.idempotencyKey == key })
            {
                restored[index] = Self.cachedMessage(cached[index], pending: pending, visibleID: pending.id)
            } else {
                restored.append(pending)
            }
        }
        self.replaceMessages(restored, restoringCache: true)
        self.isShowingCachedTranscript = true
    }

    static func cachedMessage(
        _ cached: OpenClawChatMessage, pending: OpenClawChatMessage, visibleID: UUID) -> OpenClawChatMessage
    {
        var restored = Self.adoptingCanonicalMessage(cached, over: pending)
        restored.id = visibleID
        let photos = pending.content.filter { $0.mediaKind == .image }
        guard !photos.isEmpty else { return restored }
        let content = restored.content
        let indices = content.indices.filter { content[$0].mediaKind == .image }
        if indices.count == 1, photos.count == 1, let index = indices.first, let photo = photos.first {
            restored.content[index].restorePendingImage(from: photo)
            return restored
        }
        func matches(_ cached: OpenClawChatMessageContent, _ photo: OpenClawChatMessageContent) -> Bool {
            guard let name = cached.fileName, !name.isEmpty, name == photo.fileName else { return false }
            if let size = cached.sizeBytes, size != photo.sizeBytes { return false }
            if let mime = cached.mimeType, let localMime = photo.mimeType,
               mime.caseInsensitiveCompare(localMime) != .orderedSame { return false }
            return true
        }
        for index in indices {
            let candidates = photos.filter { matches(content[index], $0) }
            guard candidates.count == 1, let photo = candidates.first,
                  !indices.contains(where: { $0 != index && matches(content[$0], photo) }) else { continue }
            restored.content[index].restorePendingImage(from: photo)
        }
        return restored
    }

    public func showRestoredTranscript(_ messages: [OpenClawChatMessage]) {
        guard !messages.isEmpty else { return }
        self.paintCachedTranscript(messages, session: self.currentSessionSnapshot())
        self.showsLatestRowsOnly = true
    }

    nonisolated static func transcriptCacheAgentID(sessionKey: String, agentID: String?) -> String? {
        guard OpenClawChatSessionKey.agentID(from: sessionKey) == nil else { return nil }
        return ChatPayloadDecoding.trimmedNonEmptyString(agentID)?.lowercased()
    }
}
