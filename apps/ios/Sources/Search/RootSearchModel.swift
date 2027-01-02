import Foundation
import Observation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol

/// What a search result opens. Search never pretends to open an item it cannot reach:
/// automations, skills and plugins open their page.
enum RootSearchTarget: Equatable {
    case destination(RootTabs.SidebarDestination)
    /// `query` presets the Skills or Plugins search so a named item opens filtered to itself.
    case settings(SettingsRoute, query: String = "")
    case newChat
    case session(OpenClawChatSessionEntry, messageID: String? = nil)
}

struct RootSearchPage: Identifiable, Equatable {
    enum Kind: Equatable {
        /// Sidebar pages and commands; the name says it all.
        case page
        case settings
        case automation
        case skill
        case plugin

        var label: String? {
            switch self {
            case .page: nil
            case .settings: String(localized: "Settings")
            case .automation: String(localized: "Automations")
            case .skill: String(localized: "Skills")
            case .plugin: String(localized: "Plugins")
            }
        }
    }

    let id: String
    let title: String
    let systemImage: String
    let kind: Kind
    let target: RootSearchTarget
}

struct RootSearchPageResults {
    private var query: String?
    private var ids: [String] = []
    private(set) var pages: [RootSearchPage] = []

    mutating func update(
        query: String,
        base: @autoclosure () -> [RootSearchPage],
        catalog: @autoclosure () -> [RootSearchPage])
    {
        let changedQuery = self.query != query
        self.query = query
        guard !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            self.ids = []
            self.pages = []
            return
        }
        let base = base()
        let catalog = catalog()
        let ranked = RootSearchRanking.pages(base: base, catalog: catalog, query: query).map(\.id)
        if changedQuery {
            self.ids = ranked
        } else {
            let matching = Set(RootSearchRanking.pages(base: base + catalog, catalog: [], query: query).map(\.id))
            self.ids.removeAll { !matching.contains($0) }
            let seen = Set(self.ids)
            let baseIDs = Set(base.map(\.id))
            var catalogVacancies = RootSearchRanking.catalogLimit - seen.subtracting(baseIDs).count
            self.ids += ranked.filter { id in
                guard !seen.contains(id) else { return false }
                if baseIDs.contains(id) { return true }
                catalogVacancies -= 1
                return catalogVacancies >= 0
            }
        }
        let byID = Dictionary((base + catalog).lazy.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        self.pages = self.ids.compactMap { byID[$0] }
    }
}

struct RootSearchMessage: Identifiable, Equatable {
    let session: OpenClawChatSessionEntry
    let snippet: String
    var messageID: String?

    var id: String {
        self.session.key
    }
}

enum RootSearchTab: CaseIterable, Hashable {
    case all, pages, sessions, messages

    var title: String {
        switch self {
        case .all: String(localized: "All")
        case .sessions: String(localized: "Sessions")
        case .messages: String(localized: "Messages")
        case .pages: String(localized: "Pages")
        }
    }
}

/// Result order follows the desktop command palette on main
/// (`ui/src/components/command-palette-catalog-search.ts`, `filterCommandPaletteItems`):
/// pages and commands whose name matches, then sessions, then archived sessions, then message text.
enum RootSearchRanking {
    static let catalogLimit = 10
    static let sessionLimit = 10
    static let archivedLimit = 3
    static let messageLimit = 10

    private static func normalized(_ text: String) -> String {
        text.trimmingCharacters(in: .whitespacesAndNewlines).precomposedStringWithCanonicalMapping.lowercased()
    }

    /// 3 exact name, 2 prefix, 1 contains, 0 no match.
    private static func rank(_ title: String, normalizedQuery query: String) -> Int {
        let title = self.normalized(title)
        if title == query { return 3 }
        if title.hasPrefix(query) { return 2 }
        return title.contains(query) ? 1 : 0
    }

    /// Commands first, then at most ten catalog items; inside a rank, base items keep their
    /// alphabetical lead over catalog items, as the palette's stable sort does.
    static func pages(
        base: @autoclosure () -> [RootSearchPage],
        catalog: @autoclosure () -> [RootSearchPage],
        query: String) -> [RootSearchPage]
    {
        let query = self.normalized(query)
        guard !query.isEmpty else { return [] }

        func ranked(_ items: [RootSearchPage]) -> [(page: RootSearchPage, rank: Int)] {
            items.map { (page: $0, rank: self.rank($0.title, normalizedQuery: query)) }
                .filter { $0.rank > 0 }
                .sorted {
                    if $0.rank != $1.rank { return $0.rank > $1.rank }
                    return $0.page.title.localizedStandardCompare($1.page.title) == .orderedAscending
                }
        }
        let matches = ranked(base()) + ranked(catalog()).prefix(self.catalogLimit)
        return matches.enumerated()
            .sorted { $0.element.rank == $1.element.rank ? $0.offset < $1.offset : $0.element.rank > $1.element.rank }
            .map(\.element.page)
    }

    /// Session titles are sentences: only an exact title outranks recency
    /// (`command-palette-session-search.ts`, `exactThenRecent`).
    static func sessions(
        _ sessions: [OpenClawChatSessionEntry],
        query: String,
        limit: Int = Self.sessionLimit) -> [OpenClawChatSessionEntry]
    {
        let query = self.normalized(query)
        guard !query.isEmpty else { return [] }
        return sessions.compactMap { session -> (session: OpenClawChatSessionEntry, exact: Bool)? in
            let rank = self.rank(SessionPresentation.title(session), normalizedQuery: query)
            return rank > 0 ? (session, rank == 3) : nil
        }
        .sorted {
            if $0.exact != $1.exact { return $0.exact }
            return ($0.session.updatedAt ?? 0) > ($1.session.updatedAt ?? 0)
        }
        .prefix(limit)
        .map(\.session)
    }

    /// One row per session whose text matched but whose title did not, best match first.
    static func messages(
        hits: [RootSearchTranscriptHit],
        sessions: [OpenClawChatSessionEntry],
        excluding titleMatches: Set<String>) -> [RootSearchMessage]
    {
        var seen = titleMatches
        let byKey = Dictionary(sessions.map { ($0.key, $0) }, uniquingKeysWith: { first, _ in first })
        return hits.sorted { lhs, rhs in
            let lhsArchived = byKey[lhs.sessionKey]?.isArchived == true
            let rhsArchived = byKey[rhs.sessionKey]?.isArchived == true
            return lhsArchived == rhsArchived ? lhs.score > rhs.score : !lhsArchived
        }.compactMap { hit in
            guard let session = byKey[hit.sessionKey], seen.insert(hit.sessionKey).inserted else { return nil }
            let snippet = hit.snippet.split(whereSeparator: \.isWhitespace).joined(separator: " ")
            let isCurrent = hit.sessionId == nil || session.sessionId == nil || hit.sessionId == session.sessionId
            return RootSearchMessage(
                session: session, snippet: snippet, messageID: isCurrent ? hit.messageId : nil)
        }
    }

    /// A tab shows a number only when it is above zero and its search has returned.
    static func tabCount(_ count: Int, isSettled: Bool) -> Int? {
        isSettled && count > 0 ? count : nil
    }
}

struct RootSearchTranscriptHit: Decodable, Equatable {
    let sessionKey: String
    var sessionId: String?
    var messageId: String?
    let snippet: String
    let score: Double
}

@MainActor
@Observable
final class RootSearchModel {
    enum Phase: Equatable {
        /// Not asked: the query is too short, or the app is offline.
        case idle
        case loading
        case failed
        case done
    }

    var query = "" {
        didSet {
            guard self.normalizedQuery != Self.serverQuery(oldValue) else { return }
            self.resetServerResults()
        }
    }

    private(set) var archived: [OpenClawChatSessionEntry] = []
    private(set) var archivedPhase: Phase = .idle
    var sessionKeys: [String] = [] {
        didSet {
            if self.asksServer, oldValue.contains(where: { !self.sessionKeys.contains($0) }) {
                // The active list cannot tell whether a missing chat was archived or deleted.
                self.refreshServerSearch()
            } else {
                self.messages.removeAll { self.sessionKeys.contains($0.id) }
            }
        }
    }

    private(set) var messages: [RootSearchMessage] = []
    private(set) var messagePhase: Phase = .idle
    private(set) var searchedRecentOnly = false
    private(set) var isIndexing = false
    private(set) var skills: [RootSearchPage] = []
    private(set) var plugins: [RootSearchPage] = []
    private var isOffline = false
    private var retryNonce = 0
    private var isMessageRetry = false
    private let debounce: @Sendable () async throws -> Void

    init(debounce: @escaping @Sendable () async throws -> Void = { try await Task.sleep(for: .milliseconds(250)) }) {
        self.debounce = debounce
    }

    var normalizedQuery: String {
        Self.serverQuery(self.query)
    }

    /// The task identity for server searches; bumping `retryNonce` re-runs a failed one.
    var serverSearchID: String {
        "\(self.normalizedQuery)\u{0}\(self.retryNonce)\u{0}\(self.isOffline)"
    }

    private static func serverQuery(_ query: String) -> String {
        query.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Messages and archived sessions are asked of the server from two characters, like the web palette.
    private var asksServer: Bool {
        !self.isOffline && self.normalizedQuery.utf16.count >= 2
    }

    func setOffline(_ offline: Bool) {
        guard self.isOffline != offline else { return }
        self.isOffline = offline
        self.resetServerResults()
    }

    func retryMessages() {
        guard self.messagePhase == .failed else { return }
        self.messagePhase = .loading
        self.isMessageRetry = true
        self.retryNonce += 1
    }

    func refreshServerSearch() {
        self.resetServerResults()
        self.retryNonce += 1
    }

    private func resetServerResults() {
        self.isMessageRetry = false
        self.archived = []
        self.messages = []
        let phase: Phase = self.asksServer ? .loading : .idle
        self.archivedPhase = phase
        self.messagePhase = phase
        self.searchedRecentOnly = false
        self.isIndexing = false
    }

    typealias Request = @Sendable (OpenClawChatGatewayRequest) async throws -> Data

    func runServerSearch(appModel: NodeAppModel) async {
        guard self.asksServer, !Task.isCancelled else { return }
        let searchID = self.serverSearchID
        let agentID = appModel.chatDeliveryAgentId
        let session = appModel.operatorSession
        let route = await session.currentRoute()
        guard searchID == self.serverSearchID else { return }
        await self.runServerSearch(agentID: agentID) { request in
            guard let route else { throw CancellationError() }
            return try await session.request(request, ifCurrentRoute: route)
        }
    }

    func runServerSearch(agentID: String?, request: Request) async {
        guard self.asksServer, !Task.isCancelled else { return }
        let query = self.normalizedQuery
        let searchID = self.serverSearchID
        // Coalesce typing, but a retry explicitly asks for the same message search now.
        if !self.isMessageRetry {
            do {
                try await self.debounce()
            } catch {
                return
            }
        }
        guard !Task.isCancelled, searchID == self.serverSearchID else { return }
        async let transcript: Void = self.searchTranscripts(
            query: query,
            agentID: agentID,
            searchID: searchID,
            send: request)
        if self.archivedPhase == .loading {
            let archived = await Self.loadArchived(query: query, agentID: agentID, send: request)
            guard !Task.isCancelled, searchID == self.serverSearchID else { return }
            self.archived = RootSearchRanking.sessions(
                archived ?? [], query: query, limit: RootSearchRanking.archivedLimit)
            self.messages.removeAll { message in self.archived.contains { $0.key == message.id } }
            self.archivedPhase = archived == nil ? .failed : .done
        }
        do {
            try await transcript
        } catch {
            // Offer a retry after the archive lookup settles so it isn't requested again.
            guard !Task.isCancelled, searchID == self.serverSearchID else { return }
            self.messages = []
            self.messagePhase = .failed
        }
    }

    /// Skill and plugin names, once per opening; a failed read only leaves them out.
    func loadCatalog(appModel: NodeAppModel) async {
        let session = appModel.operatorSession
        guard let route = await session.currentRoute() else { return }
        let agentID = appModel.chatAgentId
        let namesOnly = await session.supportsServerCapability(.skillPluginCatalogNames, ifCurrentRoute: route) == true
        await self.loadCatalog(agentID: agentID, namesOnly: namesOnly) { request in
            guard await session.supportsServerMethod(request.method, ifCurrentRoute: route) == true else {
                throw CancellationError()
            }
            return try await session.request(request, ifCurrentRoute: route)
        }
    }

    func loadCatalog(agentID: String, namesOnly: Bool, request: Request) async {
        async let skills: Void = self.load(.skills, agentID: agentID, namesOnly: namesOnly, request: request)
        await self.load(.plugins, agentID: agentID, namesOnly: namesOnly, request: request)
        await skills
    }

    private func load(_ kind: NativeToolSettingsKind, agentID: String, namesOnly: Bool, request: Request) async {
        var params: [String: AnyCodable] = namesOnly ? ["projection": AnyCodable("names")] : [:]
        if kind == .skills { params["agentId"] = AnyCodable(agentID) }
        let read = OpenClawChatGatewayRequest(method: kind.readMethod, params: params, timeoutMs: 15000)
        guard !Task.isCancelled,
              let data = try? await request(read),
              !Task.isCancelled,
              let report = try? JSONDecoder().decode(NamedReport.self, from: data) else { return }
        switch kind {
        case .skills:
            self.skills = (report.skills ?? []).map {
                RootSearchPage(
                    id: "skill:\($0.name)",
                    title: $0.name,
                    systemImage: "book",
                    kind: .skill,
                    target: .settings(.skills, query: $0.name))
            }
        case .plugins:
            self.plugins = (report.plugins ?? []).map {
                RootSearchPage(
                    id: "plugin:\($0.name)",
                    title: $0.name,
                    systemImage: "shippingbox",
                    kind: .plugin,
                    target: .settings(.plugins, query: $0.name))
            }
        }
    }

    private struct NamedReport: Decodable {
        struct Named: Decodable {
            let name: String
        }

        let skills: [Named]?
        let plugins: [Named]?
    }

    private struct TranscriptResult: Decodable {
        let results: [RootSearchTranscriptHit]
        let sessions: [OpenClawChatSessionEntry]?
        let truncated: Bool?
        let indexing: Bool?
    }

    private static func loadArchived(
        query: String,
        agentID: String?,
        send: Request) async -> [OpenClawChatSessionEntry]?
    {
        let request = OpenClawChatGatewayRequests.sessionsList(
            limit: RootSearchRanking.sessionLimit,
            search: query,
            archived: true,
            agentID: agentID)
        // The palette's search scope (`ui/src/lib/sessions/session-requests.ts:42`) leaves hidden runs out.
        var params = request.params
        params["excludeSubagents"] = AnyCodable(true)
        do {
            let data = try await send(.init(method: request.method, params: params, timeoutMs: request.timeoutMs))
            let rows = try await GatewayPayloadDecoding.decode(OpenClawChatSessionsListResponse.self, from: data)
                .sessions
            return CommandCenterTab.listedSessions(rows)
        } catch {
            return nil
        }
    }

    private func searchTranscripts(
        query: String,
        agentID: String?,
        searchID: String,
        send: Request) async throws
    {
        let request = OpenClawChatGatewayRequests.sidebarTranscriptSearch(
            query: OpenClawChatSidebarQuery(agentID: agentID, search: query))
        var params = request.params
        if var scope = params["scope"]?.value as? [String: AnyCodable] {
            scope["excludeSubagents"] = AnyCodable(true)
            params["scope"] = AnyCodable(scope)
        }
        let data = try await send(.init(method: request.method, params: params, timeoutMs: request.timeoutMs))
        let found = try JSONDecoder().decode(TranscriptResult.self, from: data)
        guard !Task.isCancelled, searchID == self.serverSearchID else { return }
        self.messages = RootSearchRanking.messages(
            hits: found.results,
            sessions: CommandCenterTab.listedSessions(found.sessions ?? [])
                .filter { !ChatSessionSidebarModel.isHiddenInternalSession($0.key) },
            excluding: Set(self.sessionKeys).union(self.archived.map(\.key)))
        self.searchedRecentOnly = found.truncated == true && found.results.isEmpty
        self.isIndexing = found.indexing == true
        self.messagePhase = .done
    }
}
