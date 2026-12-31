import Foundation
import OpenClawKit

extension OpenClawChatViewModel {
    struct HistoryRequest {
        var deltaCursor: String?
        var cursorGeneration: UInt64
        var replacingCanonicalHistory: Bool
        var id: UInt64
        var session: SessionSnapshot
        var pendingRunIDs: Set<String>
        var outboxReceiptIDs: [String] = []
        let visibleMessages: [OpenClawChatMessage]
        var historyMutationGeneration: UInt64
        var progressCardGeneration: UInt64
        var runOwnershipGeneration: UInt64
        var settingsPatchRevision: UInt64
        var latestUserTurn: LatestUserTurn?
        var runIsPartial = false

        struct SharingKey: Equatable {
            let session: SessionSnapshot
            let cursorGeneration: UInt64
            let outboxReceiptIDs: [String]
            let historyMutationGeneration: UInt64
            let runOwnershipGeneration: UInt64
            let progressCardGeneration: UInt64
            let latestUserTurn: LatestUserTurn?
        }

        var sharingKey: SharingKey {
            SharingKey(
                session: self.session,
                cursorGeneration: self.cursorGeneration,
                outboxReceiptIDs: self.outboxReceiptIDs,
                historyMutationGeneration: self.historyMutationGeneration,
                runOwnershipGeneration: self.runOwnershipGeneration,
                progressCardGeneration: self.progressCardGeneration,
                latestUserTurn: self.latestUserTurn)
        }

        func owning(runsOf other: HistoryRequest) -> HistoryRequest {
            var request = self
            request.pendingRunIDs = other.pendingRunIDs
            request.runOwnershipGeneration = other.runOwnershipGeneration
            return request
        }

        func changedMessageIDs(in messages: [OpenClawChatMessage]) -> [UUID] {
            guard self.visibleMessages != messages else { return [] }
            let positions = Dictionary(uniqueKeysWithValues: self.visibleMessages.indices.lazy.map {
                (self.visibleMessages[$0].id, $0)
            })
            return messages.compactMap { message in
                guard let index = positions[message.id],
                      self.visibleMessages[index] == message else { return message.id }
                return nil
            }
        }
    }

    struct RunHistoryRefreshResult {
        let applied: Bool
        let runSnapshotApplied: Bool
        let supportsInFlightRunState: Bool
        let hasInFlightRun: Bool
        let sessionHasActiveRun: Bool
        var retryAfterMs: Int?
        var error: (any Error)?
        var cancelled = false
        var runIsPartial = false

        static let failed = RunHistoryRefreshResult(
            applied: false,
            runSnapshotApplied: false,
            supportsInFlightRunState: false,
            hasInFlightRun: false,
            sessionHasActiveRun: false)
    }

    struct LatestUserTurn: Equatable {
        var idempotencyKey: String?
        var refreshKey: String?
        var occurrence: Int
        var timestamp: Double?
    }

    func invalidateHistoryAfterTransportEvent(_ evt: OpenClawChatTransportEvent) {
        // Route recovery retires run ownership, not an unconfirmed submitted bubble.
        let localUserEchoIDs = self.historyRouteLocalUserEchoIDs
            .union(self.pendingLocalUserEchoMessageIDsByRunID.values)
        self.invalidateHistorySnapshots(after: evt)
        if case .routeChanged = evt { self.historyRouteLocalUserEchoIDs = localUserEchoIDs }
    }

    @discardableResult
    func refreshHistoryAfterRun(
        historyRequest request: HistoryRequest? = nil,
        requireCurrentInvalidation: Bool = false) async
        -> RunHistoryRefreshResult
    {
        guard !self.usesWebConversation else { return .failed }
        let request = request ?? self.beginHistoryRequest()
        return await self.refreshHistory(
            request: request,
            policy: HistoryRefreshPolicy(),
            requireCurrentInvalidation: requireCurrentInvalidation)
    }

    func refreshHistoryOnOpen(
        request: HistoryRequest,
        policy: HistoryRefreshPolicy,
        openingPage: OpenClawChatOpeningPage?) async -> RunHistoryRefreshResult
    {
        let opened = await self.refreshHistoryRetrying(
            request: request, policy: policy, openingPage: openingPage)
        guard opened.runIsPartial, self.isCurrentSession(request.session) else { return opened }
        var rest = await self.refreshHistoryRetrying(
            request: self.beginHistoryRequest(for: request.session), policy: policy, openingPage: nil)
        rest.runIsPartial = !rest.applied
        return rest
    }

    private func refreshHistoryRetrying(
        request: HistoryRequest,
        policy: HistoryRefreshPolicy,
        openingPage: OpenClawChatOpeningPage?) async -> RunHistoryRefreshResult
    {
        for attempt in 0..<2 {
            let result = await self.refreshHistory(
                request: request, policy: policy, openingPage: attempt == 0 ? openingPage : nil)
            guard let delay = result.retryAfterMs, delay <= 2000 else { return result }
            do {
                try await Task.sleep(for: .milliseconds(delay))
            } catch {
                return .failed
            }
        }
        return await self.refreshHistory(request: request, policy: policy)
    }

    /// The transaction owns both the wire read and its single publication. Sharing only a raw
    /// response makes every follower retry when the first consumer advances the accepted cursor.
    func refreshHistory(
        request original: HistoryRequest,
        policy: HistoryRefreshPolicy,
        requireCurrentInvalidation: Bool = false,
        openingPage: OpenClawChatOpeningPage? = nil,
        canonicalRead: (@MainActor @Sendable (_ cursor: String?) async throws
            -> (payload: OpenClawChatHistoryPayload, messages: [OpenClawChatMessage]?))? = nil) async
        -> RunHistoryRefreshResult
    {
        var request = original
        while !Task.isCancelled, !self.isTransportDetached, self.isCurrentSession(original.session),
              original.cursorGeneration == self.historyCursorGeneration
        {
            guard !requireCurrentInvalidation || self.canRefreshInvalidatedHistory(original) else { return .failed }
            // A fast successor may finish before all waiters resume. Its admission ID lets
            // those existing callers share it without caching a later, independent refresh.
            if let completed = self.completedHistoryRefresh, completed.result.applied,
               completed.id >= original.id,
               completed.sharingKey == original.sharingKey, completed.policy == policy
            {
                return self.historyRefreshResult(completed.result, for: original)
            }
            if let active = self.historyRefresh {
                let sameRead = active.request.sharingKey == request.sharingKey && active.policy == policy
                let result = await active.task.value
                guard !Task.isCancelled, !self.isTransportDetached, self.isCurrentSession(original.session),
                      original.cursorGeneration == self.historyCursorGeneration else { return .failed }
                guard !requireCurrentInvalidation || self.canRefreshInvalidatedHistory(original) else {
                    return .failed
                }
                if sameRead {
                    return self.historyRefreshResult(result, for: original)
                }
                // All invalidations observed during a read wait here. The first current waiter
                // admits the successor; equivalent waiters join it with its newly accepted cursor.
                request = self.beginHistoryRequest(
                    for: original.session,
                    captureLatestUserTurn: original.latestUserTurn != nil)
                continue
            }
            // A current caller may arrive after a newer, incompatible refresh has published.
            // Admit its wire read against the current request order and transcript, even when
            // that refresh left the visible rows unchanged. Session/route guards remain above.
            let latestApplied = max(self.latestAppliedHistoryRequestID, self.latestAppliedHistoryCursorRequestID)
            var admittedOpeningPage = request.id == original.id ? openingPage : nil
            if request.id < latestApplied ||
                self.messages.count != request.visibleMessages.count ||
                !request.changedMessageIDs(in: self.messages).isEmpty
            {
                request = self.beginHistoryRequest(
                    for: original.session,
                    captureLatestUserTurn: original.latestUserTurn != nil)
                if admittedOpeningPage != nil,
                   !(original.id > latestApplied && original.visibleMessages.isEmpty &&
                       self.isShowingCachedTranscript && !self.hasAppliedLiveHistory &&
                       original.deltaCursor == request.deltaCursor &&
                       original.replacingCanonicalHistory == request.replacingCanonicalHistory &&
                       original.sharingKey == request.owning(runsOf: original).sharingKey)
                {
                    admittedOpeningPage = nil
                }
                if admittedOpeningPage != nil {
                    request.settingsPatchRevision = original.settingsPatchRevision
                }
            }
            let admitted = request
            let admittedPage = admittedOpeningPage.map { (read: $0, request: original) }
            let task = Task { [weak self] in
                guard let self else { return RunHistoryRefreshResult.failed }
                defer {
                    if self.historyRefresh?.request.id == admitted.id {
                        self.historyRefresh = nil
                    }
                }
                let result = await self.performHistoryRefresh(
                    request: admitted,
                    policy: policy,
                    invalidationRequest: requireCurrentInvalidation ? original : nil,
                    openingPage: admittedPage,
                    canonicalRead: canonicalRead)
                if self.historyRefresh?.request.id == admitted.id {
                    self.completedHistoryRefresh = (admitted.id, admitted.sharingKey, policy, result)
                }
                return result
            }
            self.historyRefresh = (admitted, policy, task)
            let result = await task.value
            guard !Task.isCancelled, !self.isTransportDetached, self.isCurrentSession(original.session),
                  original.cursorGeneration == self.historyCursorGeneration else { return .failed }
            return self.historyRefreshResult(result, for: original)
        }
        return .failed
    }

    private func historyRefreshResult(
        _ result: RunHistoryRefreshResult,
        for request: HistoryRequest) -> RunHistoryRefreshResult
    {
        RunHistoryRefreshResult(
            applied: result.applied,
            runSnapshotApplied: result.runSnapshotApplied &&
                request.runOwnershipGeneration == self.runOwnershipGeneration,
            supportsInFlightRunState: result.supportsInFlightRunState,
            hasInFlightRun: result.hasInFlightRun,
            sessionHasActiveRun: result.sessionHasActiveRun,
            retryAfterMs: result.retryAfterMs,
            error: result.error,
            cancelled: result.cancelled,
            runIsPartial: result.runIsPartial)
    }

    private struct LoadedHistory {
        let request: HistoryRequest
        let payload: OpenClawChatHistoryPayload
        let messages: [OpenClawChatMessage]?
        let replacingCanonicalHistory: Bool
        let olderBoundary: OpenClawChatHistoryPayload?
    }

    private func readHistory(
        request: HistoryRequest,
        cursor: String?,
        canonicalRead: (@MainActor @Sendable (_ cursor: String?) async throws
            -> (payload: OpenClawChatHistoryPayload, messages: [OpenClawChatMessage]?))?) async throws
        -> (payload: OpenClawChatHistoryPayload, messages: [OpenClawChatMessage]?)
    {
        if let canonicalRead { return try await canonicalRead(cursor) }
        let payload = try await self.transport.requestHistory(
            sessionKey: request.session.key, cursor: cursor, inputRunIDs: request.outboxReceiptIDs)
        return (payload, nil)
    }

    private func restoreVisibleHistory(
        request: HistoryRequest,
        newest: OpenClawChatHistoryPayload,
        messages: [OpenClawChatMessage],
        replacingCanonicalHistory: Bool) async throws
        -> (messages: [OpenClawChatMessage], boundary: OpenClawChatHistoryPayload)?
    {
        guard self.hasAppliedLiveHistory, !self.isShowingCachedTranscript,
              !request.replacingCanonicalHistory, !self.isReplacingPagedHistory,
              self.olderHistoryLoad == nil, self.provisionalOlderHistoryIDs.isEmpty,
              let sessionID = newest.sessionId, self.historyPresentedSessionID == sessionID,
              newest.kind != "delta", newest.windowReset != true, newest.hasMore != false,
              newest.olderCursor != nil, !messages.isEmpty else { return nil }
        let canonicalIDs = self.historyDeltaMessageIDs.union(self.olderHistoryMessageIDs)
        let held = request.visibleMessages.filter { canonicalIDs.contains($0.id) }
        guard let oldest = held.lazy.compactMap(Self.historySourceIdentity(for:)).first else { return nil }
        let newestSources = Set(messages.compactMap(Self.historySourceIdentity(for:)))
        guard !newestSources.contains(oldest) else { return nil }
        let heldSources = Set(held.compactMap(Self.historySourceIdentity(for:)))
        if !replacingCanonicalHistory, !self.olderHistoryMessageIDs.isEmpty,
           !heldSources.isDisjoint(with: newestSources)
        {
            return nil
        }
        var page = newest
        var rows = messages
        var seen = Set<String>()
        var remaining = 1000
        var overlappedHeld = !heldSources.isDisjoint(with: newestSources)
        for _ in 0..<10 {
            guard let cursor = page.olderCursor, seen.insert(cursor).inserted, remaining > 0 else { return nil }
            page = try await self.transport.requestHistory(sessionKey: request.session.key, cursor: cursor)
            guard !Task.isCancelled, self.isCurrentHistoryRead(request),
                  page.sessionId == sessionID, page.kind != "delta", page.kind != "reset",
                  page.windowReset != true, page.olderCursor.map({ !seen.contains($0) }) != false else { return nil }
            let older = await Self.decodeMessages(page.messages ?? [], activity: page.activity)
            guard !Task.isCancelled, self.isCurrentHistoryRead(request) else { return nil }
            remaining -= older.count
            guard remaining >= 0 else { return nil }
            let olderSources = Set(older.compactMap(Self.historySourceIdentity(for:)))
            overlappedHeld = overlappedHeld || !heldSources.isDisjoint(with: olderSources)
            let newerKeys = Set(rows.compactMap(Self.dedupeKey(for:)))
            rows = older.filter { Self.dedupeKey(for: $0).map { !newerKeys.contains($0) } ?? true } + rows
            if overlappedHeld, olderSources.contains(oldest) || page.hasMore == false {
                return (rows, page)
            }
        }
        return nil
    }

    private func attemptToRestoreVisibleHistory(
        request: HistoryRequest,
        newest: OpenClawChatHistoryPayload,
        messages: [OpenClawChatMessage]?,
        replacingCanonicalHistory: Bool,
        usesCanonicalReader: Bool) async throws
        -> (messages: [OpenClawChatMessage], boundary: OpenClawChatHistoryPayload)?
    {
        guard !usesCanonicalReader, let messages, self.isCurrentHistoryRead(request) else { return nil }
        do {
            return try await self.restoreVisibleHistory(
                request: request,
                newest: newest,
                messages: messages,
                replacingCanonicalHistory: replacingCanonicalHistory)
        } catch let error as GatewayResponseError where error.deniesChatHistory {
            throw error
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            return nil
        }
    }

    private func loadStableHistory(
        request initial: HistoryRequest,
        openingPage: (read: OpenClawChatOpeningPage, request: HistoryRequest)?,
        canonicalRead: (@MainActor @Sendable (_ cursor: String?) async throws
            -> (payload: OpenClawChatHistoryPayload, messages: [OpenClawChatMessage]?))?) async throws
        -> LoadedHistory?
    {
        var request = initial
        var firstPage = openingPage
        while !Task.isCancelled, !self.isTransportDetached, self.canApplyHistory(request) {
            request.deltaCursor = self.historyDeltaCursor
            var payload: OpenClawChatHistoryPayload
            var decodedMessages: [OpenClawChatMessage]?
            var malformedCursorPayload = false
            request.runIsPartial = false
            let page = firstPage
            firstPage = nil
            let openingSnapshot: OpenClawChatHistoryPayload?
            if canonicalRead == nil, let page, request.deltaCursor == initial.deltaCursor {
                openingSnapshot = await page.read()
                guard !Task.isCancelled, !self.isTransportDetached,
                      self.isCurrentHistoryRead(request) else { continue }
            } else {
                openingSnapshot = nil
            }
            if let page, let snapshot = openingSnapshot,
               request.historyMutationGeneration == self.historyMutationGeneration,
               request.progressCardGeneration == self.progressCardGeneration
            {
                request = request.owning(runsOf: page.request)
                payload = snapshot
                request.runIsPartial = request.deltaCursor == nil && snapshot.deltaCursor != nil &&
                    snapshot.inFlightRun != nil
            } else if let cursor = request.deltaCursor {
                do {
                    (payload, decodedMessages) = try await self.readHistory(
                        request: request, cursor: cursor, canonicalRead: canonicalRead)
                } catch is DecodingError {
                    guard self.isCurrentHistoryRead(request) else { continue }
                    (payload, decodedMessages) = try await self.readHistory(
                        request: request, cursor: nil, canonicalRead: canonicalRead)
                    malformedCursorPayload = true
                }
            } else {
                (payload, decodedMessages) = try await self.readHistory(
                    request: request, cursor: nil, canonicalRead: canonicalRead)
            }
            guard self.isCurrentHistoryRead(request) else { continue }
            if payload.kind == "delta", decodedMessages == nil {
                decodedMessages = await Self.decodeHistoryDelta(payload)
            }
            guard !Task.isCancelled, !self.isTransportDetached,
                  self.isCurrentHistoryRead(request) else { continue }
            let replacingCanonicalHistory = malformedCursorPayload || request.replacingCanonicalHistory ||
                payload.kind == "reset" ||
                (payload.kind == "delta" && decodedMessages == nil)
            if payload.kind == "reset" || payload.kind == "delta" && replacingCanonicalHistory {
                (payload, decodedMessages) = try await self.readHistory(
                    request: request, cursor: nil, canonicalRead: canonicalRead)
                guard self.isCurrentHistoryRead(request) else { continue }
            }
            if decodedMessages == nil {
                decodedMessages = if payload.kind == "delta" {
                    await Self.decodeHistoryDelta(payload)
                } else {
                    await Self.decodeMessages(payload.messages ?? [], activity: payload.activity)
                }
            }
            guard !Task.isCancelled, !self.isTransportDetached,
                  self.isCurrentHistoryRead(request) else { continue }
            let restored = try await self.attemptToRestoreVisibleHistory(
                request: request,
                newest: payload,
                messages: decodedMessages,
                replacingCanonicalHistory: replacingCanonicalHistory,
                usesCanonicalReader: canonicalRead != nil)
            guard !Task.isCancelled, !self.isTransportDetached,
                  self.isCurrentHistoryRead(request) else { continue }
            return LoadedHistory(
                request: request,
                payload: payload,
                messages: restored?.messages ?? decodedMessages,
                replacingCanonicalHistory: replacingCanonicalHistory,
                olderBoundary: restored?.boundary)
        }
        return nil
    }

    private func isCurrentHistoryRead(_ request: HistoryRequest) -> Bool {
        self.canApplyHistory(request) && request.deltaCursor == self.historyDeltaCursor
    }

    private func performHistoryRefresh(
        request initial: HistoryRequest,
        policy: HistoryRefreshPolicy,
        invalidationRequest: HistoryRequest?,
        openingPage: (read: OpenClawChatOpeningPage, request: HistoryRequest)?,
        canonicalRead: (@MainActor @Sendable (_ cursor: String?) async throws
            -> (payload: OpenClawChatHistoryPayload, messages: [OpenClawChatMessage]?))?) async
        -> RunHistoryRefreshResult
    {
        do {
            guard let history = try await self.loadStableHistory(
                request: initial,
                openingPage: openingPage,
                canonicalRead: canonicalRead) else { return .failed }
            var request = history.request
            let payload = history.payload
            guard !Task.isCancelled, !self.isTransportDetached else { return .failed }
            if let invalidationRequest, !self.canRefreshInvalidatedHistory(invalidationRequest) {
                return .failed
            }
            if self.canApplyHistory(request), request.runOwnershipGeneration == self.runOwnershipGeneration {
                self.releaseRunsHeldAcrossGap(
                    continuing: ChatPayloadDecoding.trimmedNonEmptyString(payload.inFlightRun?.runId))
                request.runOwnershipGeneration = self.runOwnershipGeneration
            }
            let runSnapshotApplied = request.runOwnershipGeneration == self.runOwnershipGeneration &&
                request.id >= self.latestAppliedRunSnapshotRequestID
            let applied = self.applyHistoryPayload(
                payload,
                for: request,
                preservingOptimisticLocalMessages: policy.preservingOptimisticLocalMessages,
                replacingCanonicalHistory: history.replacingCanonicalHistory,
                syncThinkingOptions: policy.syncThinkingOptions,
                decodedMessages: history.messages,
                restoredOlderBoundary: history.olderBoundary)
            if applied { self.settleChatLoadFailure() }
            let hasInFlightRun = ChatPayloadDecoding.trimmedNonEmptyString(payload.inFlightRun?.runId) != nil
            let sessionHasActiveRun = payload.sessionInfo?.hasActiveRun == true
            // `hasActiveRun` is session-wide and can be true for an embedded agent run.
            // Its presence capability-gates an authoritative missing chat snapshot, but
            // only `inFlightRun` establishes ownership of the pending chat run.
            let supportsInFlightRunState = hasInFlightRun || payload.sessionInfo?.hasActiveRun != nil
            return RunHistoryRefreshResult(
                applied: applied,
                runSnapshotApplied: applied && runSnapshotApplied,
                supportsInFlightRunState: supportsInFlightRunState,
                hasInFlightRun: hasInFlightRun,
                sessionHasActiveRun: sessionHasActiveRun,
                runIsPartial: applied && request.runIsPartial)
        } catch {
            chatUILogger.error("refresh history failed \(error.localizedDescription, privacy: .public)")
            #if os(iOS)
            if let response = error as? GatewayResponseError,
               response.deniesChatHistory,
               self.isCurrentSession(initial.session)
            {
                await self.discardDeniedRecentPage()
            }
            #endif
            var failure = RunHistoryRefreshResult.failed
            failure.error = error
            failure.cancelled = error is CancellationError
            if let response = error as? GatewayResponseError,
               response.method == "chat.history", response.code == "UNAVAILABLE",
               response.details["retryable"]?.boolValue == true
            {
                failure.retryAfterMs = max(0, response.details["retryAfterMs"]?.intValue ?? 250)
            }
            return failure
        }
    }
}
