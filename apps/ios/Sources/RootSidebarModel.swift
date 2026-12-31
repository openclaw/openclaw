import Foundation
import Observation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol

enum ChatSessionRowsRequest {
    static func send<Value>(
        _ params: [String: AnyCodable],
        isolation _: isolated (any Actor)? = #isolation,
        request: ([String: AnyCodable]) async throws -> Value) async throws -> Value
    {
        do {
            return try await request(params)
        } catch let error as GatewayResponseError where
            params["ifRowsRevision"] != nil && error.method == "sessions.list" &&
            error.code == "INVALID_REQUEST" &&
            error.message == "invalid sessions.list params: at root: unexpected property 'ifRowsRevision'"
        {
            return try await request(params.filter { $0.key != "ifRowsRevision" })
        }
    }
}

struct ChatSessionRosterPageQuery: Hashable {
    let gatewayID: String?
    let profileID: String?
    let agentID: String?
    let limit: Int
    let offset: Int
}

struct ChatSessionRosterSnapshot: Sendable {
    private static let maximumPageCount = 50
    fileprivate static let maximumSessionCount = 10000

    let sessions: [OpenClawChatSessionEntry]
    let isCached: Bool
    let totalCount: Int?
    let isComplete: Bool

    init(
        sessions: [OpenClawChatSessionEntry],
        isCached: Bool,
        totalCount: Int? = nil,
        isComplete: Bool = true)
    {
        self.sessions = sessions
        self.isCached = isCached
        self.totalCount = totalCount
        self.isComplete = isComplete
    }

    /// User-facing notice for a partial roster (a later page failed or a scan bound was hit),
    /// letting consumers keep the retained rows visible while offering a refresh path.
    /// `nil` when the snapshot is complete or served from cache. Completeness compares the rows the
    /// Gateway returned with its total, before lists hide subagent runs. The sentence carries no count:
    /// that total includes hidden runs, so no number in it would be about sessions a person can see.
    var incompleteLoadMessage: String? {
        guard !self.isComplete, !self.isCached else { return nil }
        return String(localized: "Couldn’t load some sessions. Try again.")
    }

    @MainActor
    static func collect(
        fetchPage: @MainActor (Int) async throws -> OpenClawChatSessionsListResponse) async throws -> Self
    {
        var sessions: [OpenClawChatSessionEntry] = []
        var rowIndices: [String: Int] = [:]
        var totalCount: Int?
        var offset = 0
        var pageCount = 0

        while true {
            try Task.checkCancellation()
            // Match sessions.list's bounded scan so a changing Gateway snapshot
            // cannot keep a sidebar refresh alive forever.
            guard pageCount < Self.maximumPageCount, sessions.count < Self.maximumSessionCount else {
                return Self(sessions: sessions, isCached: false, totalCount: totalCount, isComplete: false)
            }
            pageCount += 1
            let response: OpenClawChatSessionsListResponse
            do {
                response = try await fetchPage(offset)
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                guard !sessions.isEmpty else { throw error }
                return Self(sessions: sessions, isCached: false, totalCount: totalCount, isComplete: false)
            }
            try Task.checkCancellation()

            if let count = response.totalCount {
                totalCount = count
            }
            for session in response.sessions {
                if let index = rowIndices[session.key] {
                    sessions[index] = session
                } else {
                    guard sessions.count < Self.maximumSessionCount else {
                        return Self(sessions: sessions, isCached: false, totalCount: totalCount, isComplete: false)
                    }
                    rowIndices[session.key] = sessions.count
                    sessions.append(session)
                }
            }

            let advancedOffset = offset + response.sessions.count
            let hasMore = response.hasMore ?? totalCount.map { advancedOffset < $0 } ?? false
            guard hasMore else {
                let isComplete = totalCount.map { sessions.count >= $0 } ?? true
                return Self(sessions: sessions, isCached: false, totalCount: totalCount, isComplete: isComplete)
            }

            let nextOffset = response.nextOffset ?? advancedOffset
            guard !response.sessions.isEmpty,
                  nextOffset > offset,
                  totalCount.map({ nextOffset < $0 }) ?? true
            else {
                return Self(sessions: sessions, isCached: false, totalCount: totalCount, isComplete: false)
            }
            offset = nextOffset
        }
    }
}

extension NodeAppModel {
    fileprivate func loadChatSessionRosterPage(
        route: GatewayNodeSessionRoute,
        agentID: String?,
        limit: Int,
        offset: Int = 0,
        search: String? = nil,
        archived: Bool = false) async throws -> OpenClawChatSessionsListResponse
    {
        let base = OpenClawChatGatewayRequests.sessionsList(
            limit: limit,
            search: search,
            archived: archived,
            agentID: agentID,
            offset: offset)
        // ui/src/lib/sessions/session-list-query.ts:54: lists ask for titles derived from the first message.
        var params = base.params
        params["includeDerivedTitles"] = AnyCodable(true)
        let query = ChatSessionRosterPageQuery(
            gatewayID: self.chatTranscriptCacheGatewayID,
            profileID: self.sidebarProfileID,
            agentID: agentID,
            limit: limit,
            offset: offset)
        let keepsRows = search == nil && !archived
        let previous = keepsRows ? self.rosterPages[query] : nil
        if limit > 1 {
            params["ifRowsRevision"] = AnyCodable(previous?.rowsRevision.map { "delta:\($0)" } ?? "")
        }
        let response: Result<OpenClawChatSessionsListResponse, Error>
        do {
            response = try await .success(ChatSessionRowsRequest.send(params) { params in
                try await self.operatorSession.request(
                    method: base.method,
                    params: params,
                    timeoutMs: base.timeoutMs,
                    ifCurrentRoute: route,
                    as: OpenClawChatSessionsListResponse.self)
            })
        } catch {
            response = .failure(error)
        }
        guard await self.operatorSession.currentRoute() == route else {
            throw CancellationError()
        }
        if let page = try response.get().applied(to: previous) {
            if keepsRows, page.rowsRevision != nil {
                self.rosterPages = self.rosterPages.filter {
                    $0.key.gatewayID == query.gatewayID && $0.key.profileID == query.profileID &&
                        $0.key.agentID == query.agentID
                }
                self.rosterPages[query] = page
            }
            return page
        }
        guard previous != nil else { throw URLError(.cannotParseResponse) }
        self.rosterPages[query] = nil
        return try await self.loadChatSessionRosterPage(
            route: route, agentID: agentID, limit: limit, offset: offset, search: search, archived: archived)
    }

    func loadChatSessionRoster(
        limit: Int,
        archived: Bool = false,
        allowCachedFallback: Bool = true) async throws -> ChatSessionRosterSnapshot
    {
        let sourceGatewayID = self.chatTranscriptCacheGatewayID
        let sourceAgentID = self.chatDeliveryAgentId
        guard self.isLocalChatFixtureEnabled || self.isOperatorGatewayConnected else {
            guard allowCachedFallback else { throw URLError(.notConnectedToInternet) }
            return await ChatSessionRosterSnapshot(
                sessions: archived ? [] : self.loadCachedChatSessions(
                    gatewayID: sourceGatewayID,
                    agentID: sourceAgentID),
                isCached: true,
                isComplete: false)
        }

        do {
            let snapshot: ChatSessionRosterSnapshot
            if self.isLocalChatFixtureEnabled {
                let response = try await self.makeChatTransport().listSessions(limit: limit, archived: archived)
                snapshot = ChatSessionRosterSnapshot(
                    sessions: response.sessions,
                    isCached: false,
                    totalCount: response.totalCount,
                    isComplete: response.hasMore != true)
            } else {
                guard let sourceGatewayID,
                      let route = await self.operatorSession.currentRoute(ifGatewayID: sourceGatewayID)
                else { throw URLError(.notConnectedToInternet) }

                // Every page belongs to one physical authenticated Gateway route;
                // reconnects and gateway switches must never splice two rosters.
                snapshot = try await ChatSessionRosterSnapshot.collect { offset in
                    try await self.loadChatSessionRosterPage(
                        route: route, agentID: sourceAgentID, limit: limit, offset: offset, archived: archived)
                }
                guard GatewayStableIdentifier.matches(self.chatTranscriptCacheGatewayID, sourceGatewayID),
                      self.chatDeliveryAgentId == sourceAgentID
                else {
                    throw CancellationError()
                }
            }

            // An interrupted page must not replace a more complete offline roster.
            if !archived, snapshot.isComplete {
                await self.storeCachedChatSessions(
                    snapshot.sessions,
                    gatewayID: sourceGatewayID,
                    agentID: sourceAgentID)
                if let sourceGatewayID,
                   !GatewayStableIdentifier.matches(self.chatTranscriptCacheGatewayID, sourceGatewayID) ||
                   self.chatDeliveryAgentId != sourceAgentID
                {
                    throw CancellationError()
                }
            }
            return snapshot
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            guard allowCachedFallback, !archived else { throw error }
            let cached = await self.loadCachedChatSessions(
                gatewayID: sourceGatewayID,
                agentID: sourceAgentID)
            guard !cached.isEmpty else { throw error }
            return ChatSessionRosterSnapshot(sessions: cached, isCached: true, isComplete: false)
        }
    }
}

@MainActor
@Observable
final class RootSidebarModel {
    static let sessionLimit = 200

    @ObservationIgnored lazy var familyExpansion = SidebarFamilyExpansion()

    private(set) var sessions: [OpenClawChatSessionEntry] = [] {
        didSet {
            self.resolvedSessionKeys = [:]
            self.cachedSessionsByKey = nil
            self.updateSnoozeWakeDeadline()
            // The share sheet offers this roster's conversations; the app coalesces the writes.
            self.shareDestinationsOwner?.scheduleShareDestinationsPublish(self.sessions)
        }
    }

    /// Chats that exist only in the send queue, plus delivered ones the roster has not listed yet.
    private(set) var pendingChats: [OpenClawChatPendingChat] = []

    var listedSessions: [OpenClawChatSessionEntry] {
        guard !self.pendingChats.isEmpty else { return self.sessions }
        let listed = self.sessionsByKey
        let titles = Dictionary(self.pendingChats.map { ($0.session.key, $0.session.derivedTitle) }) { first, _ in
            first
        }
        return self.pendingChats.map(\.session).filter { listed[$0.key] == nil } + self.sessions.map { row in
            guard let title = titles[row.key], Self.isUntitled(row) else { return row }
            var titled = row
            titled.label = title
            return titled
        }
    }

    private static func isUntitled(_ session: OpenClawChatSessionEntry) -> Bool {
        SessionPresentation.title(session, includesRoutingFallback: false) == nil
    }

    @ObservationIgnored private var pendingChatsGatewayID: String?
    @ObservationIgnored private var pendingChatsAgentID: String?

    func observePendingChats(appModel: NodeAppModel) async {
        let gatewayID = appModel.chatTranscriptCacheGatewayID
        if gatewayID != self.pendingChatsGatewayID {
            self.pendingChatsGatewayID = gatewayID
            self.pendingChats = []
        }
        guard let agentID = appModel.chatDeliveryAgentId,
              let store = await appModel.prepareChatOfflineStore(), !Task.isCancelled else { return }
        let changes = store.changes()
        let queued = await store.pendingChats(agentID: agentID)
        guard !Task.isCancelled else { return }
        self.updatePendingChats(queued, keepsDelivered: agentID == self.pendingChatsAgentID)
        self.pendingChatsAgentID = agentID
        for await change in changes {
            let queued = await store.pendingChats(agentID: agentID)
            guard !Task.isCancelled else { return }
            if case let .canceled(_, id) = change { self.pendingChats.removeAll { $0.commandID == id } }
            self.updatePendingChats(queued, keepsDelivered: true)
        }
    }

    private func updatePendingChats(_ queued: [OpenClawChatPendingChat], keepsDelivered: Bool) {
        let keys = Set(queued.map(\.session.key))
        let delivered = !keepsDelivered ? [] : self.pendingChats.filter {
            !keys.contains($0.session.key) && self.sessionsByKey[$0.session.key].map(Self.isUntitled) ?? true
        }
        let next = queued + delivered
        if next != self.pendingChats { self.pendingChats = next }
    }

    /// The app model that publishes this roster to the share sheet.
    @ObservationIgnored private weak var shareDestinationsOwner: NodeAppModel?

    @ObservationIgnored private var cachedSessionsByKey: [String: OpenClawChatSessionEntry]?

    var sessionsByKey: [String: OpenClawChatSessionEntry] {
        let rows = self.sessions
        if let cachedSessionsByKey { return cachedSessionsByKey }
        let byKey = Dictionary(rows.lazy.map { ($0.key, $0) }, uniquingKeysWith: { first, _ in first })
        self.cachedSessionsByKey = byKey
        return byKey
    }

    func recentSearchSessions(keys: [String]) -> [OpenClawChatSessionEntry] {
        guard !keys.isEmpty else { return [] }
        let rows = self.sessions
        if let cachedSessionsByKey { return keys.compactMap { cachedSessionsByKey[$0] } }
        var missing = Set(keys)
        var found: [String: OpenClawChatSessionEntry] = [:]
        for row in rows where missing.remove(row.key) != nil {
            found[row.key] = row
            if missing.isEmpty { break }
        }
        return keys.compactMap { found[$0] }
    }

    /// The drawer asks for the selected and main keys once per row, and each answer scans the roster.
    @ObservationIgnored private var resolvedSessionKeys: [[String?]: String] = [:]
    /// Last seen run state of hidden subagent sessions, so only their start and stop reload the roster.
    @ObservationIgnored private var hiddenRunActivity: [String: Bool] = [:]

    func resolvedSessionKey(
        current: String,
        mainSessionKey: String,
        activeAgentID: String?,
        sessionRoutingContract: String?) -> String
    {
        let sessions = self.sessions
        let inputs = [current, mainSessionKey, activeAgentID, sessionRoutingContract]
        if let key = self.resolvedSessionKeys[inputs] { return key }
        let key = ChatSessionSidebarModel.selectedSessionKey(
            sessions: sessions,
            currentSessionKey: current,
            mainSessionKey: mainSessionKey,
            activeAgentID: activeAgentID,
            sessionRoutingContract: sessionRoutingContract)
        // A disconnected roster can stay unchanged across many session switches.
        if self.resolvedSessionKeys.count >= 32 { self.resolvedSessionKeys.removeAll(keepingCapacity: true) }
        self.resolvedSessionKeys[inputs] = key
        return key
    }

    private(set) var now: Date = .now
    private(set) var cronJobsRevision: UInt64 = 0
    private(set) var cronJobs: [CronJob] = [] {
        didSet { self.cronJobsRevision &+= 1 }
    }

    private(set) var isRefreshing = false
    private(set) var sessionErrorText: String?
    private(set) var isSessionRosterComplete = false
    @ObservationIgnored var recentChatTask: Task<Void, Never>?
    @ObservationIgnored var unsupportedRecentChatRoute: GatewayNodeSessionRoute?
    private(set) var recentChatRefresh = 0
    private var loadedDrawerRosterAuthority: UInt64?
    private var cachedDrawerAttempt: (identity: String, authority: UInt64)?
    private var loadedDrawerPinsAuthority: UInt64?
    private var liveDrawerOwner: IOSSidebarOwner?
    private var confirmedRosterAuthority: UInt64?
    private(set) var recentCredentialBinding: String?
    private var refreshIndicatorOwner: IOSSidebarOwner?

    private var rosterGeneration = 0
    private var sessionObserverVisibility = false
    private var sessionObserverSync: Task<Void, Never>?
    @ObservationIgnored private var snoozeWakeUpdatesActive = false
    @ObservationIgnored private var snoozeWakeTask: Task<Void, Never>?
    @ObservationIgnored private var scheduledSnoozeWake: Date?

    @ObservationIgnored private let sessionRefreshCoordinator = OpenClawChatSessionRefreshCoordinator()
    private var sessionChangesDuringLoad: [String: OpenClawChatSessionsChangedEvent] = [:]
    @ObservationIgnored var sessionRefreshSleep: @MainActor (Duration) async throws -> Void = { delay in
        try await Task.sleep(for: delay)
    }

    #if DEBUG
    @ObservationIgnored var testRosterLoad: (@MainActor () async throws -> ChatSessionRosterSnapshot)?
    @ObservationIgnored private(set) var sectionBuildCount = 0
    #endif

    isolated deinit { self.sessionRefreshCoordinator.cancel() }

    var failedCronJobCount: Int {
        self.cronJobs.count { Self.isFailedCronJob($0) }
    }

    var overdueCronJobCount: Int {
        let threshold = Int(Date().timeIntervalSince1970 * 1000) - 300_000
        return self.cronJobs.count { job in
            job.enabled && (job.nextrunatms.map { $0 < threshold } ?? false)
        }
    }

    struct SectionInputs: Equatable {
        var sessions: [OpenClawChatSessionEntry]
        var query: String
        var currentSessionKey: String
        var mainSessionKey: String
        var activeAgentID: String?
        var groups: [OpenClawChatSessionGroup]
        var rosterIsComplete: Bool
        var sessionRoutingContract: String?
        var now: Date
        var personalPins: IOSSidebarPins?
    }

    @ObservationIgnored private var sectionProjection: (
        inputs: SectionInputs,
        sections: [ChatSessionSidebarModel.Section])?

    func sections(_ inputs: SectionInputs) -> [ChatSessionSidebarModel.Section] {
        var projectionInputs = inputs
        let current = inputs.currentSessionKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if inputs.query.isEmpty, current != "main", current != "global",
           let selected = inputs.sessions.first(where: { $0.key == inputs.currentSessionKey }),
           ChatSessionSidebarModel.isSessionInActiveAgentScope(
               key: selected.key, agentID: selected.agentId, activeAgentID: inputs.activeAgentID),
           !selected.isArchived, !selected.isSnoozed(at: inputs.now),
           !ChatSessionSidebarModel.isHiddenInternalSession(selected.key),
           !OpenClawChatSessionListVisibility.isAutomationSession(selected)
        {
            projectionInputs.currentSessionKey = ""
        }
        if let projection = self.sectionProjection, projection.inputs == projectionInputs {
            return projection.sections
        }
        #if DEBUG
        self.sectionBuildCount += 1
        #endif
        let sections = Self.sections(
            sessions: inputs.sessions,
            query: inputs.query,
            currentSessionKey: inputs.currentSessionKey,
            mainSessionKey: inputs.mainSessionKey,
            activeAgentID: inputs.activeAgentID,
            groups: inputs.groups,
            rosterIsComplete: inputs.rosterIsComplete,
            sessionRoutingContract: inputs.sessionRoutingContract,
            now: inputs.now,
            personalPins: inputs.personalPins)
        self.sectionProjection = (projectionInputs, sections)
        return sections
    }

    static func sections(
        sessions: [OpenClawChatSessionEntry],
        query: String,
        currentSessionKey: String,
        mainSessionKey: String,
        activeAgentID: String?,
        groups: [OpenClawChatSessionGroup],
        rosterIsComplete: Bool = false,
        sessionRoutingContract: String? = nil,
        now: Date = .now,
        personalPins: IOSSidebarPins? = nil) -> [ChatSessionSidebarModel.Section]
    {
        let selectedSessionKey = ChatSessionSidebarModel.selectedSessionKey(
            sessions: sessions,
            currentSessionKey: currentSessionKey,
            mainSessionKey: mainSessionKey,
            activeAgentID: activeAgentID,
            sessionRoutingContract: sessionRoutingContract)
        let selectedIsHidden = sessions.first { $0.key == selectedSessionKey }
            .map { $0.isArchived || $0.isSnoozed(at: now) } ?? rosterIsComplete
        // Resolve aliases before keeping the selected automation reachable.
        let isSearching = !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let projected = personalPins.map { sessions.map($0.project) } ?? sessions
        let browsingSessions = projected.filter {
            !$0.isArchived && !$0.isSnoozed(at: now) && (isSearching || $0.isPinned || $0.key == selectedSessionKey ||
                !OpenClawChatSessionListVisibility.isAutomationSession($0))
        }
        return ChatSessionSidebarModel.sections(
            sessions: browsingSessions,
            // Keep missing-selection placeholders only until the active roster is complete.
            currentSessionKey: selectedIsHidden ? "" : currentSessionKey,
            mainSessionKey: mainSessionKey,
            activeAgentID: activeAgentID,
            groups: groups,
            pinnedOrder: personalPins?.positions,
            excludesMainSession: true,
            // Empty headers are move targets while browsing, not search results.
            includeEmptyGroups: !isSearching,
            query: query,
            sessionRoutingContract: sessionRoutingContract,
            placesFamilies: true)
    }

    func setSnoozeWakeUpdatesActive(_ active: Bool) {
        self.snoozeWakeUpdatesActive = active
        self.updateSnoozeWakeDeadline()
    }

    private func updateSnoozeWakeDeadline() {
        // The visible clock only changes when a row crosses from snoozed to visible.
        let current = Date.now
        var next = OpenClawChatSessionSnooze.nextWake(in: self.sessions, now: self.now)
        if let date = next, date <= current {
            self.now = current
            next = OpenClawChatSessionSnooze.nextWake(in: self.sessions, now: current)
        }
        let target = self.snoozeWakeUpdatesActive ? next : nil
        guard target != self.scheduledSnoozeWake else { return }
        self.scheduledSnoozeWake = target
        self.snoozeWakeTask?.cancel()
        self.snoozeWakeTask = nil
        guard let wakeAt = target else { return }

        self.snoozeWakeTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(for: .seconds(max(0, wakeAt.timeIntervalSinceNow) + 0.001))
            } catch {
                return
            }
            guard !Task.isCancelled else { return }
            self?.updateSnoozeWakeDeadline()
        }
    }

    func pendingRosterOwner(appModel: NodeAppModel) -> IOSSidebarOwner? {
        guard !self.sessions.isEmpty, let owner = self.liveDrawerOwner, owner == appModel.sidebarOwner else {
            return nil
        }
        switch appModel.connection.operator {
        case .connecting(reconnect: true): return owner
        case .connecting(reconnect: false): return appModel.cachedSidebarOwner == owner ? owner : nil
        case .connected:
            let awaitingRoster = self.loadedDrawerRosterAuthority != appModel.operatorAuthorityGeneration
            return self.isRefreshing || awaitingRoster ? owner : nil
        default: return nil
        }
    }

    func showsRefreshIndicator(for pendingOwner: IOSSidebarOwner?) -> Bool {
        pendingOwner != nil && pendingOwner == self.refreshIndicatorOwner
    }

    func delayRefreshIndicator(for owner: IOSSidebarOwner?) async {
        self.refreshIndicatorOwner = nil
        guard let owner else { return }
        do {
            try await self.sessionRefreshSleep(.milliseconds(500))
        } catch { return }
        if !Task.isCancelled { self.refreshIndicatorOwner = owner }
    }

    /// Never show the network skeleton while the saved drawer is still being read.
    func isPreparingDrawerSessions(appModel: NodeAppModel) -> Bool {
        guard !appModel.isLocalChatFixtureEnabled else { return false }
        if let owner = self.liveDrawerOwner { return owner != appModel.sidebarOwner }
        if appModel.chatTranscriptCacheGatewayID != nil,
           self.cachedDrawerAttempt?.identity != appModel.chatViewModelIdentityID
        { return false }
        switch appModel.connection.operator {
        case .connecting(reconnect: false): return true
        case .connected:
            let authority = appModel.operatorAuthorityGeneration
            return self.loadedDrawerRosterAuthority != authority || self.loadedDrawerPinsAuthority != authority
        case .idle, .paused, .connecting(reconnect: true): return false // Keep cached sessions usable offline.
        }
    }

    func restoreConfirmedSidebar(_ cached: IOSConfirmedSidebar?, appModel: NodeAppModel) {
        guard let cached, !cached.snapshot.sessions.isEmpty, cached.owner.gatewayOwner == appModel.chatViewModelOwnerID,
              cached.binding == appModel.sidebarCredentialBinding,
              appModel.chatDeliveryAgentId == nil || cached.owner.agentID == appModel.chatDeliveryAgentId,
              !appModel.isOperatorGatewayConnected || cached.owner.profileID == appModel.sidebarProfileID
        else { return }
        self.sessionChangesDuringLoad = [:]
        appModel.cachedSidebarOwner = cached.owner
        appModel.cachedSidebarCredentialBinding = cached.binding
        appModel.personalSidebarPins = cached.pins
        self.liveDrawerOwner = cached.owner
        self.confirmedRosterAuthority = nil
        self.recentCredentialBinding = cached.binding
        appModel.confirmedSidebarDrawer = self
        self.applyRoster(cached.snapshot, activeAgentID: cached.owner.agentID)
    }

    func refresh(
        appModel: NodeAppModel,
        readPins: @MainActor @Sendable (NodeAppModel) async
            -> IOSSidebarPins? = { await $0.readPersonalSidebarPins() }) async
    {
        let authority = appModel.operatorAuthorityGeneration
        let sessionIdentity = appModel.chatViewModelIdentityID
        var shouldRestoreCachedDrawer = self.liveDrawerOwner == nil
        if let previous = self.liveDrawerOwner, previous != appModel.sidebarOwner {
            self.sessionChangesDuringLoad = [:]
            self.applyRoster(.init(sessions: [], isCached: false, isComplete: false))
            self.liveDrawerOwner = nil
            self.loadedDrawerRosterAuthority = nil
            self.loadedDrawerPinsAuthority = nil
            shouldRestoreCachedDrawer = !appModel.isOperatorGatewayConnected ||
                previous.gatewayOwner != appModel.chatViewModelOwnerID
        }
        if shouldRestoreCachedDrawer,
           self.cachedDrawerAttempt?.identity != sessionIdentity || self.cachedDrawerAttempt?.authority != authority
        {
            let cached = await appModel.loadConfirmedSidebar()
            guard !Task.isCancelled, authority == appModel.operatorAuthorityGeneration,
                  sessionIdentity == appModel.chatViewModelIdentityID else { return }
            self.cachedDrawerAttempt = (sessionIdentity, authority)
            self.restoreConfirmedSidebar(cached, appModel: appModel)
        }
        let owner = appModel.sidebarOwner
        if !appModel.isOperatorGatewayConnected, let owner, self.liveDrawerOwner == owner {
            return // The offline cache is only a recent subset of the rows already on screen.
        }
        self.rosterGeneration &+= 1
        self.sessionChangesDuringLoad = [:]
        let rosterGeneration = self.rosterGeneration
        self.isRefreshing = true
        defer {
            if rosterGeneration == self.rosterGeneration {
                self.isRefreshing = false
                self.sessionRefreshCoordinator.finishLoad()
            }
        }

        func isCurrentDrawer() -> Bool {
            !Task.isCancelled && appModel.operatorAuthorityGeneration == authority &&
                appModel.chatViewModelIdentityID == sessionIdentity && appModel.sidebarOwner == owner
        }
        let retainingRows = self.liveDrawerOwner != nil && self.liveDrawerOwner == owner
        let previousPins = appModel.personalSidebarPins
        async let pins = readPins(appModel)
        async let cronJobs = self.loadCronJobs(appModel: appModel)
        let loadedRoster = await self.loadRoster(appModel: appModel)
        // First display needs the pin order; a retained drawer can settle as soon as the roster answers.
        let startupPins = retainingRows ? nil : await pins
        guard isCurrentDrawer() else { return }
        if rosterGeneration == self.rosterGeneration {
            switch loadedRoster {
            case let .success(loadedRoster):
                _ = self.applyLoadedRoster(loadedRoster, appModel: appModel, pinsPrepared: true)
            case let .failure(message):
                self.sessionErrorText = self.pendingRosterOwner(appModel: appModel) == nil ? message : nil
            case .cancelled:
                return
            }
            self.loadedDrawerRosterAuthority = authority
            self.isRefreshing = false
            self.sessionRefreshCoordinator.finishLoad()
        }

        let loadedPins = retainingRows ? await pins : startupPins
        guard isCurrentDrawer() else { return }
        self.loadedDrawerPinsAuthority = authority
        if let loadedPins {
            // A pin change made while the roster was loading takes precedence over the earlier read.
            let pins = appModel.personalSidebarPins == previousPins ? loadedPins : appModel.personalSidebarPins
            appModel.personalSidebarPins = pins
            if let owner {
                var replacement: [OpenClawChatSessionEntry]?
                if rosterGeneration == self.rosterGeneration,
                   case let .success(roster) = loadedRoster, !roster.isCached
                {
                    if roster.isComplete {
                        replacement = roster.sessions
                    } else {
                        self.appendMissingPinnedRows(from: roster, pins: pins, owner: owner)
                    }
                }
                await appModel.storeConfirmedSidebar(replacement, pins: pins, owner: owner)
            }
        }

        let loadedCronJobs = await cronJobs
        guard !Task.isCancelled else { return }
        if let loadedCronJobs {
            self.cronJobs = loadedCronJobs
        }
    }

    func refreshSessions(appModel: NodeAppModel) async {
        self.shareDestinationsOwner = appModel
        await appModel.sessionGroups.refresh(appModel: appModel)
        let authority = appModel.operatorAuthorityGeneration
        let owner = appModel.sidebarOwner
        self.rosterGeneration &+= 1
        self.sessionChangesDuringLoad = [:]
        let rosterGeneration = self.rosterGeneration
        self.isRefreshing = true
        defer {
            if rosterGeneration == self.rosterGeneration {
                self.isRefreshing = false
                self.sessionRefreshCoordinator.finishLoad()
            }
        }

        let loadedRoster = await self.loadRoster(appModel: appModel, allowCachedFallback: false)
        guard !Task.isCancelled, rosterGeneration == self.rosterGeneration,
              authority == appModel.operatorAuthorityGeneration, owner == appModel.sidebarOwner else { return }
        switch loadedRoster {
        case let .success(roster):
            if self.applyLoadedRoster(
                roster,
                appModel: appModel,
                pinsPrepared: self.loadedDrawerPinsAuthority == authority)
            {
                appModel.sessionGroups.pruneCollapsed(for: self.sessions)
                if let owner, appModel.personalPinsOwner == owner, self.loadedDrawerPinsAuthority == authority,
                   !roster.isCached, roster.isComplete
                {
                    await appModel.storeConfirmedSidebar(
                        roster.sessions,
                        pins: appModel.personalSidebarPins,
                        owner: owner)
                }
            } else if let owner, appModel.personalPinsOwner == owner, !roster.isCached,
                      self.appendMissingPinnedRows(from: roster, pins: appModel.personalSidebarPins, owner: owner)
            {
                await appModel.storeConfirmedSidebar(pins: appModel.personalSidebarPins, owner: owner)
            }
            guard authority == appModel.operatorAuthorityGeneration,
                  rosterGeneration == self.rosterGeneration else { return }
        case let .failure(message):
            self.sessionErrorText = self.pendingRosterOwner(appModel: appModel) == nil ? message : nil
        case .cancelled:
            return
        }
        self.loadedDrawerRosterAuthority = authority
    }

    private func applyLoadedRoster(
        _ roster: ChatSessionRosterSnapshot, appModel: NodeAppModel, pinsPrepared: Bool) -> Bool
    {
        if let owner = self.liveDrawerOwner, owner == appModel.sidebarOwner, roster.isCached || !roster.isComplete {
            self.sessionErrorText = self.sessions.isEmpty ? roster.incompleteLoadMessage : nil
            return false
        }
        self.applyRoster(roster, activeAgentID: appModel.chatDeliveryAgentId)
        if pinsPrepared, !roster.isCached, roster.isComplete, appModel.isOperatorGatewayConnected {
            self.liveDrawerOwner = appModel.sidebarOwner
            self.confirmedRosterAuthority = appModel.operatorAuthorityGeneration
            self.recentCredentialBinding = appModel.sidebarCredentialBinding
            appModel.confirmedSidebarDrawer = self
            self.recentChatRefresh &+= 1
        }
        return true
    }

    @discardableResult
    private func appendMissingPinnedRows(
        from roster: ChatSessionRosterSnapshot, pins: IOSSidebarPins, owner: IOSSidebarOwner) -> Bool
    {
        guard self.liveDrawerOwner == owner else { return false }
        let missing = Set(pins.positions.keys).subtracting(self.sessions.map(\.key))
        guard !missing.isEmpty else { return false }
        // A partial list can supply a missing pin, but cannot replace or reorder retained rows.
        let added = CommandCenterTab.listedSessions(roster.sessions).filter { missing.contains($0.key) }
        guard !added.isEmpty else { return false }
        self.sessions.append(contentsOf: added)
        return true
    }

    func hasDrawer(for owner: IOSSidebarOwner) -> Bool {
        self.liveDrawerOwner == owner
    }

    func hasLiveRoster(for owner: IOSSidebarOwner, authority: UInt64) -> Bool {
        self.hasDrawer(for: owner) && self.isSessionRosterComplete &&
            self.confirmedRosterAuthority == authority && self.loadedDrawerPinsAuthority == authority
    }

    func pinnedRows(for owner: IOSSidebarOwner, matching keys: Set<String>) -> [OpenClawChatSessionEntry] {
        guard self.liveDrawerOwner == owner, !keys.isEmpty else { return [] }
        return self.sessions.filter { keys.contains($0.key) }
    }

    func setSessionObserverVisibility(appModel: NodeAppModel, visible: Bool) async {
        let opening = visible && !self.sessionObserverVisibility
        self.sessionObserverVisibility = visible
        let previous = self.sessionObserverSync
        let task = Task { @MainActor [weak self, weak appModel] in
            await previous?.value
            guard let self,
                  let appModel,
                  self.sessionObserverVisibility == visible,
                  let route = await appModel.operatorSession.currentRoute()
            else { return }

            // Visibility is best effort: serialize sends and replay on every subscription,
            // rather than caching ACKs that need their own reconnect lifecycle.
            let request = OpenClawChatGatewayRequests.setSessionObserverVisibility(
                visible,
                timeoutMs: 12000)
            _ = try? await appModel.operatorSession.request(request, ifCurrentRoute: route)
        }
        self.sessionObserverSync = task
        if opening {
            await Task { @MainActor in await appModel.refreshSidebarAgentRoster() }.value
        }
        await task.value
    }

    func observeSessionEvents(appModel: NodeAppModel) async {
        self.shareDestinationsOwner = appModel
        var subscription: GatewayServerEventSubscription?
        defer {
            subscription?.cancel()
            self.sessionRefreshCoordinator.cancel()
        }
        await Self.consumeSubscribedSessionEvents(
            makeStream: {
                subscription?.cancel()
                let current = await Self.makeSessionEventSubscription(gateway: appModel.operatorSession)
                subscription = current
                return current.events
            },
            subscribe: {
                let request = OpenClawChatGatewayRequests.subscribeSessions(timeoutMs: 12000)
                _ = try await appModel.operatorSession.request(request)
            },
            onEvent: { [weak self] frame in
                await self?.handleSessionEvent(frame, appModel: appModel) ?? false
            },
            observerVisibility: { [weak self] in
                self?.sessionObserverVisibility ?? false
            },
            declareObserverVisibility: { [weak self] visible in
                await self?.setSessionObserverVisibility(appModel: appModel, visible: visible)
            })
    }

    static func makeSessionEventSubscription(gateway: GatewayNodeSession) async -> GatewayServerEventSubscription {
        // Filter on the Gateway actor, before unrelated chat payloads enter this
        // MainActor consumer or displace a roster update in its bounded buffer.
        await gateway.makeServerEventSubscription(bufferingNewest: 200, matching: { frame in
            switch frame.event {
            case "sessions.changed", "session.observer", "seqGap": true
            default: false
            }
        })
    }

    static func consumeSubscribedSessionEvents(
        makeStream: @MainActor () async -> AsyncStream<EventFrame>,
        subscribe: @MainActor () async throws -> Void,
        onEvent: @MainActor (EventFrame) async -> Bool,
        observerVisibility: @MainActor () -> Bool = { false },
        declareObserverVisibility: @MainActor (Bool) async -> Void = { _ in },
        retryDelays: [Duration] = [
            .seconds(1),
            .seconds(2),
            .seconds(4),
            .seconds(8),
            .seconds(16),
            .seconds(30),
        ],
        sleep: @MainActor (Duration) async throws -> Void = { delay in
            try await Task.sleep(for: delay)
        }) async
    {
        var failureCount = 0
        while !Task.isCancelled {
            // Register the local continuation before the RPC. The gateway may
            // synchronously emit a one-off final digest while handling subscribe.
            let stream = await makeStream()
            do {
                try await subscribe()
                await declareObserverVisibility(observerVisibility())
                failureCount = 0

                for await frame in stream {
                    guard !Task.isCancelled else { return }
                    if await onEvent(frame) {
                        break
                    }
                }
                guard !Task.isCancelled else { return }
            } catch is CancellationError {
                return
            } catch {
                // Failed subscriptions and ended streams use the same retry budget.
            }
            failureCount += 1
            guard await self.waitForSessionEventRetry(
                failureCount: failureCount,
                retryDelays: retryDelays,
                sleep: sleep)
            else { return }
        }
    }

    private static func waitForSessionEventRetry(
        failureCount: Int,
        retryDelays: [Duration],
        sleep: @MainActor (Duration) async throws -> Void) async -> Bool
    {
        let delay = retryDelays.isEmpty
            ? .zero
            : retryDelays[min(max(0, failureCount - 1), retryDelays.count - 1)]
        do {
            try await sleep(delay)
            return !Task.isCancelled
        } catch {
            return false
        }
    }

    func handleSessionEvent(_ frame: EventFrame, appModel: NodeAppModel) async -> Bool {
        guard let event = OpenClawChatGatewayPayloadCodec.event(from: frame) else {
            if frame.event == "sessions.changed" {
                self.scheduleSessionRefresh(appModel: appModel)
            }
            return false
        }
        switch event {
        case let .sessionsChanged(change):
            if let key = change.sessionKey, key == "global",
               !ChatSessionSidebarModel.isSessionInActiveAgentScope(
                   key: key, agentID: change.agentId, activeAgentID: appModel.chatDeliveryAgentId)
            {
                return false
            }
            if let key = change.session?.key ?? change.sessionKey, CommandCenterTab.isSubagentSessionKey(key) {
                // A hidden run never becomes a row. When it starts or stops, reload so the parent's working
                // state follows it; streaming updates in between change nothing on screen.
                let running = change.session.map { $0.hasActiveRun == true || $0.hasActiveSubagentRun == true } ?? false
                if change.reason == "delete" || running != (self.hiddenRunActivity[key] ?? false) {
                    self.hiddenRunActivity[key] = running
                    self.scheduleSessionRefresh(appModel: appModel)
                }
            } else if let row = Self.completeRow(in: change, activeAgentID: appModel.chatDeliveryAgentId),
                      let updated = ChatSessionSidebarModel.applying(
                          sessionChange: change, to: self.sessions, activeAgentId: appModel.chatDeliveryAgentId)
            {
                if self.applyEventRows(updated), row.key != appModel.chatSessionKey, row.hasActiveRun != true {
                    self.recentChatRefresh &+= 1
                }
                // Replay rows received after an in-flight roster took its snapshot.
                if self.isRefreshing, let projected = updated.first(where: { $0.key == row.key }) {
                    // Retain the cumulative projection, not just the latest partial event.
                    self.sessionChangesDuringLoad[row.key] = .init(
                        sessionKey: projected.key, agentId: projected.agentId, session: projected)
                }
                // Child lifecycle rows cannot clear omitted activity flags on ancestors.
                if change.reason == "lifecycle" || change.reason == "subagent-status",
                   (change.parentSessionKey ?? row.parentSessionKey) != nil
                {
                    self.scheduleSessionRefresh(appModel: appModel)
                }
            } else if !self.holdsNewerRow(than: change, activeAgentID: appModel.chatDeliveryAgentId) {
                if let key = change.sessionKey {
                    self.sessionChangesDuringLoad[key] = nil
                    if change.reason == "delete" { self.pendingChats.removeAll { $0.session.key == key } }
                }
                if await !self.reconcileMissingRow(change, appModel: appModel) {
                    self.scheduleSessionRefresh(appModel: appModel)
                }
            }
        case let .sessionObserver(digest):
            self.applyEventRows(ChatSessionSidebarModel.applying(
                observerDigest: digest,
                to: self.sessions,
                activeAgentId: appModel.chatDeliveryAgentId))
        case .seqGap:
            await self.refreshSessions(appModel: appModel)
            return true
        default:
            return false
        }
        return false
    }

    /// A readable event (or sessions.describe result) is not proof of membership in sessions.list.
    /// Ask the same roster for one match; only accept the exact key, never a partial event or a fuzzy hit.
    private func reconcileMissingRow(_ change: OpenClawChatSessionsChangedEvent, appModel: NodeAppModel) async -> Bool {
        switch change.reason {
        case "create", "new", "message", "send", "patch", "chat.title", "lifecycle", "subagent-status": break
        default: return false
        }
        let authority = appModel.operatorAuthorityGeneration
        let generation = self.rosterGeneration
        guard !self.isRefreshing, self.isSessionRosterComplete, self.loadedDrawerRosterAuthority == authority,
              let owner = self.liveDrawerOwner, owner == appModel.sidebarOwner, appModel.isOperatorGatewayConnected,
              let row = change.session, row.key == change.sessionKey, row.sessionId != nil, row.kind != nil,
              !row.isArchived, change.parentSessionKey == nil, change.spawnedBy == nil,
              OpenClawChatSessionKey.agentID(from: row.key) == owner.agentID,
              change.agentId == nil || change.agentId == owner.agentID,
              !self.sessions.contains(where: { $0.key == row.key }),
              self.sessions.count + self.hiddenRunActivity.count < ChatSessionRosterSnapshot.maximumSessionCount,
              let gatewayID = appModel.chatTranscriptCacheGatewayID,
              let route = await appModel.operatorSession.currentRoute(ifGatewayID: gatewayID) else { return false }
        let page: OpenClawChatSessionsListResponse
        do {
            page = try await appModel.loadChatSessionRosterPage(
                route: route, agentID: owner.agentID, limit: 1, search: row.key)
        } catch is CancellationError {
            return true
        } catch {
            return false
        }
        // A newer full load or connection owns reconciliation now. Do not publish or queue work for the old one.
        guard !Task.isCancelled, generation == self.rosterGeneration, authority == appModel.operatorAuthorityGeneration,
              owner == appModel.sidebarOwner else { return true }
        if page.sessions.isEmpty, page.totalCount == 0, page.hasMore == false { return true }
        guard let member = page.sessions.first, member.key == row.key, member.sessionId == row.sessionId,
              member.kind != nil,
              !member.isArchived, member.agentId == nil || member.agentId == owner.agentID,
              member.parentSessionKey == nil, member.spawnedBy == nil, member.childSessions?.isEmpty != false,
              member.category == nil else { return false } // Families and groups can change other rows or headers.
        guard !self.sessions.contains(where: { $0.key == member.key }) else { return true }
        self.sessions.append(member)
        self.recentChatRefresh &+= 1
        if appModel.personalPinsOwner == owner, self.loadedDrawerPinsAuthority == authority {
            await appModel.storeConfirmedSidebar(self.sessions, pins: appModel.personalSidebarPins, owner: owner)
        } else {
            await appModel.storeCachedChatSessions(self.sessions, gatewayID: gatewayID, agentID: owner.agentID)
        }
        return true
    }

    private static func completeRow(
        in change: OpenClawChatSessionsChangedEvent,
        activeAgentID: String?) -> OpenClawChatSessionEntry?
    {
        guard change.reason != "delete", let row = change.session,
              row.key == change.sessionKey, row.sessionId != nil, row.kind != nil, !row.isArchived,
              ChatSessionSidebarModel.isSessionInActiveAgentScope(
                  key: row.key, agentID: row.agentId, activeAgentID: activeAgentID)
        else { return nil }
        return row
    }

    private func holdsNewerRow(than change: OpenClawChatSessionsChangedEvent, activeAgentID: String?) -> Bool {
        guard let row = Self.completeRow(in: change, activeAgentID: activeAgentID),
              (change.parentSessionKey ?? row.parentSessionKey) == nil
        else { return false }
        return self.sessionsByKey[row.key] != nil
    }

    @discardableResult
    private func applyEventRows(_ rows: [OpenClawChatSessionEntry]) -> Bool {
        // A rejected digest or unchanged patch returns the same roster. Keep its snooze timer and selection.
        guard !rows.isTriviallyIdentical(to: self.sessions) else { return false }
        self.sessions = rows
        return true
    }

    private func scheduleSessionRefresh(appModel: NodeAppModel) {
        self.sessionRefreshCoordinator.scheduleLoad(
            isLoading: self.isRefreshing,
            coalescing: true,
            debounce: .milliseconds(200),
            sleep: self.sessionRefreshSleep)
        { [weak self, weak appModel] in
            guard let self, let appModel else { return }
            if self.isRefreshing {
                self.scheduleSessionRefresh(appModel: appModel)
                return
            }
            await self.refreshSessions(appModel: appModel)
        }
    }

    func applyRoster(_ roster: ChatSessionRosterSnapshot, activeAgentID: String? = nil) {
        var sessions = roster.sessions
        for change in self.sessionChangesDuringLoad.values {
            if let row = change.session, !sessions.contains(where: { $0.key == row.key }) {
                sessions.append(row)
            }
            sessions = ChatSessionSidebarModel.applying(
                sessionChange: change, to: sessions, activeAgentId: activeAgentID) ?? sessions
        }
        self.sessionChangesDuringLoad = [:]
        // The one roster owner for the sidebar, the Sessions list and search: hidden runs never list.
        // Their run state seeds the baseline that decides when a later event needs a reload.
        var hiddenActivity: [String: Bool] = [:]
        sessions = CommandCenterTab.listedSessions(sessions) { key, active in
            if hiddenActivity[key] == nil { hiddenActivity[key] = active }
        }
        self.hiddenRunActivity = hiddenActivity
        let heldRows = Dictionary(self.sessions.map { ($0.key, $0) }, uniquingKeysWith: { _, latest in latest })
        self.sessions = sessions.map { row in
            guard row.sessionId != nil, row.kind != nil, let held = heldRows[row.key] else { return row }
            return ChatSessionSidebarModel.applying(
                sessionChange: .init(sessionKey: row.key, agentId: row.agentId ?? activeAgentID, session: row),
                to: [held],
                activeAgentId: activeAgentID)?.first ?? held
        }
        self.isSessionRosterComplete = roster.isComplete
        self.sessionErrorText = roster.incompleteLoadMessage
    }

    private func loadRoster(
        appModel: NodeAppModel,
        allowCachedFallback: Bool = true) async -> RosterLoadResult
    {
        do {
            #if DEBUG
            if let testRosterLoad { return try await .success(testRosterLoad()) }
            #endif
            return try await .success(appModel.loadChatSessionRoster(
                limit: Self.sessionLimit,
                allowCachedFallback: allowCachedFallback))
        } catch is CancellationError {
            return .cancelled
        } catch {
            return .failure(error.localizedDescription)
        }
    }

    private func loadCronJobs(appModel: NodeAppModel) async -> [CronJob]? {
        guard appModel.isOperatorGatewayConnected else { return nil }
        let snapshot = await CronJobsListLite.collect(maximumPageCount: 5, maximumJobCount: 1000) { offset in
            let paramsJSON = "{\"includeDisabled\":true,\"limit\":200,\"offset\":\(offset)," +
                "\"sortBy\":\"name\",\"sortDir\":\"asc\"}"
            do {
                let data = try await appModel.operatorSession.request(
                    method: "cron.list",
                    paramsJSON: paramsJSON,
                    timeoutSeconds: 12)
                return try await GatewayPayloadDecoding.decode(CronJobsListLite.self, from: data)
            } catch {
                return nil
            }
        }
        return snapshot?.jobs
    }

    static func isFailedCronJob(_ job: CronJob) -> Bool {
        let status = (job.lastrunstatus?.value as? String)?.lowercased()
        // This failure vocabulary mirrors the web sidebar-attention contract in ui/src/components/sidebar-attention.ts.
        return job.enabled && ["error", "failed", "timeout", "timed_out"].contains(status)
    }

    private enum RosterLoadResult {
        case success(ChatSessionRosterSnapshot)
        case failure(String)
        case cancelled
    }
}
