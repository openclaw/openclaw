import Foundation
import OSLog

private let chatSessionActionsLogger = Logger(
    subsystem: "ai.openclaw",
    category: "OpenClawChat")

extension OpenClawChatViewModel {
    static let sessionListFetchLimit = 200

    /// Shows plain words for an action that failed and keeps the error itself for the log, so a
    /// server or transport message never reaches the screen.
    func reportFailure(_ text: String, _ error: Error, while action: String) {
        chatUILogger.error("chat \(action, privacy: .public) failed: \(error.localizedDescription, privacy: .public)")
        self.errorText = text
    }

    /// A lost connection keeps its own wording, which the first-connection notice recognizes. Any other
    /// failure is recorded with its reason before the error is reduced to plain words.
    func reportChatLoadFailure(_ error: any Error, catchingUp: Bool = false) {
        let errorDescription = error.localizedDescription
        chatUILogger.error("chat load failed: \(errorDescription, privacy: .public)")
        self.chatLoadFailure = nil
        // The Gateway preserves the native domain and code when a pending read loses its socket.
        let native = error as NSError
        if (native.domain == NSPOSIXErrorDomain && native.code == Int(POSIXErrorCode.ECONNRESET.rawValue)) ||
            (native.domain == NSURLErrorDomain && native.code == URLError.networkConnectionLost.rawValue)
        {
            self.errorText = "not connected"
            return
        }
        if chatErrorIsDisconnected(errorDescription) {
            self.errorText = errorDescription
            return
        }
        let text = catchingUp
            ? String(localized: "Couldn’t load newer messages.")
            : String(localized: "Couldn’t load this chat.")
        self.errorText = text
        self.chatLoadFailure = ChatLoadFailure(errorText: text, error: error, catchingUp: catchingUp)
    }

    var hasTranscriptContent: Bool {
        !self.messages.isEmpty || self.hasBlockingRunActivity || self.hasStreamingAssistantText ||
            !self.pendingToolCalls.isEmpty || !self.visibleQuestionCards.isEmpty
    }

    func catchUpRetry(for errorText: String?) -> (@MainActor () -> Void)? {
        guard let failure = self.chatLoadFailure, failure.catchingUp, failure.errorText == errorText else { return nil }
        let session = self.currentSessionSnapshot()
        return { [weak self] in
            guard let self, self.chatLoadFailure == failure, self.isCurrentSession(session) else { return }
            Task { await self.retryCatchUp(session: session) }
        }
    }

    private func retryCatchUp(session: SessionSnapshot) async {
        var failure: (any Error)?
        do {
            _ = try await self.attachActiveSession(startingWith: session.key, requestingOpeningPage: false)
            guard self.isCurrentSession(session) else { return }
            let history = await self.refreshRunStateAfterForeground()
            failure = history.cancelled ? nil : history.error
        } catch {
            failure = error is CancellationError ? nil : error
        }
        guard let failure, await self.transport.hasLiveConnection() != false,
              self.isCurrentSession(session) else { return }
        self.reportChatLoadFailure(failure, catchingUp: self.hasTranscriptContent)
    }

    func settleChatLoadFailure() {
        guard let failure = self.chatLoadFailure else { return }
        guard let error = self.liveUpdatesError else {
            self.dismissChatLoadFailure()
            return
        }
        let catchingUp = self.hasTranscriptContent
        guard self.errorText == failure.errorText, failure.catchingUp != catchingUp else { return }
        self.reportChatLoadFailure(error, catchingUp: catchingUp)
    }

    func recordLiveUpdates(error: (any Error)?) {
        let wasMissing = self.liveUpdatesError != nil
        self.liveUpdatesError = error
        if wasMissing, error == nil { self.dismissChatLoadFailure() }
    }

    private func dismissChatLoadFailure() {
        guard let failure = self.chatLoadFailure else { return }
        self.chatLoadFailure = nil
        if self.errorText == failure.errorText { self.errorText = nil }
    }

    public func deleteSession(_ sessionKey: String, agentID: String? = nil) {
        let target = self.sessionMutationTarget(key: sessionKey, agentID: agentID)
        let transport = self.transport
        let owner = self.sidebarData
        let epoch = owner?.scopeRevision
        let row = self.rosterEntry(key: sessionKey, agentID: target.agentID ?? self.activeAgentId)
        Task {
            do {
                guard let routeLease = await transport.acquireSessionMutationRouteLease() else {
                    throw OpenClawChatTransportSendError.notDispatched
                }
                try await routeLease.deleteSession(key: sessionKey, agentID: target.agentID)
            } catch {
                self.reportFailure(String(localized: "Couldn’t delete this chat."), error, while: "delete chat")
                return
            }
            if let owner {
                guard owner.scopeRevision == epoch else { return }
                if let row { owner.remove(row) }
            } else {
                self.sessions.removeAll { self.sessionMatchesTarget($0, target: target) }
            }
            if self.matchesCurrentSessionKey(incoming: sessionKey, agentId: target.agentID, current: self.sessionKey) {
                // The active transcript just disappeared server-side; fall
                // back to the main session instead of a dead key.
                let fallback = self.resolvedMainSessionKey
                if fallback != self.sessionKey {
                    self.switchSession(to: fallback)
                } else {
                    // Deleting the active main session: the key stays the
                    // address, so clear local state and re-bootstrap in place.
                    self.advanceSessionGeneration()
                    self.clearSessionOwnedState()
                    self.errorText = nil
                    self.load()
                }
            }
            await self.fetchSessions(limit: nil, sessionSnapshot: self.currentSessionSnapshot())
        }
    }

    func sessionMutationTarget(key: String, agentID: String? = nil) -> OpenClawChatSessionTarget {
        let owner = agentID ?? self.rosterEntry(key: key, agentID: self.explicitSessionAgentID ?? self.activeAgentId)?
            .agentId ??
            self.explicitSessionAgentID
        return OpenClawChatSessionTarget(
            sessionKey: key,
            agentID: OpenClawChatSessionKey.agentID(from: key) == nil ? owner : nil)
    }

    func sessionMatchesTarget(_ entry: OpenClawChatSessionEntry, target: OpenClawChatSessionTarget) -> Bool {
        guard entry.key == target.sessionKey else { return false }
        return target.agentID == nil ||
            (entry.agentId ?? self.currentSessionSnapshot().deliveryAgentID) == target.agentID
    }

    func mainSessionKey(for session: OpenClawChatSessionEntry) -> String {
        let agentID = ChatSessionSidebarModel.sidebarAgentID(session) ?? self.selectedAgentID
        return agentID.map { self.mainSessionKey(forAgent: $0) } ?? self.resolvedMainSessionKey
    }

    public var canRequestSessionCompact: Bool {
        !self.isCompacting &&
            !self.isSending &&
            !self.hasBlockingRunActivity &&
            !self.isAborting
    }

    struct SessionBranchSwitchActivity: Equatable {
        let session: SessionSnapshot
        let generation: UInt64
    }

    func beginSessionBranchSwitchActivity(for session: SessionSnapshot) -> SessionBranchSwitchActivity {
        self.invalidateHistoryCursor(replacingCanonicalHistory: true)
        self.nextSessionBranchSwitchGeneration &+= 1
        let activity = SessionBranchSwitchActivity(
            session: session,
            generation: self.nextSessionBranchSwitchGeneration)
        self.sessionBranchSwitchActivity = activity
        return activity
    }

    func isCurrentSessionBranchSwitchActivity(_ activity: SessionBranchSwitchActivity) -> Bool {
        self.sessionBranchSwitchActivity == activity && self.isCurrentSession(activity.session)
    }

    func endSessionBranchSwitchActivity(_ activity: SessionBranchSwitchActivity) {
        guard self.isCurrentSessionBranchSwitchActivity(activity) else { return }
        self.sessionBranchSwitchActivity = nil
        self.flushOutboxIfNeeded()
    }

    var isSwitchingSessionBranch: Bool {
        self.sessionBranchSwitchActivity != nil
    }

    private enum SessionBranchesRefreshPurpose {
        case readOnly
        case reconcile
        case finalizeMutation
    }

    public func refreshSessions(limit: Int? = nil) {
        self.refreshSessions(limit: limit, openChatOnly: false)
    }

    func refreshSessions(limit: Int?, openChatOnly: Bool) {
        let context = self.currentSessionSnapshot()
        Task { await self.fetchSessions(limit: limit, sessionSnapshot: context, openChatOnly: openChatOnly) }
    }

    static let projectDraftKeyPrefix = "ios-project-"

    func generatedNewSessionKey(agentID explicitAgentID: String? = nil, forProject: Bool = false) -> String {
        let prefix = forProject ? Self.projectDraftKeyPrefix : "ios-"
        let baseKey = prefix + UUID().uuidString.lowercased()
        guard let agentID = explicitAgentID ??
            OpenClawChatSessionKey.agentID(from: sessionKey) ??
            explicitSessionAgentID ??
            activeAgentId ??
            OpenClawChatSessionKey.agentID(from: resolvedMainSessionKey) ??
            sessions.lazy.compactMap({ OpenClawChatSessionKey.agentID(from: $0.key) }).first
        else {
            return baseKey
        }
        return "agent:\(agentID):\(baseKey)"
    }

    /// Returns true only when a session switch happened (create or reset
    /// fallback); callers keep UI like the new-session popover open on failure.
    @discardableResult
    func performStartNewSession(
        agentID: String? = nil,
        inheritCurrentSession: Bool = false,
        worktree: Bool,
        worktreeBaseRef: String? = nil,
        routeLease: OpenClawChatNewSessionRouteLease? = nil) async -> Bool
    {
        guard !self.isCreatingSession, self.canCreateSessionForImmediateSwitch() else { return false }
        self.isCreatingSession = true
        defer { self.isCreatingSession = false }
        let initiatingSession = self.currentSessionSnapshot()
        let requestedAgentID = ChatPayloadDecoding.trimmedNonEmptyString(agentID)?.lowercased()
        let requested = self.generatedNewSessionKey(agentID: requestedAgentID)
        // Only authoritative identities decide agent ownership; scanning the roster
        // could adopt an unrelated agent and hand sessions.create a cross-agent parent.
        let currentAgentID = (
            OpenClawChatSessionKey.agentID(from: self.sessionKey) ??
                self.explicitSessionAgentID ??
                self.activeAgentId ??
                OpenClawChatSessionKey.agentID(from: self.resolvedMainSessionKey))?
            .lowercased()
        // Global/sidebar creation uses Gateway defaults; only in-chat /new inherits.
        let parentSessionKey = inheritCurrentSession && (requestedAgentID == nil || requestedAgentID == currentAgentID)
            ? self.sessionKey
            : nil
        let next: String
        do {
            let create: OpenClawChatNewSessionRouteLease.CreateSession = if let routeLease {
                routeLease.createSession
            } else {
                self.transport.createSession
            }
            let created = try await create(
                requested,
                nil,
                requestedAgentID,
                parentSessionKey,
                worktree ? true : nil,
                worktree ? worktreeBaseRef : nil)
            let createdKey = created.key.trimmingCharacters(in: .whitespacesAndNewlines)
            next = createdKey.isEmpty ? requested : createdKey
        } catch {
            guard self.isCurrentSession(initiatingSession) else { return false }
            if Self.isUnsupportedCreateSessionError(error) {
                // Reset only mimics a plain new chat; agent/worktree selections were
                // not honored, so advanced requests surface the error instead of
                // silently resetting the current session.
                guard requestedAgentID == nil, !worktree else {
                    chatUILogger.error("sessions.create unsupported; advanced options not honored")
                    self.reportFailure(String(localized: "Couldn’t start a new chat."), error, while: "start new chat")
                    return false
                }
                guard self.canCreateSessionForImmediateSwitch() else { return false }
                chatUILogger.info("sessions.create unsupported; falling back to sessions.reset")
                await self.performReset()
                return self.isCurrentSession(initiatingSession)
            }
            self.reportFailure(String(localized: "Couldn’t start a new chat."), error, while: "start new chat")
            return false
        }
        guard self.isCurrentSession(initiatingSession), self.canCreateSessionForImmediateSwitch() else {
            if !self.sessions.contains(where: { $0.key == next }) { self.refreshSessions() }
            return false
        }
        self.adoptCreatedSession(next)
        return true
    }

    static func isUnsupportedCreateSessionError(_ error: Error) -> Bool {
        let nsError = error as NSError
        return nsError.domain == "OpenClawChatTransport"
            && nsError.localizedDescription == "sessions.create not supported by this transport"
    }

    @discardableResult
    public func startNewSession(
        agentID: String? = nil,
        worktree: Bool = false,
        worktreeBaseRef: String? = nil) async -> Bool
    {
        await self.performStartNewSession(
            agentID: agentID,
            worktree: worktree,
            worktreeBaseRef: worktreeBaseRef)
    }

    @discardableResult
    func startNewSession(
        agentID: String,
        worktree: Bool,
        worktreeBaseRef: String?,
        using routeLease: OpenClawChatNewSessionRouteLease) async -> Bool
    {
        await self.performStartNewSession(
            agentID: agentID,
            worktree: worktree,
            worktreeBaseRef: worktreeBaseRef,
            routeLease: routeLease)
    }

    func newSessionRouteLease() async throws -> OpenClawChatNewSessionRouteLease {
        guard let routeLease = await self.transport.acquireNewSessionRouteLease() else {
            throw OpenClawChatTransportSendError.notDispatched
        }
        return routeLease
    }

    public func fetchSessionGroups() async throws -> [OpenClawChatSessionGroup] {
        let routeLease = try await self.sessionGroupsRouteLease()
        return try await self.fetchSessionGroups(using: routeLease)
    }

    func sessionGroupsRouteLease() async throws -> OpenClawChatSessionGroupsRouteLease {
        guard let routeLease = await self.transport.acquireSessionGroupsRouteLease() else {
            throw OpenClawChatTransportSendError.notDispatched
        }
        return routeLease
    }

    func fetchSessionGroups(
        using routeLease: OpenClawChatSessionGroupsRouteLease) async throws -> [OpenClawChatSessionGroup]
    {
        let response = try await routeLease.listGroups()
        return (response?.groups ?? []).sorted { lhs, rhs in
            lhs.position == rhs.position ? lhs.name < rhs.name : lhs.position < rhs.position
        }
    }

    @discardableResult
    func createSessionGroup(
        named rawName: String,
        using routeLease: OpenClawChatSessionGroupsRouteLease) async throws -> [OpenClawChatSessionGroup]
    {
        let name = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return try await self.fetchSessionGroups(using: routeLease) }
        // Read-modify-write matches web group creation (app-sidebar-session-groups,
        // custom-groups); the gateway has no atomic add/CAS. A concurrent edit can
        // lose catalog names/order only — session categories are untouched by
        // sessions.groups.put, so memberships survive. Accepted tradeoff until the
        // gateway grows a revisioned groups API.
        let current = try await self.fetchSessionGroups(using: routeLease)
        let response = try await routeLease.putGroups(current.map(\.name) + [name])
        self.sessionGroupsRevision += 1
        return response.groups
    }

    @discardableResult
    func renameSessionGroup(
        _ name: String,
        to rawName: String,
        using routeLease: OpenClawChatSessionGroupsRouteLease) async throws -> [OpenClawChatSessionGroup]
    {
        let nextName = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !nextName.isEmpty else { return try await self.fetchSessionGroups(using: routeLease) }
        let response = try await routeLease.renameGroup(name, nextName)
        self.sessionGroupsRevision += 1
        self.refreshSessions(limit: Self.sessionListFetchLimit)
        return response.groups
    }

    @discardableResult
    func deleteSessionGroup(
        _ name: String,
        using routeLease: OpenClawChatSessionGroupsRouteLease) async throws -> [OpenClawChatSessionGroup]
    {
        let response = try await routeLease.deleteGroup(name)
        self.sessionGroupsRevision += 1
        self.refreshSessions(limit: Self.sessionListFetchLimit)
        return response.groups
    }

    public func setSessionGroup(key: String, group: String?, agentID: String? = nil) async throws {
        let target = self.sessionMutationTarget(key: key, agentID: agentID)
        let nextGroup = ChatPayloadDecoding.trimmedNonEmptyString(group)
        let owner = self.sidebarData
        let row = self.rosterEntry(key: key, agentID: target.agentID ?? self.activeAgentId)
        let token = row
            .flatMap { owner?.beginMutation(target: $0, field: .category, update: { $0.category = nextGroup }) }
        var receipt: OpenClawChatSessionPatchReceipt?
        defer { owner?.finishMutation(token, receipt: receipt) }
        let routeLease = await self.transport.acquireSessionMutationRouteLease()
        guard let routeLease else { throw OpenClawChatTransportSendError.notDispatched }
        receipt = try await routeLease.patchSession(
            key: key,
            agentID: target.agentID,
            category: .some(nextGroup))
        if owner == nil,
           let index = self.sessions.firstIndex(where: { self.sessionMatchesTarget($0, target: target) })
        {
            self.sessions[index].category = nextGroup
        }
        self.refreshSessions(limit: Self.sessionListFetchLimit)
    }

    func performSessionBatch(
        sessions selectedSessions: [OpenClawChatSessionEntry],
        action: ChatSessionBatchAction) async -> ChatSessionBatchResult
    {
        let orderedKeys = selectedSessions.map(\.key)
        let presentation = self.currentSessionSnapshot()
        let entries = Dictionary(uniqueKeysWithValues: selectedSessions.map { ($0.key, $0) })
        let targets = Dictionary(uniqueKeysWithValues: selectedSessions.map {
            ($0.key, self.sessionMutationTarget(key: $0.key, agentID: $0.agentId))
        })
        let owner = self.sidebarData
        let epoch = owner?.scopeRevision
        // A manager may target another agent without switching the active conversation.
        let mainSessionKeys = entries.mapValues { self.mainSessionKey(for: $0) }
        let attachmentBlockedKeys = self.isAttachmentOwnerPinned
            ? Set(selectedSessions.filter {
                self.matchesCurrentSessionKey(incoming: $0.key, current: self.sessionKey)
            }.map(\.key))
            : []
        let routeLease = await self.transport.acquireSessionMutationRouteLease()
        guard let routeLease else {
            return ChatSessionBatchResult(
                succeededKeys: [],
                errorsByKey: Dictionary(uniqueKeysWithValues: orderedKeys.map {
                    ($0, String(localized: "Gateway changed before the thread operation started."))
                }))
        }
        let result = await ChatSessionBatchMutationRunner.run(keys: orderedKeys) { @MainActor key in
            if let entry = entries[key], let mainSessionKey = mainSessionKeys[key] {
                switch action {
                case .archive where !ChatSessionSidebarModel.canArchiveSession(
                    entry,
                    mainSessionKey: mainSessionKey):
                    throw ChatSessionBatchValidationError.cannotArchive
                case .delete where !ChatSessionSidebarModel.canDeleteSession(
                    key: key,
                    mainSessionKey: mainSessionKey):
                    throw ChatSessionBatchValidationError.cannotDelete
                case .archive where attachmentBlockedKeys.contains(key),
                     .delete where attachmentBlockedKeys.contains(key):
                    throw ChatSessionBatchValidationError.attachmentOwnerPinned
                default:
                    break
                }
            }
            var receipt: OpenClawChatSessionPatchReceipt?
            let token = entries[key].flatMap { owner?.beginBatchMutation(target: $0, action: action) }
            defer { owner?.finishMutation(token, receipt: receipt) }
            switch action {
            case .pin, .unpin:
                receipt = try await routeLease.patchSession(
                    key: key,
                    agentID: targets[key]?.agentID,
                    pinned: action == .pin)
            case .archive:
                guard let expectedSessionID = entries[key]?.sessionId?
                    .trimmingCharacters(in: .whitespacesAndNewlines),
                    !expectedSessionID.isEmpty
                else {
                    throw ChatSessionBatchValidationError.cannotArchive
                }
                receipt = try await routeLease.patchSession(
                    key: key,
                    agentID: targets[key]?.agentID,
                    expectedSessionID: expectedSessionID,
                    archived: true)
            case .delete:
                try await routeLease.deleteSession(key: key, agentID: targets[key]?.agentID)
                if owner?.scopeRevision == epoch, let row = entries[key] { owner?.remove(row) }
            }
        }
        let succeeded = Set(result.succeededKeys)
        guard self.isCurrentSession(presentation) else {
            self.refreshSessions(limit: Self.sessionListFetchLimit)
            return result
        }
        switch action {
        case .pin, .unpin:
            let pinned = action == .pin
            for index in self.sessions.indices where owner == nil {
                let entry = self.sessions[index]
                guard succeeded.contains(entry.key), let target = targets[entry.key],
                      self.sessionMatchesTarget(entry, target: target) else { continue }
                self.sessions[index].pinned = pinned
                self.sessions[index].pinnedAt = pinned ? Date().timeIntervalSince1970 * 1000 : nil
            }
            if owner == nil { self.sessions = OpenClawChatSessionListOrganizer.organize(self.sessions) }
        case .archive, .delete:
            if owner == nil {
                self.sessions.removeAll {
                    guard succeeded.contains($0.key), let target = targets[$0.key] else { return false }
                    return self.sessionMatchesTarget($0, target: target)
                }
            }
            if succeeded.contains(where: {
                self.matchesCurrentSessionKey(incoming: $0, agentId: targets[$0]?.agentID, current: self.sessionKey)
            }) {
                self.switchSession(to: self.resolvedMainSessionKey)
            }
        }
        self.refreshSessions(limit: Self.sessionListFetchLimit)
        return result
    }

    public func requestSessionReset() {
        Task { await self.performReset() }
    }

    public func requestSessionCompact() {
        Task { await self.performCompact() }
    }

    public func fetchSessionList(
        search: String?,
        archived: Bool,
        agentID: String? = nil,
        preservingPersonalPinOrder: Bool = false) async -> [OpenClawChatSessionEntry]
    {
        let session = self.currentSessionSnapshot()
        let query = ChatPayloadDecoding.trimmedNonEmptyString(search)
        do {
            let res = try await self.transport.listSessions(
                limit: Self.sessionListFetchLimit,
                search: query,
                archived: archived,
                agentID: agentID ?? session.deliveryAgentID)
            guard self.isCurrentSession(session) else { return [] }
            return OpenClawChatSessionListOrganizer.organize(
                res.sessions,
                preservingPersonalPinOrder: preservingPersonalPinOrder)
        } catch {
            // A superseded (cancelled) fetch must not produce fallback rows;
            // the newer task owns the scoped list. Callers also guard on
            // Task.isCancelled before applying results.
            guard self.isCurrentSession(session), !(error is CancellationError), !Task.isCancelled else { return [] }
            guard !archived else { return [] }
            // sidebar-agent-roster.ts:203 opens management for its agent without changing the conversation.
            let cached = agentID.map { agent in
                (self.sidebarData?.rows ?? self.sessions).filter {
                    !$0.isArchived && ChatSessionSidebarModel.isSessionInActiveAgentScope(
                        key: $0.key,
                        agentID: $0.agentId,
                        activeAgentID: agent)
                }
            } ?? self.sessions
            guard let query else { return cached }
            return OpenClawChatSessionListOrganizer.filter(cached, search: query)
        }
    }

    public func renameSession(key: String, label: String, agentID: String? = nil) {
        let target = self.sessionMutationTarget(key: key, agentID: agentID)
        let nextLabel = ChatPayloadDecoding.trimmedNonEmptyString(label)
        let row = self.sidebarData?.row(
            key: key,
            agentID: target.agentID ?? self.currentSessionSnapshot().deliveryAgentID)
        self.mutateSessionOptimistically(
            target: target,
            field: .label,
            update: { $0.label = nextLabel
                $0.displayName = nextLabel
            },
            mutation: { routeLease in
                try await routeLease.patchSession(
                    key: key,
                    agentID: target.agentID,
                    expectedSessionID: row?.sessionId,
                    label: .some(nextLabel))
            })
    }

    private func mutateSessionOptimistically(
        target: OpenClawChatSessionTarget,
        field: OpenClawChatSessionSidebarData.Field,
        incarnation: String? = nil,
        update: @escaping (inout OpenClawChatSessionEntry) -> Void,
        mutation: @escaping @MainActor (OpenClawChatSessionMutationRouteLease) async throws
            -> OpenClawChatSessionPatchReceipt?)
    {
        let transport = self.transport
        let presentation = self.currentSessionSnapshot()
        let owner = self.sidebarData
        var originals: [OpenClawChatSessionEntry] = []
        let token = owner?.row(key: target.sessionKey, agentID: target.agentID ?? presentation.deliveryAgentID)
            .flatMap { row in
                incarnation == nil || row.sessionId == incarnation ? owner?.beginMutation(
                    target: row,
                    field: field,
                    update: update) : nil
            }
        if owner == nil {
            self.sessions = self.sessions.compactMap { entry in
                guard self.sessionMatchesTarget(entry, target: target) else { return entry }
                originals.append(entry)
                var row = entry
                update(&row)
                return field == .archived && row.isArchived ? nil : row
            }
            if field == .pinned { self.sessions = OpenClawChatSessionListOrganizer.organize(self.sessions) }
        }
        Task {
            do {
                guard let routeLease = await transport.acquireSessionMutationRouteLease() else {
                    throw OpenClawChatTransportSendError.notDispatched
                }
                let receipt = try await mutation(routeLease)
                owner?.finishMutation(token, receipt: receipt)
                self.refreshSessions()
            } catch {
                owner?.finishMutation(token, receipt: nil)
                guard self.isCurrentSession(presentation) else { return }
                self.undoSessionMutation(field, originals: originals, update: update)
                self.reportFailure(String(localized: "Couldn’t update this chat."), error, while: "update chat")
                let failure = error.localizedDescription
                chatSessionActionsLogger.error(
                    "sessions.patch(\(field.rawValue, privacy: .public)) failed \(failure, privacy: .public)")
            }
        }
    }

    private func undoSessionMutation(
        _ field: OpenClawChatSessionSidebarData.Field,
        originals: [OpenClawChatSessionEntry],
        update: (inout OpenClawChatSessionEntry) -> Void)
    {
        guard self.sidebarData == nil, !originals.isEmpty else { return }
        typealias Sidebar = OpenClawChatSessionSidebarData
        var rows = self.sessions
        for original in originals {
            let index = rows.firstIndex { $0.key == original.key && Sidebar.identity($0) == Sidebar.identity(original) }
            if field == .archived {
                if index == nil { rows.append(original) }
                continue
            }
            guard let index, rows[index].sessionId == original.sessionId else { continue }
            var proposed = original
            update(&proposed)
            guard Sidebar.same(field, proposed, rows[index]) else { continue }
            Sidebar.copy(field, from: original, to: &rows[index])
            if field == .label, rows[index].displayName == proposed.displayName {
                rows[index].displayName = original.displayName
            }
            if field == .pinned, Sidebar.same(.snoozed, proposed, rows[index]) {
                Sidebar.copy(.snoozed, from: original, to: &rows[index])
            }
        }
        guard rows != self.sessions else { return }
        if field == .archived { rows = self.applyingLocalUnreadOverrides(to: rows) }
        self.sessions = field == .label ? rows : OpenClawChatSessionListOrganizer.organize(rows)
    }

    public func forkSession(key: String, fromLastCompleted: Bool? = nil, agentID: String? = nil) async {
        guard self.canCreateSessionForImmediateSwitch() else { return }
        let target = self.sessionMutationTarget(key: key, agentID: agentID)
        let initiatingSession = self.currentSessionSnapshot()
        do {
            let stableBoundary = fromLastCompleted ??
                (self.rosterEntry(key: key, agentID: target.agentID ?? self.activeAgentId)?.hasActiveRun == true)
            let createdKey = try await self.transport.forkSession(
                parentKey: key,
                fromLastCompleted: stableBoundary,
                agentID: target.agentID)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !createdKey.isEmpty else { return }
            guard self.isCurrentSession(initiatingSession), self.canCreateSessionForImmediateSwitch() else {
                self.refreshSessions(limit: Self.sessionListFetchLimit)
                return
            }
            self.switchSession(to: createdKey)
        } catch {
            guard self.isCurrentSession(initiatingSession) else { return }
            self.reportFailure(String(localized: "Couldn’t fork this chat."), error, while: "fork chat")
            chatSessionActionsLogger.error(
                "sessions.create(fork) failed \(error.localizedDescription, privacy: .public)")
        }
    }

    public func rewindToMessage(_ message: OpenClawChatMessage) async {
        guard let entryID = Self.sessionMutationEntryID(for: message) else { return }
        guard self.canPerformMessageSessionAction else { return }
        let initiatingSession = self.currentSessionSnapshot()
        let textRevision = self.composerRevision(for: initiatingSession.key)
        guard await self.beginOutboxSessionMutation(initiatingSession) else { return }
        guard self.isCurrentSession(initiatingSession) else {
            await self.cancelOutboxSessionMutation(initiatingSession)
            return
        }
        #if os(iOS)
        let rewind = self.pendingRewind ?? PendingRewind()
        rewind.inFlight += 1
        self.pendingRewind = rewind
        #endif
        do {
            self.invalidateHistoryCursor(replacingCanonicalHistory: true)
            let result = try await self.transport.rewindSession(
                sessionKey: initiatingSession.key,
                entryId: entryID)
            guard self.isCurrentSession(initiatingSession) else {
                await self.recoverOutboxAfterSessionMutationRefreshFailure(
                    initiatingSession,
                    branchingUnsupported: false)
                return
            }
            self.replyTarget = nil
            self.runMessageScopesByRunID.removeAll()
            self.provisionalFinalMessagesByID.removeAll()
            self.sideQuestionIDsByReplyID.removeAll()
            if self.composerRevision(for: initiatingSession.key) == textRevision {
                self.input = result.editorText ?? ""
                self.restoreEditorAttachments(
                    result.editorAttachments,
                    incomplete: result.editorAttachmentsIncomplete == true)
            }
            self.narration = ChatNarration()
            self.invalidateHistoryCursor(replacingCanonicalHistory: true, cuttingTranscript: true)
            let historyRequest = self.beginHistoryRequest(for: initiatingSession)
            _ = await self.refreshHistoryAfterRun(historyRequest: historyRequest)
            guard self.isCurrentSession(initiatingSession) else {
                await self.recoverOutboxAfterSessionMutationRefreshFailure(
                    initiatingSession,
                    branchingUnsupported: false)
                return
            }
            await self.finishRewindRefresh(historyRequest, ownsMutation: true)
        } catch {
            await self.cancelOutboxSessionMutation(initiatingSession)
            guard self.isCurrentSession(initiatingSession) else { return }
            self.reportFailure(String(localized: "Couldn’t go back to this message."), error, while: "rewind")
            chatSessionActionsLogger.error(
                "sessions.rewind failed \(error.localizedDescription, privacy: .public)")
        }
        #if os(iOS)
        rewind.inFlight -= 1
        await self.reconcileRewindNotifications(rewind, for: initiatingSession)
        #endif
    }

    #if os(iOS)
    func reconcileRewindNotifications(_ rewind: PendingRewind, for session: SessionSnapshot) async {
        while rewind.inFlight == 0, self.isCurrentSession(session), self.pendingRewind === rewind {
            guard rewind.revisions.contains(where: { $0 != self.appliedRewindRevision }) else {
                self.pendingRewind = nil
                return
            }
            let revisions = rewind.revisions
            rewind.revisions.removeAll()
            rewind.inFlight += 1
            let refresh = self.refreshAfterSessionCut(branchSwitch: false)
            let generation = self.historyCursorGeneration
            await refresh.value
            rewind.inFlight -= 1
            if self.historyCursorGeneration != generation { rewind.revisions.formUnion(revisions) }
        }
    }
    #endif

    func finishRewindRefresh(_ request: HistoryRequest, ownsMutation: Bool = false) async {
        #if os(iOS)
        let generation = self.historyCursorGeneration
        guard ownsMutation || request.cursorGeneration == generation else { return }
        let rewind = self.pendingRewind
        let revision = rewind?.historyRevision
        if await self.refreshSessionBranches(confirmingBranchChange: true), let revision {
            rewind?.revisions.remove(revision)
            if self.pendingRewind === rewind, generation == self.historyCursorGeneration {
                self.appliedRewindRevision = revision
            }
        }
        #else
        await self.refreshSessionBranches(confirmingBranchChange: true)
        #endif
    }

    @discardableResult
    public func refreshSessionBranches(confirmingBranchChange: Bool = false) async -> Bool {
        let session = self.currentSessionSnapshot()
        let refreshGeneration = self.beginSessionBranchesRefresh()
        let previousState = await self.captureOutboxBranchState(for: session)
        return await self.performSessionBranchesRefresh(
            for: session,
            refreshGeneration: refreshGeneration,
            previousState: previousState,
            purpose: confirmingBranchChange ? .finalizeMutation : .readOnly)
    }

    func refreshSessionBranches(
        for session: SessionSnapshot,
        preBootstrapBranchState: OpenClawChatOutboxBranchState?) async -> Bool
    {
        let refreshGeneration = self.beginSessionBranchesRefresh()
        return await self.performSessionBranchesRefresh(
            for: session,
            refreshGeneration: refreshGeneration,
            previousState: preBootstrapBranchState,
            purpose: .reconcile)
    }

    private func beginSessionBranchesRefresh() -> UInt64 {
        self.sessionBranchesRefreshGeneration &+= 1
        self.isLoadingSessionBranches = true
        return self.sessionBranchesRefreshGeneration
    }

    private func performSessionBranchesRefresh(
        for session: SessionSnapshot,
        refreshGeneration: UInt64,
        previousState: OpenClawChatOutboxBranchState?,
        purpose: SessionBranchesRefreshPurpose) async -> Bool
    {
        let connectionGeneration = self.outboxBranchConnectionGeneration
        defer {
            if self.isCurrentSession(session),
               refreshGeneration == self.sessionBranchesRefreshGeneration
            {
                self.isLoadingSessionBranches = false
            }
        }
        do {
            let response = try await self.requestSessionBranchListing(
                sessionKey: session.key,
                agentID: self.outboxAgentID(for: session))
            guard self.isCurrentSession(session),
                  refreshGeneration == self.sessionBranchesRefreshGeneration,
                  connectionGeneration == self.outboxBranchConnectionGeneration
            else {
                if case .finalizeMutation = purpose {
                    await self.recoverOutboxAfterSessionMutationRefreshFailure(
                        session,
                        branchingUnsupported: false)
                }
                return false
            }
            switch purpose {
            case .readOnly:
                if let outbox = self.outbox,
                   let scope = self.outboxBranchScope(for: session),
                   let expectedEpoch = previousState?.epoch,
                   let activeLeafEntryID = Self.activeBranchLeafEntryID(in: response.branches)
                {
                    _ = await outbox.updateLastActiveLeafEntryID(
                        activeLeafEntryID,
                        expectedEpoch: expectedEpoch,
                        for: scope)
                }
            case .reconcile:
                guard await self.reconcileOutboxBranchScope(
                    self.outboxBranchScope(for: session),
                    branches: response.branches,
                    previousState: previousState,
                    capturedSession: session)
                else {
                    self.pauseOutboxBranchScope(session)
                    return false
                }
            case .finalizeMutation:
                guard let activeLeafEntryID = Self.activeBranchLeafEntryID(in: response.branches),
                      await self.confirmOutboxBranchChange(
                          session,
                          activeLeafEntryID: activeLeafEntryID)
                else {
                    #if os(iOS)
                    if !self.historyRequiresCanonicalReplacement, !response.branches.contains(where: \.active) {
                        self.sessionBranches = response.branches
                        self.appliedRewindRevision = self.pendingRewind?.historyRevision
                    }
                    #endif
                    await self.recoverOutboxAfterSessionMutationRefreshFailure(
                        session,
                        branchingUnsupported: false)
                    return false
                }
            }
            guard self.isCurrentSession(session),
                  refreshGeneration == self.sessionBranchesRefreshGeneration
            else { return false }
            self.sessionBranches = response.branches
            self.flushOutboxIfNeeded()
            return true
        } catch {
            guard self.isCurrentSession(session),
                  refreshGeneration == self.sessionBranchesRefreshGeneration,
                  connectionGeneration == self.outboxBranchConnectionGeneration
            else {
                if case .finalizeMutation = purpose {
                    await self.recoverOutboxAfterSessionMutationRefreshFailure(
                        session,
                        branchingUnsupported: false)
                }
                return false
            }
            chatSessionActionsLogger.debug(
                "sessions.branches.list failed \(error.localizedDescription, privacy: .public)")
            let branchingUnsupported = Self.branchListingIsUnsupported(error)
            switch purpose {
            case .readOnly:
                break
            case .reconcile where branchingUnsupported:
                self.allowOutboxReplayWithoutBranching(session)
            case .reconcile:
                self.pauseOutboxBranchScope(session)
            case .finalizeMutation:
                await self.recoverOutboxAfterSessionMutationRefreshFailure(
                    session,
                    branchingUnsupported: branchingUnsupported)
            }
            return false
        }
    }

    var canSwitchSessionBranch: Bool {
        !self.hasBlockingRunActivity &&
            !self.isSending &&
            !self.isAborting &&
            !self.hasUnresolvedOutboxCommandsForCurrentSession
    }

    var canPerformMessageSessionAction: Bool {
        !self.hasBlockingRunActivity &&
            !self.isSending &&
            !self.isAborting &&
            !self.hasPendingOutboxCommandsForCurrentSession
    }

    public func switchToBranch(_ leafEntryId: String) async {
        let normalizedLeafEntryID = leafEntryId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalizedLeafEntryID.isEmpty else { return }
        guard self.canSwitchSessionBranch else { return }
        guard !self.sessionBranches.contains(where: {
            $0.leafEntryId == normalizedLeafEntryID && $0.active
        }) else { return }
        let initiatingSession = self.currentSessionSnapshot()
        let switchActivity = self.beginSessionBranchSwitchActivity(for: initiatingSession)
        defer { self.endSessionBranchSwitchActivity(switchActivity) }
        guard await self.beginOutboxSessionMutation(initiatingSession) else {
            return
        }
        guard self.isCurrentSessionBranchSwitchActivity(switchActivity) else {
            await self.cancelOutboxSessionMutation(initiatingSession)
            return
        }
        do {
            try await self.transport.switchSessionBranch(
                sessionKey: initiatingSession.key,
                agentID: self.outboxAgentID(for: initiatingSession),
                leafEntryId: normalizedLeafEntryID)
            guard self.isCurrentSessionBranchSwitchActivity(switchActivity) else {
                if await self.confirmOutboxBranchChange(
                    initiatingSession,
                    activeLeafEntryID: normalizedLeafEntryID) == false
                {
                    await self.recoverOutboxAfterSessionMutationRefreshFailure(
                        initiatingSession,
                        branchingUnsupported: false)
                }
                return
            }
            self.replyTarget = nil
            self.runMessageScopesByRunID.removeAll()
            self.provisionalFinalMessagesByID.removeAll()
            self.sideQuestionIDsByReplyID.removeAll()
            self.narration = ChatNarration()
            self.invalidateHistoryCursor(replacingCanonicalHistory: true, cuttingTranscript: true)
            await self.reconcileSessionBranchChange(
                switchActivity,
                confirmedLeafEntryID: normalizedLeafEntryID)
        } catch {
            await self.cancelOutboxSessionMutation(initiatingSession)
            guard self.isCurrentSessionBranchSwitchActivity(switchActivity) else { return }
            self.reportFailure(String(localized: "Couldn’t switch branches."), error, while: "switch branch")
            chatSessionActionsLogger.error(
                "sessions.branches.switch failed \(error.localizedDescription, privacy: .public)")
        }
    }

    /// Dispatch parity with forkSession(key:): per-request server-lease guards in the
    /// transport plus post-RPC staleness re-checks, not the patch-flow route lease,
    /// which does not expose fork/rewind and would widen the lease API for no sibling.
    public func forkAtMessage(_ message: OpenClawChatMessage) async {
        guard let entryID = Self.sessionMutationEntryID(for: message) else { return }
        guard self.canPerformMessageSessionAction else { return }
        guard self.canCreateSessionForImmediateSwitch() else { return }
        let initiatingSession = self.currentSessionSnapshot()
        guard await self.beginOutboxSessionMutation(initiatingSession) else { return }
        guard self.isCurrentSession(initiatingSession), self.canCreateSessionForImmediateSwitch() else {
            await self.cancelOutboxSessionMutation(initiatingSession)
            return
        }
        do {
            let result = try await self.transport.forkSessionAtMessage(
                sessionKey: initiatingSession.key,
                entryId: entryID)
            // Fork leaves the source transcript unchanged, so its lease is only an entry gate.
            // Rewind repoints the source scope and confirms an epoch change instead.
            await self.cancelOutboxSessionMutation(initiatingSession)
            let createdKey = result.sessionKey.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !createdKey.isEmpty else { return }
            guard self.isCurrentSession(initiatingSession),
                  !self.hasBlockingRunActivity,
                  !self.isSending,
                  !self.isAborting,
                  self.canCreateSessionForImmediateSwitch()
            else {
                self.refreshSessions(limit: Self.sessionListFetchLimit)
                return
            }
            self.switchSession(to: createdKey)
            guard self.sessionKey == createdKey else { return }
            self.input = result.editorText ?? ""
            self.restoreEditorAttachments(
                result.editorAttachments,
                incomplete: result.editorAttachmentsIncomplete == true)
        } catch {
            await self.cancelOutboxSessionMutation(initiatingSession)
            guard self.isCurrentSession(initiatingSession) else { return }
            self.reportFailure(String(localized: "Couldn’t fork from this message."), error, while: "fork at message")
            chatSessionActionsLogger.error(
                "sessions.fork failed \(error.localizedDescription, privacy: .public)")
        }
    }

    private static func sessionMutationEntryID(for message: OpenClawChatMessage) -> String? {
        guard message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "user"
        else { return nil }
        return ChatPayloadDecoding.trimmedNonEmptyString(message.transcriptMessageID)
    }

    public func setSessionUnread(key: String, unread: Bool, agentID: String? = nil) {
        let target = self.sessionMutationTarget(key: key, agentID: agentID)
        let identityKey = self.sessionMutationIdentity(for: key, agentID: target.agentID)
        let transport = self.transport
        let scopeRevision = self.sidebarData?.scopeRevision
        let owner = self.sidebarData
        let previousEntry = self.rosterEntry(key: key, agentID: target.agentID ?? self.activeAgentId)
        let token = previousEntry.flatMap { owner?.beginMutation(
            target: $0,
            field: .unread,
            update: { $0.unread = unread }) }
        let rollbackUnread = self.unreadPatchGuard.confirmedUnread(key: identityKey) ?? previousEntry?.unread
        let revision = self.unreadPatchGuard.beginExplicitPatch(
            key: identityKey,
            unread: unread,
            isActive: self.matchesCurrentSessionKey(incoming: key, agentId: target.agentID, current: self.sessionKey))
        if owner == nil,
           let index = self.sessions.firstIndex(where: { self.sessionMatchesTarget($0, target: target) })
        {
            self.sessions[index].unread = unread
        }
        let routeLease = Task { await transport.acquireSessionMutationRouteLease() }
        let operation = self.unreadMutationQueue.reserve(
            routeLease: routeLease,
            queueKey: identityKey,
            routeKey: key,
            agentID: target.agentID,
            expectedSessionID: self.sidebarData == nil ? nil : previousEntry?.sessionId,
            unread: unread)
        Task {
            do {
                let receipt = try await operation.value
                owner?.finishMutation(token, receipt: receipt)
                guard self.unreadPatchGuard.patchSucceeded(
                    key: identityKey,
                    unread: unread,
                    revision: revision)
                else { return }
                if unread || !self.applySidebarReadReceipt(
                    receipt,
                    target: previousEntry,
                    scopeRevision: scopeRevision)
                {
                    self.refreshSessions()
                }
            } catch {
                owner?.finishMutation(token, receipt: nil)
                guard self.unreadPatchGuard.patchFailed(key: identityKey, revision: revision) else { return }
                if owner == nil, let index = self.sessions.firstIndex(where: { self.sessionMatchesTarget(
                    $0,
                    target: target) }),
                    self.sessions[index].unread == unread
                {
                    self.sessions[index].unread = rollbackUnread
                }
                self.refreshSessions()
                self.reportFailure(
                    String(localized: "Couldn’t change this chat’s unread mark."),
                    error,
                    while: "set unread")
                chatSessionActionsLogger.error(
                    "sessions.patch(unread) failed \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    public func setSessionColor(key: String, color: String?, agentID: String? = nil) async {
        let target = self.sessionMutationTarget(key: key, agentID: agentID)
        let owner = self.sidebarData
        let row = self.rosterEntry(key: key, agentID: target.agentID ?? self.activeAgentId)
        let token = row.flatMap { owner?.beginMutation(target: $0, field: .color, update: { $0.color = color }) }
        var receipt: OpenClawChatSessionPatchReceipt?
        defer { owner?.finishMutation(token, receipt: receipt) }
        do {
            let routeLease = await self.transport.acquireSessionMutationRouteLease()
            guard let routeLease else { throw OpenClawChatTransportSendError.notDispatched }
            receipt = try await routeLease.patchSession(
                key: key,
                agentID: target.agentID,
                color: .some(color))
            self.refreshSessions(limit: Self.sessionListFetchLimit)
        } catch {
            self.reportFailure(String(localized: "Couldn’t change this chat’s color."), error, while: "set color")
        }
    }

    public func setSessionPinned(key: String, pinned: Bool, agentID: String? = nil) {
        let target = self.sessionMutationTarget(key: key, agentID: agentID)
        let row = self.sidebarData?.row(key: key, agentID: target.agentID ?? self.activeAgentId)
        #if os(macOS)
        if pinned, let observed = self.rosterEntry(key: key, agentID: target.agentID ?? self.activeAgentId),
           observed.isSnoozed(at: self.sidebarRosterClock.gatewayDate()) { return }
        #endif
        let pinnedAt = pinned ? Date().timeIntervalSince1970 * 1000 : nil
        self.mutateSessionOptimistically(
            target: target,
            field: .pinned,
            update: { $0.pinned = pinned
                $0.pinnedAt = pinnedAt
                #if !os(macOS)
                if pinned {
                    $0.snoozedUntil = nil
                    $0.snoozedAt = nil
                }
                #endif
            },
            mutation: { routeLease in
                try await routeLease.patchSession(
                    key: key,
                    agentID: target.agentID,
                    expectedSessionID: row?.sessionId,
                    pinned: pinned)
            })
    }

    public func setSessionArchived(_ session: OpenClawChatSessionEntry, archived: Bool) {
        let key = session.key
        let target = self.sessionMutationTarget(key: key, agentID: session.agentId)
        guard archived else {
            Task { await self.restoreSession(session) }
            return
        }
        guard let expectedSessionID = ChatPayloadDecoding.trimmedNonEmptyString(session.sessionId) else {
            self.errorText = String(localized: "Couldn’t archive this chat.")
            return
        }
        self.mutateSessionOptimistically(
            target: target,
            field: .archived,
            incarnation: session.sessionId,
            update: { $0.archived = true
                $0.pinned = false
                $0.pinnedAt = nil
                $0.snoozedUntil = nil
                $0.snoozedAt = nil
            },
            mutation: { routeLease in
                let receipt = try await routeLease.patchSession(
                    key: key,
                    agentID: target.agentID,
                    expectedSessionID: expectedSessionID,
                    archived: true)
                if self.matchesCurrentSessionKey(incoming: key, agentId: target.agentID, current: self.sessionKey) {
                    // The archived session rejects new sends; return to the main session.
                    self.switchSession(to: self.resolvedMainSessionKey)
                }
                return receipt
            })
    }

    /// Restores an archived session. Returns false (with `errorText` set) on
    /// failure so open-flows can avoid switching into a still-archived session.
    @discardableResult
    public func restoreSession(_ session: OpenClawChatSessionEntry) async -> Bool {
        let target = self.sessionMutationTarget(key: session.key, agentID: session.agentId)
        guard let expectedSessionID = ChatPayloadDecoding.trimmedNonEmptyString(session.sessionId) else {
            self.errorText = String(localized: "Couldn’t restore this chat.")
            return false
        }
        let owner = self.sidebarData
        let token = owner?.beginMutation(target: session, field: .archived, update: { $0.archived = false
            $0.archivedAt = nil
        })
        var receipt: OpenClawChatSessionPatchReceipt?
        defer { owner?.finishMutation(token, receipt: receipt) }
        do {
            guard let routeLease = await self.transport.acquireSessionMutationRouteLease() else {
                throw OpenClawChatTransportSendError.notDispatched
            }
            receipt = try await routeLease.patchSession(
                key: session.key,
                agentID: target.agentID,
                expectedSessionID: expectedSessionID,
                archived: false)
            self.refreshSessions()
            return true
        } catch {
            self.reportFailure(String(localized: "Couldn’t restore this chat."), error, while: "restore chat")
            return false
        }
    }

    func markCurrentSessionReadIfPresented(_ session: SessionSnapshot) async {
        guard self.outboxRestoreEvidence.isComposerPresentationActive else { return }
        await self.markCurrentSessionReadAfterActivation(session, fallbackEntry: nil)
    }

    func markCurrentSessionReadAfterActivation(
        _ session: SessionSnapshot,
        fallbackEntry: OpenClawChatSessionEntry?) async
    {
        guard self.isCurrentSession(session), self.hasAppliedLiveHistory,
              let entry = self.currentSessionEntry() ?? fallbackEntry,
              let revision = self.unreadPatchGuard.shouldPatch(
                  key: self.sessionMutationIdentity(for: entry.key, listedKey: entry.key, agentID: entry.agentId),
                  unread: entry.unread,
                  markedUnreadAt: entry.markedUnreadAt)
        else { return }
        let identityKey = self.sessionMutationIdentity(for: entry.key, listedKey: entry.key, agentID: entry.agentId)
        let target = self.sessionMutationTarget(key: entry.key, agentID: entry.agentId)
        let transport = self.transport
        let scopeRevision = self.sidebarData?.scopeRevision
        let routeLease = Task { await transport.acquireSessionMutationRouteLease() }
        let operation = self.unreadMutationQueue.reserve(
            routeLease: routeLease,
            queueKey: identityKey,
            routeKey: entry.key,
            agentID: target.agentID,
            expectedMarkedUnreadAt: .some(entry.markedUnreadAt),
            expectedSessionID: self.sidebarData == nil ? nil : entry.sessionId,
            unread: false)
        do {
            let receipt = try await operation.value
            guard self.unreadPatchGuard.patchSucceeded(
                key: identityKey,
                unread: false,
                revision: revision)
            else { return }
            if !self.applySidebarReadReceipt(receipt, target: entry, scopeRevision: scopeRevision) {
                self.refreshSessions(limit: nil, openChatOnly: true)
            }
        } catch {
            guard self.unreadPatchGuard.patchFailed(key: identityKey, revision: revision) else { return }
            chatSessionActionsLogger.error(
                "sessions.patch(unread=false) failed \(error.localizedDescription, privacy: .public)")
        }
    }
}

public struct OpenClawChatDraftProject: Sendable, Equatable {
    public let id: String
    public let name: String
    public let worktree: Bool?

    public init(id: String, name: String, worktree: Bool?) {
        self.id = id
        self.name = name
        self.worktree = worktree
    }
}

extension OpenClawChatViewModel {
    /// A new conversation has a stable local address before its first submission.
    /// Keeping it out of the roster avoids empty server-side sessions on navigation.
    struct NewChatDraft {
        let key: String
        let agentID: String?
        var project: OpenClawChatDraftProject?
        var projectApplied = false
        var settings = OpenClawChatSessionSettingsPatch()
        var settingsApplied = false
        var title: String?
        var requestsComposerFocus = false

        var entry: OpenClawChatSessionEntry {
            var entry = OpenClawChatSessionEntry(
                key: self.key,
                agentId: self.agentID,
                isMain: false,
                thinkingLevel: self.settings.thinkingLevel.flatMap(\.self),
                verboseLevel: self.settings.verboseLevel.flatMap(\.self),
                model: self.settings.model.flatMap(\.self))
            entry.derivedTitle = self.title
            entry.fastMode = self.settings.fastMode.flatMap(\.self)
            entry.effectiveFastMode = entry.fastMode
            entry.permissionMode = self.settings.permissionMode.flatMap(\.self)
            entry.toolOverrides = self.settings.toolOverrides.flatMap(\.self)
            return entry
        }

        static func title(text: String, attachmentName: String?) -> String? {
            text.split(whereSeparator: \.isNewline).lazy
                .map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty } ?? attachmentName
        }
    }

    public static func isProjectDraftKey(_ key: String) -> Bool {
        guard let local = key.split(separator: ":").last,
              local.hasPrefix(Self.projectDraftKeyPrefix)
        else { return false }
        return UUID(uuidString: String(local.dropFirst(Self.projectDraftKeyPrefix.count))) != nil
    }

    public var requiresNewChatDestination: Bool {
        #if os(iOS)
        self.newChatDraft?.key != self.sessionKey && self.projectBindingConfirmed != true &&
            Self.isProjectDraftKey(self.sessionKey) &&
            ChatPayloadDecoding.trimmedNonEmptyString(self.activeSessionEntry()?.projectId) == nil
        #else
        return false
        #endif
    }

    public var restoredDraftBindingUnknown: Bool {
        self.requiresNewChatDestination && self.projectBindingConfirmed == nil
    }

    public static func projectBinding(
        for key: String,
        request: (OpenClawChatGatewayRequest) async throws -> Data) async -> Bool?
    {
        struct Descriptor: Decodable {
            let session: OpenClawChatSessionEntry?
        }
        let lookup = OpenClawChatGatewayRequest(
            method: "sessions.describe",
            params: ["key": .init(key)],
            timeoutMs: 4000)
        guard let data = try? await request(lookup),
              let descriptor = try? JSONDecoder().decode(Descriptor.self, from: data)
        else { return nil }
        guard let entry = descriptor.session, entry.key == key else { return false }
        return ChatPayloadDecoding.trimmedNonEmptyString(entry.projectId) != nil
    }

    func resolveRestoredDraftBinding(for session: SessionSnapshot) async {
        guard self.requiresNewChatDestination, let gateway = self.transport as? any OpenClawChatGatewayTransport
        else { return }
        let confirmed = await Self.projectBinding(for: self.composerSessionKey(for: session.key)) {
            try await gateway.requestChatGateway($0)
        }
        guard self.isCurrentSession(session), self.requiresNewChatDestination else { return }
        self.projectBindingConfirmed = confirmed
    }

    public var isNewChatDraft: Bool {
        self.requiresNewChatDestination || (self.newChatDraft?.key == self.sessionKey &&
            !self.messages.contains(where: { $0.role == "user" }))
    }

    public var newChatDraftProject: OpenClawChatDraftProject? {
        self.newChatDraft?.key == self.sessionKey ? self.newChatDraft?.project : nil
    }

    public var canChangeNewChatDraftAgent: Bool {
        !self.requiresNewChatDestination && !self.isSubmittingDraft && self.newChatDraftProject == nil
    }

    public var canSelectNewChatDraftProject: Bool {
        guard !self.isSubmittingDraft, self.composerDraftStore == nil || self.composerDraftKey != nil
        else { return false }
        return (self.requiresNewChatDestination && !self.isLoading) ||
            (self.isNewChatDraft && self.newChatDraft?.projectApplied == false)
    }

    public func selectNewChatDraftProject(_ project: OpenClawChatDraftProject?, for key: String) {
        guard self.canSelectNewChatDraftProject, self.sessionKey == key else { return }
        let draft: NewChatDraft
        if self.requiresNewChatDestination {
            draft = NewChatDraft(key: key, agentID: OpenClawChatSessionKey.agentID(from: key) ?? self.selectedAgentID)
        } else {
            guard let current = self.newChatDraft, current.project != project else { return }
            draft = current
        }
        guard self.canCreateSessionForImmediateSwitch() else { return }
        let freshKey = self.generatedNewSessionKey(agentID: draft.agentID, forProject: project != nil)
        var fresh = NewChatDraft(
            key: freshKey,
            agentID: draft.agentID,
            requestsComposerFocus: draft.requestsComposerFocus)
        fresh.project = project
        fresh.settings = draft.settings
        self.moveComposerToFreshSession(fresh)
    }

    func unappliedNewChatDraft(for session: SessionSnapshot) -> NewChatDraft? {
        self.newChatDraft.flatMap { $0.key == session.key && !$0.settingsApplied ? $0 : nil }
    }

    func restoreQueuedNewChatDraft(from commands: [OpenClawChatOutboxCommand]) {
        guard self.newChatDraft == nil,
              let command = commands.first(where: { $0.newChatSettings != nil && $0.status != .awaitingConfirmation }),
              let settings = command.newChatSettings, command.sessionKey == self.sessionKey else { return }
        self.newChatDraft = NewChatDraft(
            key: command.sessionKey,
            agentID: command.agentID,
            settings: settings,
            settingsApplied: true,
            title: NewChatDraft.title(text: command.text, attachmentName: command.attachments.first?.fileName))
    }

    func newChatDraftSettingsLease(for target: ModelPatchTarget) -> OpenClawChatSessionSettingsRouteLease? {
        guard let draft = self.newChatDraft, draft.key == self.sessionKey,
              self.matchesCurrentSessionKey(incoming: target.canonicalSessionKey, current: draft.key)
        else { return nil }
        let key = draft.key
        return OpenClawChatSessionSettingsRouteLease { [weak self] _, _, patch in
            guard let self else { throw CancellationError() }
            return try await self.stageNewChatDraftSettings(patch, expectedKey: key)
        }
    }

    func stageNewChatDraftSettings(
        _ patch: OpenClawChatSessionSettingsPatch,
        expectedKey: String) throws -> OpenClawChatModelPatchResult?
    {
        guard self.newChatDraft?.key == expectedKey, self.sessionKey == expectedKey else {
            throw CancellationError()
        }
        return self.stageNewChatDraftSettings(patch)
    }

    @discardableResult
    func stageNewChatDraftSettings(_ patch: OpenClawChatSessionSettingsPatch) -> OpenClawChatModelPatchResult? {
        guard var draft = self.newChatDraft, draft.key == self.sessionKey else { return nil }
        let previous = draft.settings
        draft.settings = OpenClawChatSessionSettingsPatch(
            model: patch.model == nil ? previous.model : patch.model,
            thinkingLevel: patch.thinkingLevel == nil ? previous.thinkingLevel : patch.thinkingLevel,
            fastMode: patch.fastMode == nil ? previous.fastMode : patch.fastMode,
            verboseLevel: patch.verboseLevel == nil ? previous.verboseLevel : patch.verboseLevel,
            permissionMode: patch.permissionMode == nil ? previous.permissionMode : patch.permissionMode,
            toolOverrides: patch.toolOverrides == nil ? previous.toolOverrides : patch.toolOverrides)
        draft.settingsApplied = false
        self.newChatDraft = draft
        let entry = draft.entry
        return OpenClawChatModelPatchResult(
            key: entry.key,
            modelProvider: entry.modelProvider,
            model: entry.model,
            thinkingLevel: entry.thinkingLevel,
            fastMode: entry.fastMode,
            effectiveFastMode: entry.effectiveFastMode,
            verboseLevel: entry.verboseLevel,
            permissionMode: entry.permissionMode,
            toolOverrides: entry.toolOverrides)
    }

    func prepareNewChatDraftProject(
        for session: SessionSnapshot,
        attachments: [OpenClawPendingAttachment] = []) async -> Bool
    {
        if self.sessionKey == session.key, self.requiresNewChatDestination {
            self
                .errorText =
                String(localized: "Choose a project or Agent workspace before sending this restored draft.")
            return false
        }
        guard let draft = self.newChatDraft, draft.key == session.key,
              let project = draft.project, !draft.projectApplied
        else { return true }
        guard self.isCurrentSession(session) else { return false }
        if !self.healthOK {
            await self.pollHealthIfNeeded(force: true, sessionSnapshot: session)
        }
        guard self.isCurrentSession(session) else { return false }
        guard self.healthOK else {
            self.errorText = String(localized: "Connect to start this chat in the selected project.")
            return false
        }
        guard await self.validateAttachmentBudgetForSend(attachments, session: session),
              self.newChatDraft?.key == draft.key, self.newChatDraft?.project == project
        else { return false }
        do {
            try await self.transport.createDraftProjectSession(
                key: draft.key,
                agentID: session.deliveryAgentID,
                projectID: project.id,
                worktree: project.worktree)
            guard self.isCurrentSession(session) else { return false }
            self.projectBindingConfirmed = true
            self.newChatDraft?.projectApplied = true
            return true
        } catch {
            if self.isCurrentSession(session) {
                self.reportFailure(
                    String(localized: "Couldn’t start a chat in this project. Choose another project, or try again."),
                    error,
                    while: "create project chat")
            }
            return false
        }
    }

    public func prepareNewChatDraftProjectForTurn(focusedSessionKey: String) async -> Bool {
        guard self.sessionKey == focusedSessionKey,
              self.requiresNewChatDestination || self.newChatDraft?.key == focusedSessionKey
        else { return true }
        guard !self.isSubmittingDraft else { return false }
        self.isSubmittingDraft = true
        defer { self.isSubmittingDraft = false }
        return await self.prepareNewChatDraftProject(for: self.currentSessionSnapshot())
    }

    func prepareNewChatDraftSettings(for session: SessionSnapshot) async -> Bool {
        guard self.newChatDraft?.key == session.key else { return true }
        await self.waitForPendingSessionSettings(for: self.currentModelPatchTarget())
        guard self.isCurrentSession(session), let draft = self.newChatDraft, draft.key == session.key else {
            return false
        }
        let settings = draft.settings
        guard !draft.settingsApplied, settings != OpenClawChatSessionSettingsPatch() else { return true }
        if !self.healthOK {
            await self.pollHealthIfNeeded(force: true, sessionSnapshot: session)
        }
        guard self.isCurrentSession(session) else { return false }
        guard self.healthOK else {
            guard self.outbox == nil else { return true }
            self.errorText = String(localized: "Connect to send with these chat settings.")
            return false
        }
        do {
            guard let lease = await self.transport.acquireSessionSettingsRouteLease(),
                  self.isCurrentSession(session)
            else { throw OpenClawChatTransportSendError.notDispatched }
            // This UUID belongs to the local draft. Retrying the same settings
            // on that address is idempotent even if an earlier reply was lost.
            _ = try await lease.patchSessionSettings(session.key, session.deliveryAgentID, settings)
            guard self.isCurrentSession(session), self.newChatDraft?.key == session.key else { return false }
            self.newChatDraft?.settingsApplied = true
            return true
        } catch {
            if self.isCurrentSession(session) {
                self.reportFailure(
                    String(localized: "Couldn’t apply this chat’s settings."),
                    error,
                    while: "apply new chat settings")
            }
            return false
        }
    }
}
