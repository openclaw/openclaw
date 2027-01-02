import Foundation
import GRDB
import OpenClawKit

extension GatewayResponseError {
    public var deniesChatHistory: Bool {
        guard self.method == "chat.history" else { return false }
        if self.code == "FORBIDDEN" || self.code == "NOT_FOUND" { return true }
        return self.code == "INVALID_REQUEST" && self.message.hasPrefix("Session \"") &&
            self.message.hasSuffix("\" was not found.")
    }
}

public struct OpenClawChatRecentPage: Sendable, Equatable {
    public let key: String
    public let agentID: String?
    let sidebarAgentID: String
    let activity: Double
    let sessionID: String
    let scope: String
    let branch: String
    let cursor: String

    public func matchesSession(_ other: Self) -> Bool {
        self.key == other.key && self.agentID == other.agentID && self.scope == other.scope
    }

    public init?(_ row: OpenClawChatSessionEntry, agentID: String, profileID: String, binding: String) {
        guard !binding.isEmpty, !profileID.isEmpty, !agentID.isEmpty, !row.isArchived, !row.isIncognitoSession,
              row.sharingRole != .viewer, row.sharingRole != .member,
              let sessionID = row.sessionId, !sessionID.isEmpty,
              let revision = row.lastActivityAt ?? row.updatedAt, revision.isFinite,
              ChatSessionSidebarModel.isSessionInActiveAgentScope(
                  key: row.key, agentID: row.agentId, activeAgentID: agentID) else { return nil }
        self.key = row.key
        self.sidebarAgentID = agentID
        self.activity = revision
        self.agentID = OpenClawChatViewModel.transcriptCacheAgentID(sessionKey: row.key, agentID: agentID)
        self.sessionID = sessionID
        let viewer = "\(binding.utf8.count):\(binding):\(profileID.utf8.count):\(profileID)"
        self.scope = "recent:\(viewer):\(sessionID.utf8.count):\(sessionID):"
        #if os(iOS)
        let lifecycle = row.lifecycleRevision ?? ""
        #else
        let lifecycle = ""
        #endif
        self.branch = self.scope + "\(lifecycle.utf8.count):\(lifecycle):"
        self.cursor = self.branch + String(revision)
    }

    func accepts(_ saved: String) -> Bool {
        if saved.hasPrefix(self.branch) { return true }
        return self.branch == self.scope + "0::" && saved.hasPrefix(self.scope) &&
            saved.hasSuffix(":" + String(self.cursor.dropFirst(self.branch.count)))
    }
}

#if os(iOS)
extension OpenClawChatTranscriptCache {
    func selection(sessionKey: String, agentID: String?, recentPage: OpenClawChatRecentPage?) async
        -> (saved: [OpenClawChatMessage], recent: [OpenClawChatMessage], page: OpenClawChatRecentPage?)
    {
        let saved = await self.loadTranscript(sessionKey: sessionKey, agentID: agentID)
        guard !Task.isCancelled, let recentPage, recentPage.key == sessionKey,
              recentPage.agentID == agentID, let store = self as? OpenClawChatSQLiteTranscriptCache
        else { return (saved, [], nil) }
        let recent = await store.loadRecentPage(recentPage) ?? []
        return (saved, saved.isEmpty ? recent : Array(Self.newer(in: recent, than: saved)), recentPage)
    }

    private static func newer(
        in recent: [OpenClawChatMessage],
        than saved: [OpenClawChatMessage]) -> ArraySlice<OpenClawChatMessage>
    {
        guard let last = saved.last(where: { $0.role == "user" || $0.role == "assistant" }),
              let source = OpenClawChatViewModel.historySourceIdentity(for: last),
              let index = recent.lastIndex(where: {
                  OpenClawChatViewModel.historySourceIdentity(for: $0) == source
              }) else { return [] }
        return recent[(index + 1)...]
    }
}

extension OpenClawChatViewModel {
    public func showRecentTranscript(_ messages: [OpenClawChatMessage], from page: OpenClawChatRecentPage) {
        guard !self.recentPageDenied, page.key == self.sessionKey, !messages.isEmpty,
              !self.isShowingCachedTranscript else { return }
        self.showRestoredTranscript(messages)
        if self.isShowingCachedTranscript { self.displayedRecentPage = (page, Set(messages.map(\.id))) }
    }

    func discardDeniedRecentPage() async {
        self.recentPageDenied = true
        let store = self.transcriptCache as? OpenClawChatSQLiteTranscriptCache
        let key = self.sessionKey
        if let (page, recent) = self.displayedRecentPage, page.key == key,
           self.isShowingCachedTranscript, !self.hasAppliedLiveHistory
        {
            self.displayedRecentPage = nil
            let kept = self.messages.filter {
                !recent.contains($0.id) || self.outboxCommandIDsByMessageID[$0.id] != nil
            }
            self.isShowingCachedTranscript = kept.contains { self.outboxCommandIDsByMessageID[$0.id] == nil }
            self.replaceMessages(kept)
            try? await store?.discardRecentPage(page)
        } else if let page = await self.confirmedRecentPage?(key), page.key == key {
            try? await store?.discardRecentPage(page)
        }
    }
}

extension OpenClawChatSQLiteTranscriptCache {
    public func recentSelection(_ page: OpenClawChatRecentPage) async -> [OpenClawChatMessage] {
        guard !self.isRetired, !Task.isCancelled else { return [] }
        let gateway = self.gatewayID
        let opened = try? await self.databases.cacheQueue.read { db in
            let sql = """
            SELECT EXISTS(SELECT 1 FROM cached_transcripts WHERE gateway_id = ? AND session_key = ? AND agent_id = ?)
            """
            let args: StatementArguments = [gateway, page.key, Self.normalizedAgentID(page.agentID)]
            return try Bool.fetchOne(db, sql: sql, arguments: args)
        }
        guard opened == false, !Task.isCancelled else { return [] }
        return await self.loadRecentPage(page) ?? []
    }

    public func discardRecentPage(_ page: OpenClawChatRecentPage) async throws {
        try await self.discardRecentPage(sessionKey: page.key, agentID: page.agentID, scope: page.scope)
    }

    func discardRecentPage(sessionKey: String, agentID: String?, scope: String?) async throws {
        guard !self.isRetired, let queue = self.databases.existingHistoryPageQueue else { return }
        let gateway = self.gatewayID
        try await queue.write { db in
            let args: StatementArguments = [gateway, Self.normalizedAgentID(agentID), sessionKey, scope]
            try db.execute(
                sql: """
                DELETE FROM history_pages
                WHERE gateway_id = ?1 AND agent_id = ?2 AND session_key = ?3 AND depth = \(Self.recentPageDepth)
                    AND (?4 IS NULL OR substr(cursor, 1, length(?4)) = ?4)
                """,
                arguments: args)
        }
    }

    func loadRecentPage(_ page: OpenClawChatRecentPage) async -> [OpenClawChatMessage]? {
        guard !self.isRetired, let queue = self.databases.existingHistoryPageQueue else { return nil }
        let gateway = self.gatewayID
        return try? await queue.read { db in
            let sql = """
            SELECT cursor, payload FROM history_pages
            WHERE gateway_id = ? AND agent_id = ? AND session_key = ? AND depth = \(Self.recentPageDepth)
            """
            let args: StatementArguments = [gateway, Self.normalizedAgentID(page.agentID), page.key]
            guard let row = try Row.fetchOne(db, sql: sql, arguments: args),
                  page.accepts(row["cursor"]) else { return nil }
            return try JSONDecoder().decode([OpenClawChatMessage].self, from: row["payload"])
        }
    }

    public func missingRecentPages(
        _ pages: [OpenClawChatRecentPage],
        unread: Set<String> = []) async throws -> [OpenClawChatRecentPage]
    {
        guard !self.isRetired, !pages.isEmpty, let queue = self.databases.historyPageQueue else { return [] }
        let gateway = self.gatewayID
        let opened = try await self.databases.cacheQueue.read { db in
            try Row.fetchAll(
                db,
                sql: """
                SELECT session_key, agent_id FROM cached_transcripts WHERE gateway_id = ?
                """,
                arguments: [gateway]).map { row in
                OpenClawChatSessionTarget(sessionKey: row["session_key"], agentID: row["agent_id"] as String)
            }
        }
        return try await queue.read { db in
            let older = try Row.fetchAll(
                db,
                sql: """
                SELECT session_key, agent_id, COUNT(*) >= \(Self.recentPageDepth) OR SUM(message_count) > ?
                    OR SUM(length(payload)) > ? AS is_full
                FROM history_pages WHERE gateway_id = ? AND depth < \(Self.recentPageDepth)
                GROUP BY agent_id, session_key
                """,
                arguments: [
                    Self.maxHistoryPageMessagesPerSession - 20, Self.maxHistoryPageBytesPerSession - 64 * 1024, gateway,
                ])
            guard let usage = try Row.fetchOne(
                db,
                sql: """
                SELECT COUNT(*) AS pages, COALESCE(SUM(length(payload)), 0) AS bytes
                FROM history_pages WHERE depth < \(Self.recentPageDepth) OR gateway_id != ?
                """,
                arguments: [gateway]) else { return [] }
            let bytes = Self.maxHistoryPageBytesPerInstallation - (usage["bytes"] as Int)
            let free = min(
                Self.maxHistoryPagesPerInstallation - (usage["pages"] as Int),
                bytes / Self.maxHistoryPageBytesPerSession)
            guard free > 0 else { return [] }
            let saved = try Row.fetchAll(
                db,
                sql: """
                SELECT session_key, agent_id, cursor FROM history_pages
                WHERE gateway_id = ? AND depth = \(Self.recentPageDepth)
                """,
                arguments: [gateway])
            var newChats = Self.maxCachedTranscripts - older.count
            let wanted = pages.filter { page in
                let agent = Self.normalizedAgentID(page.agentID)
                guard unread.contains(page.key) ||
                    !opened.contains(.init(sessionKey: page.key, agentID: agent)) else { return false }
                if let pages = older.first(where: { $0["session_key"] == page.key && $0["agent_id"] == agent }) {
                    return pages["is_full"] == false
                }
                newChats -= 1
                return newChats >= 0
            }
            return wanted.prefix(free).filter { page in
                let agent = Self.normalizedAgentID(page.agentID)
                return !saved.contains {
                    $0["session_key"] == page.key && $0["agent_id"] == agent && $0["cursor"] == page.cursor
                }
            }
        }
    }

    public func saveRecentPage(_ page: OpenClawChatRecentPage, history: OpenClawChatHistoryPayload) async {
        guard !Task.isCancelled, !self.isRetired, history.sessionKey == page.key, history.sessionId == page.sessionID,
              history.kind != "delta", history.kind != "reset", history.inFlightRun == nil,
              let rows = history.messages else { return }
        let messages = await OpenClawChatViewModel.decodeMessages(rows, activity: history.activity).filter {
            $0.role == "user" || $0.role == "assistant"
        }
        guard !messages.isEmpty || history.hasMore != true else { return }
        await self.storeHistoryPage(
            messages,
            sessionKey: page.key,
            agentID: page.agentID,
            cursor: page.cursor,
            depth: nil)
        try? await self.updateSavedActivity(for: page)
    }

    private func updateSavedActivity(for page: OpenClawChatRecentPage) async throws {
        guard !self.isRetired, let queue = self.databases.existingHistoryPageQueue else { return }
        let gateway = self.gatewayID
        let saved = try await queue.read { db in
            let sql = """
            SELECT 1 FROM history_pages WHERE gateway_id = ? AND agent_id = ? AND session_key = ? AND cursor = ?
            """
            let args: StatementArguments = [gateway, Self.normalizedAgentID(page.agentID), page.key, page.cursor]
            return try Bool.fetchOne(db, sql: sql, arguments: args)
        }
        guard saved == true, !self.isRetired else { return }
        let agent = Self.normalizedAgentID(page.sidebarAgentID)
        try await self.databases.cacheQueue.write { db in
            let sql = """
            SELECT s.payload_json, r.sidebar_json FROM cached_agent_sessions s
            JOIN cached_session_rosters r USING (gateway_id, agent_id)
            WHERE s.gateway_id = ? AND s.agent_id = ? AND s.session_key = ? AND r.sidebar_json IS NOT NULL
            """
            let args: StatementArguments = [gateway, agent, page.key]
            guard let row = try Row.fetchOne(db, sql: sql, arguments: args) else { return }
            let decoder = JSONDecoder()
            let roster = try decoder.decode(SidebarRoster.self, from: Data((row["sidebar_json"] as String).utf8))
            var session = try decoder.decode(
                OpenClawChatSessionEntry.self, from: Data((row["payload_json"] as String).utf8))
            guard let prior = OpenClawChatRecentPage(
                session, agentID: page.sidebarAgentID, profileID: roster.profileID, binding: roster.credentialBinding),
                prior.matchesSession(page), prior.activity < page.activity else { return }
            session.lastActivityAt = page.activity
            let data = try Self.makeCacheEncoder().encode(session)
            guard let json = String(bytes: data, encoding: .utf8) else { return }
            try db.execute(sql: """
            UPDATE cached_agent_sessions SET payload_json = ? WHERE gateway_id = ? AND agent_id = ? AND session_key = ?
            """, arguments: [json, gateway, agent, page.key])
        }
    }
}
#endif
