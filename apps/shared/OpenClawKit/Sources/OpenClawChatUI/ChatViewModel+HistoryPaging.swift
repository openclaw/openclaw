import Foundation
import OpenClawKit

/// Older history pages, ported from web `ui/src/pages/chat/chat-pane-history.ts:383-567`.
/// The newest page owns the first `olderCursor`; each older page owns the next one.
extension OpenClawChatViewModel {
    private enum OlderHistoryPage {
        case prepended
        /// The page only overlapped loaded rows; its boundary still moved.
        case empty
        case stopped
    }

    /// A reader action may cross this many overlapping pages before yielding (web `chat-pane-history.ts:393`).
    private static let olderHistoryPagesPerLoad = 3

    var canLoadOlderHistory: Bool {
        !self.usesWebConversation && self.historyOlderCursor != nil
    }

    func isProvisionalHistoryRow(_ id: UUID) -> Bool {
        self.provisionalOlderHistoryIDs.contains(id) && self.olderHistoryMessageIDs.contains(id)
    }

    /// Loads rows before the oldest loaded row. Callers for the same boundary share one read.
    /// Returns true when rows were prepended.
    @discardableResult
    func loadOlderHistory() async -> Bool {
        guard self.canLoadOlderHistory, !self.isTransportDetached,
              let cursor = self.historyOlderCursor else { return false }
        if let active = self.olderHistoryLoad {
            // The next boundary starts only after its predecessor publishes.
            return active.cursor == cursor ? await active.task.value : false
        }
        self.lastOlderHistoryLoadID &+= 1
        let id = self.lastOlderHistoryLoadID
        let session = self.currentSessionSnapshot()
        self.isLoadingOlderHistory = true
        self.olderHistoryLoadFailed = false
        let task = Task { [weak self] in
            guard let self else { return false }
            var prepended = false
            for _ in 0..<Self.olderHistoryPagesPerLoad {
                guard !Task.isCancelled, let pageCursor = self.historyOlderCursor else { break }
                let page = await self.loadOlderHistoryPage(cursor: pageCursor, session: session)
                if case .empty = page { continue }
                prepended = page == .prepended
                break
            }
            if self.olderHistoryLoad?.id == id {
                self.olderHistoryLoad = nil
                self.isLoadingOlderHistory = false
            }
            return prepended
        }
        self.olderHistoryLoad = (id, cursor, task)
        return await task.value
    }

    var openedMessageID: String? {
        self.openedMessage?.sessionKey == self.sessionKey ? self.openedMessage?.messageID : nil
    }

    func loadHistory(through transcriptMessageID: String) async -> UUID? {
        let session = self.currentSessionSnapshot()
        var failed = false
        while !Task.isCancelled, self.isCurrentSession(session) {
            if let message = self.messages.first(where: { $0.transcriptMessageID == transcriptMessageID }) {
                return message.id
            }
            if let active = self.olderHistoryLoad {
                _ = await active.task.value
                failed = self.olderHistoryLoadFailed
                continue
            }
            guard !failed, let cursor = self.historyOlderCursor else { return nil }
            let prepended = await self.loadOlderHistory()
            guard prepended || self.historyOlderCursor != cursor else { return nil }
            failed = self.olderHistoryLoadFailed
        }
        return nil
    }

    private func loadOlderHistoryPage(cursor: String, session: SessionSnapshot) async -> OlderHistoryPage {
        let cursorGeneration = self.historyCursorGeneration
        let depth = self.olderHistoryDepth
        let pageCache = self.transcriptCache as? OpenClawChatSQLiteTranscriptCache
        let agentID = Self.transcriptCacheAgentID(sessionKey: session.key, agentID: session.deliveryAgentID)
        do {
            let payload = try await self.requestOlderHistoryPage(
                cursor: cursor, session: session, cache: pageCache, agentID: agentID)
            guard !Task.isCancelled, self.ownsOlderHistoryBoundary(cursor, session: session) else { return .stopped }
            let next = payload.hasMore == false ? nil : payload.olderCursor
            if payload.windowReset == true || next == cursor {
                guard try await self.waitToPublishOlderHistory(cursor: cursor, session: session)
                else { return .stopped }
            }
            if payload.windowReset == true {
                guard cursorGeneration == self.historyCursorGeneration else { return .stopped }
                _ = self.replaceProvisionalOlderHistory(with: [])
                await pageCache?.invalidateHistoryPages(sessionKey: session.key, agentID: agentID)
                guard !Task.isCancelled,
                      self.ownsOlderHistoryBoundary(cursor, session: session) else { return .stopped }
                self.invalidateHistoryCursor(replacingCanonicalHistory: true)
                let request = self.beginHistoryRequest(for: session)
                let refresh = await self.refreshHistoryAfterRun(historyRequest: request)
                if !refresh.applied, !Task.isCancelled, self.canApplyHistory(request),
                   self.ownsOlderHistoryBoundary(cursor, session: session)
                {
                    self.olderHistoryLoadFailed = true
                }
                return .stopped
            }
            if next == cursor {
                // Retrying the same boundary cannot make progress (web `chat-pane-history.ts:499-501`).
                chatUILogger.error("older history returned the same boundary")
                _ = self.replaceProvisionalOlderHistory(with: [])
                self.historyOlderCursor = nil
                self.olderHistorySourceCounts = nil
                return .stopped
            }
            let older = await Self.decodeMessages(payload.messages ?? [], activity: payload.activity)
            guard !Task.isCancelled, self.ownsOlderHistoryBoundary(cursor, session: session) else { return .stopped }
            var unique = self.provisionalOlderHistoryIDs.isEmpty ? self.unloadedOlderHistory(older) : []
            if next == nil || !self.provisionalOlderHistoryIDs.isEmpty || !unique.isEmpty,
               self.olderHistoryCanPublish?() == false
            {
                guard try await self.waitToPublishOlderHistory(cursor: cursor, session: session)
                else { return .stopped }
                if self.provisionalOlderHistoryIDs.isEmpty { unique = self.unloadedOlderHistory(older) }
            }
            if next == nil, !self.provisionalOlderHistoryIDs.isEmpty {
                self.olderHistoryWillFinishCachedPage?()
            }
            if self.isReplacingPagedHistory, next == nil, payload.hasMore != true {
                self.isReplacingPagedHistory = false
                self.readerHistoryDeletionRevision &+= 1
            }
            self.historyOlderCursor = next
            self.olderHistoryDepth += 1
            let prepended = if self.provisionalOlderHistoryIDs.isEmpty {
                self.prependOlderHistory(unique)
            } else {
                self.replaceProvisionalOlderHistory(with: older, finishing: next == nil)
            }
            if next == nil { self.olderHistorySourceCounts = nil }
            let acceptedPageWrite = pageCache.map { cache in
                Task {
                    await cache.storeHistoryPage(
                        older, sessionKey: session.key, agentID: agentID, cursor: cursor, depth: depth)
                }
            }
            await self.confirmOutboxCommandsNow(
                in: older,
                cancelledInputs: payload.cancelledInputs.filter { self.outboxMessageIDsByCommandID[$0.key] != nil })
            await acceptedPageWrite?.value
            return prepended ? .prepended : (next == nil ? .stopped : .empty)
        } catch {
            guard !Task.isCancelled, self.ownsOlderHistoryBoundary(cursor, session: session) else { return .stopped }
            chatUILogger.error("older history failed \(error.localizedDescription, privacy: .public)")
            self.olderHistoryLoadFailed = true
            return self.provisionalOlderHistoryIDs.isEmpty ? .stopped : .prepended
        }
    }

    private func requestOlderHistoryPage(
        cursor: String,
        session: SessionSnapshot,
        cache: OpenClawChatSQLiteTranscriptCache?,
        agentID: String?) async throws -> OpenClawChatHistoryPayload
    {
        let showCachedPage = { @MainActor @Sendable in
            guard !Task.isCancelled, self.provisionalOlderHistoryIDs.isEmpty,
                  let cached = await cache?.loadHistoryPage(sessionKey: session.key, agentID: agentID, cursor: cursor),
                  !cached.isEmpty,
                  try await self.waitToPublishOlderHistory(cursor: cursor, session: session) else { return }
            let unique = self.unloadedOlderHistory(cached)
            self.provisionalOlderHistoryIDs = Set(unique.map(\.id))
            _ = self.prependOlderHistory(unique, reconcilingLocalSends: false)
        }

        async let preview: Void = showCachedPage()
        do {
            return try await self.transport.requestHistory(sessionKey: session.key, cursor: cursor)
        } catch {
            if !Task.isCancelled { try await preview }
            throw error
        }
    }

    private func waitToPublishOlderHistory(cursor: String, session: SessionSnapshot) async throws -> Bool {
        while !Task.isCancelled, self.ownsOlderHistoryBoundary(cursor, session: session) {
            if self.olderHistoryCanPublish?() != false { return true }
            try await Task.sleep(for: .milliseconds(33))
        }
        return false
    }

    private func replaceProvisionalOlderHistory(with older: [OpenClawChatMessage], finishing: Bool = false) -> Bool {
        let ids = self.provisionalOlderHistoryIDs
        guard !ids.isEmpty else { return false }
        self.provisionalOlderHistoryIDs = []
        let provisional = self.messages.filter { ids.contains($0.id) }
        var remaining = self.messages.filter { !ids.contains($0.id) }
        var sources = Set(remaining.compactMap(Self.historySourceIdentity(for:)))
        let unique = older.filter { message in
            guard let source = Self.historySourceIdentity(for: message) else { return true }
            return sources.insert(source).inserted
        }
        let localSends = remaining.filter { $0.role == "user" && $0.idempotencyKey != nil }
        let provisionalBySource = Dictionary(provisional.compactMap { message in
            Self.historySourceIdentity(for: message).map { ($0, message) }
        }, uniquingKeysWith: { first, _ in first })
        let canonical = Self.reconcileMessageIDs(previous: provisional + localSends, incoming: unique).map { message in
            guard let source = Self.historySourceIdentity(for: message),
                  let cached = provisionalBySource[source], cached.id != message.id else { return message }
            return Self.adoptingCanonicalMessage(message, over: cached)
        }
        let canonicalIDs = Set(canonical.map(\.id))
        remaining.removeAll { canonicalIDs.contains($0.id) }
        self.olderHistoryMessageIDs.subtract(ids)
        self.olderHistoryMessageIDs.formUnion(canonicalIDs)
        let updated = canonical + remaining
        if updated != self.messages {
            if !finishing { self.olderHistoryWillPrepend?() }
            if !ids.isSubset(of: canonicalIDs) { self.readerHistoryDeletionRevision &+= 1 }
            self.invalidateChangedFullMessages(provisional: provisional, canonical: canonical)
            self.replaceMessages(updated)
        } else {
            self.seedInputHistory(from: updated)
        }
        return finishing || !canonical.isEmpty
    }

    func invalidateChangedFullMessages(provisional: [OpenClawChatMessage], canonical: [OpenClawChatMessage]) {
        let confirmed = Dictionary(canonical.compactMap { message in
            ChatPayloadDecoding.trimmedNonEmptyString(message.transcriptMessageID).map { ($0, message) }
        }, uniquingKeysWith: { first, _ in first })
        for message in provisional where message.isTruncated {
            guard let id = ChatPayloadDecoding.trimmedNonEmptyString(message.transcriptMessageID) else { continue }
            if let current = confirmed[id], current.role == message.role, current.isTruncated == message.isTruncated,
               ChatMessageVisibleText.visibleText(in: current) == ChatMessageVisibleText.visibleText(in: message)
            {
                continue
            }
            self.fullMessageRevisions[id] = UUID()
            self.invalidateCachedFullMessage(for: id)
        }
    }

    private func ownsOlderHistoryBoundary(_ cursor: String, session: SessionSnapshot) -> Bool {
        self.isCurrentSession(session) && self.historyOlderCursor == cursor
    }

    /// Prepends rows not already loaded, matched by `__openclaw.id`, else `__openclaw.seq`
    /// (web `lib/chat/history-message-identity.ts:57-127`).
    private func unloadedOlderHistory(_ older: [OpenClawChatMessage]) -> [OpenClawChatMessage] {
        guard !older.isEmpty else { return [] }
        if self.olderHistorySourceCounts == nil {
            var counts: [String: Int] = [:]
            counts.reserveCapacity(self.messages.count)
            for message in self.messages {
                if let source = Self.historySourceIdentity(for: message) {
                    counts[source, default: 0] += 1
                }
            }
            self.olderHistorySourceCounts = counts
        }
        var seen = Set<String>()
        return older.filter { message in
            guard let source = Self.historySourceIdentity(for: message) else { return true }
            return self.olderHistorySourceCounts?[source] == nil && seen.insert(source).inserted
        }
    }

    private func prependOlderHistory(_ unique: [OpenClawChatMessage], reconcilingLocalSends: Bool = true) -> Bool {
        guard !unique.isEmpty else { return false }
        // A local send has no transcript ID until its canonical page arrives. Move that same
        // bubble into transcript order; equal text from another send is not a match.
        let localSends = reconcilingLocalSends ? self.messages
            .filter { $0.role == "user" && $0.idempotencyKey != nil } : []
        let canonical = Self.reconcileMessageIDs(previous: localSends, incoming: unique)
        let prependedIDs = Set(canonical.map(\.id))
        self.olderHistoryMessageIDs.formUnion(prependedIDs)
        self.olderHistoryWillPrepend?()
        // Keep exclusive ownership of the index across the write, which normally invalidates it.
        // Narration reconciliation can change display UUIDs, but never source identities.
        var counts: [String: Int]?
        swap(&counts, &self.olderHistorySourceCounts)
        let remaining = self.messages.filter { message in
            guard prependedIDs.contains(message.id) else { return true }
            if let source = Self.historySourceIdentity(for: message), let count = counts?[source] {
                counts?[source] = count == 1 ? nil : count - 1
            }
            return false
        }
        for message in canonical {
            if let source = Self.historySourceIdentity(for: message) {
                counts?[source, default: 0] += 1
            }
        }
        self.replaceMessages(canonical + remaining)
        self.olderHistorySourceCounts = counts
        return true
    }

    nonisolated static func historySourceIdentity(for message: OpenClawChatMessage) -> String? {
        if let id = ChatPayloadDecoding.trimmedNonEmptyString(message.transcriptMessageID) { return "id:\(id)" }
        if let seq = message.sourceMetadata?.seq, seq > 0 { return "seq:\(seq)" }
        return nil
    }

    /// A newest-page refresh does not contain prepended older rows: keep them ahead of it and keep
    /// their boundary while the page still reaches them. Until older rows exist beyond the page,
    /// or once the page has slid past rows nothing can reload, the page owns the boundary.
    func applyOlderHistoryBoundary(
        _ payload: OpenClawChatHistoryPayload,
        page: [OpenClawChatMessage],
        isDelta: Bool,
        replacingCanonicalHistory: Bool,
        to nextMessages: inout [OpenClawChatMessage])
    {
        guard !isDelta else { return }
        if replacingCanonicalHistory {
            self.fullMessageHistoryRevision = UUID()
            self.fullMessageRevisions.removeAll()
            self.clearCachedFullMessages()
        }
        if self.isReplacingPagedHistory, !replacingCanonicalHistory, page.isEmpty { return }
        if replacingCanonicalHistory || (self.isReplacingPagedHistory && payload.hasMore == false) {
            self.resetOlderHistory()
            self.isReplacingPagedHistory = payload.hasMore != false && payload.olderCursor != nil
            if payload.hasMore == false { self.readerHistoryDeletionRevision &+= 1 }
        }
        if !self.olderHistoryMessageIDs.isEmpty, self.retainOlderHistory(before: page, in: &nextMessages) {
            return
        }
        self.olderHistoryMessageIDs = []
        self.olderHistoryDepth = 0
        self.historyOlderCursor = payload.hasMore == false ? nil : payload.olderCursor
    }

    private func retainOlderHistory(
        before page: [OpenClawChatMessage],
        in nextMessages: inout [OpenClawChatMessage]) -> Bool
    {
        let pageIDs = Set(page.map(\.id))
        let pageSources = Set(page.compactMap(Self.historySourceIdentity(for:)))
        let isOnPage = { (message: OpenClawChatMessage) in
            pageIDs.contains(message.id) ||
                Self.historySourceIdentity(for: message).map { pageSources.contains($0) } ?? false
        }
        let loadedOlderIDs = self.olderHistoryMessageIDs
        let canonicalIDs = self.historyDeltaMessageIDs
        let current = self.messages
        var retained = [Int]()
        retained.reserveCapacity(loadedOlderIDs.count)
        var bridge = [Int]()
        var overlaps = false
        for index in current.indices {
            let older = loadedOlderIDs.contains(current[index].id)
            guard older || (!overlaps && canonicalIDs.contains(current[index].id)) else { continue }
            if isOnPage(current[index]) {
                overlaps = true
            } else if older {
                retained.append(index)
            } else if !page.isEmpty {
                bridge.append(index)
            }
        }
        guard !retained.isEmpty else { return false }
        if overlaps { retained.append(contentsOf: bridge) }
        let retainedIDs = Set(retained.lazy.map { current[$0].id })
        nextMessages.removeAll { retainedIDs.contains($0.id) }
        if !page.isEmpty, !overlaps {
            self.resetOlderHistory()
            return false
        }
        self.olderHistoryMessageIDs = retainedIDs
        nextMessages = retained.lazy.map { current[$0] } + nextMessages
        return true
    }

    func resetOlderHistory() {
        self.olderHistoryLoad?.task.cancel()
        self.olderHistoryLoad = nil
        self.historyOlderCursor = nil
        self.isLoadingOlderHistory = false
        self.olderHistoryLoadFailed = false
        self.olderHistoryMessageIDs = []
        self.olderHistoryDepth = 0
        self.provisionalOlderHistoryIDs = []
        self.olderHistorySourceCounts = nil
    }
}
