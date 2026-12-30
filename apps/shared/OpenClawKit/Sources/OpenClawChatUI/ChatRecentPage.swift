import Foundation
import GRDB

public struct OpenClawChatRecentPage: Sendable, Equatable {
    public let key: String
    public let agentID: String?
    let sessionID: String
    let scope: String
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
        self.agentID = OpenClawChatViewModel.transcriptCacheAgentID(sessionKey: row.key, agentID: agentID)
        self.sessionID = sessionID
        let viewer = "\(binding.utf8.count):\(binding):\(profileID.utf8.count):\(profileID)"
        self.scope = "recent:\(viewer):\(sessionID.utf8.count):\(sessionID):"
        self.cursor = self.scope + String(revision)
    }
}

#if os(iOS)
extension OpenClawChatTranscriptCache {
    func selection(sessionKey: String, agentID: String?, recentPage: OpenClawChatRecentPage?) async
        -> (messages: [OpenClawChatMessage], page: OpenClawChatRecentPage?)
    {
        let saved = await self.loadTranscript(sessionKey: sessionKey, agentID: agentID)
        guard saved.isEmpty, !Task.isCancelled, let recentPage, recentPage.key == sessionKey,
              recentPage.agentID == agentID, let store = self as? OpenClawChatSQLiteTranscriptCache
        else { return (saved, nil) }
        return await (store.loadRecentPage(recentPage) ?? [], recentPage)
    }
}

extension OpenClawChatViewModel {
    public func showRecentTranscript(_ messages: [OpenClawChatMessage], from page: OpenClawChatRecentPage) {
        guard page.key == self.sessionKey, !messages.isEmpty, !self.isShowingCachedTranscript else { return }
        self.showRestoredTranscript(messages)
        if self.isShowingCachedTranscript { self.displayedRecentPage = page }
    }

    func discardDeniedRecentPage() async {
        guard let store = self.transcriptCache as? OpenClawChatSQLiteTranscriptCache else { return }
        let key = self.sessionKey
        if let page = self.displayedRecentPage, page.key == key,
           self.isShowingCachedTranscript, !self.hasAppliedLiveHistory
        {
            self.displayedRecentPage = nil
            self.isShowingCachedTranscript = false
            self.replaceMessages(self.messages.filter { self.outboxCommandIDsByMessageID[$0.id] != nil })
            try? await store.discardRecentPage(page)
        } else if let page = await self.confirmedRecentPage?(key), page.key == key {
            try? await store.discardRecentPage(page)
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
        guard !self.isRetired, let queue = self.databases.historyPageQueue else { return }
        let gateway = self.gatewayID
        try await queue.write { db in
            let args: StatementArguments = [gateway, Self.normalizedAgentID(page.agentID), page.key, page.scope]
            try db.execute(
                sql: """
                DELETE FROM history_pages
                WHERE gateway_id = ?1 AND agent_id = ?2 AND session_key = ?3 AND depth = -1
                    AND substr(cursor, 1, length(?4)) = ?4
                """,
                arguments: args)
        }
    }

    func loadRecentPage(_ page: OpenClawChatRecentPage) async -> [OpenClawChatMessage]? {
        guard !self.isRetired, let queue = self.databases.historyPageQueue else { return nil }
        let gateway = self.gatewayID
        return try? await queue.read { db in
            let sql = """
            SELECT cursor, payload FROM history_pages
            WHERE gateway_id = ? AND agent_id = ? AND session_key = ? AND depth = -1
            """
            let args: StatementArguments = [gateway, Self.normalizedAgentID(page.agentID), page.key]
            guard let row = try Row.fetchOne(db, sql: sql, arguments: args),
                  (row["cursor"] as String).hasPrefix(page.scope) else { return nil }
            return try JSONDecoder().decode([OpenClawChatMessage].self, from: row["payload"])
        }
    }

    public func missingRecentPages(_ pages: [OpenClawChatRecentPage]) async throws -> [OpenClawChatRecentPage] {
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
            let protected = try Int.fetchOne(
                db,
                sql: """
                SELECT COUNT(*) FROM (
                    SELECT 1 FROM history_pages WHERE gateway_id = ? AND depth >= 0 GROUP BY agent_id, session_key
                )
                """,
                arguments: [gateway]) ?? 0
            guard let usage = try Row.fetchOne(
                db,
                sql: """
                SELECT COUNT(*) AS pages, COALESCE(SUM(length(payload)), 0) AS bytes
                FROM history_pages WHERE depth >= 0 OR gateway_id != ?
                """,
                arguments: [gateway]) else { return [] }
            let bytes = Self.maxHistoryPageBytesPerInstallation - (usage["bytes"] as Int)
            let free = min(
                Self.maxCachedTranscripts - protected,
                Self.maxHistoryPagesPerInstallation - (usage["pages"] as Int),
                bytes / Self.maxHistoryPageBytesPerSession)
            guard free > 0 else { return [] }
            let saved = try Row.fetchAll(
                db,
                sql: """
                SELECT session_key, agent_id, cursor FROM history_pages WHERE gateway_id = ? AND depth = -1
                """,
                arguments: [gateway])
            let unopened = pages.filter { page in
                !opened.contains(.init(sessionKey: page.key, agentID: Self.normalizedAgentID(page.agentID)))
            }
            return unopened.prefix(free).filter { page in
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
        guard !rows.isEmpty || history.hasMore != true else { return }
        let messages = await OpenClawChatViewModel.decodeMessages(rows, activity: history.activity).filter {
            $0.role == "user" || $0.role == "assistant"
        }
        guard !messages.isEmpty || rows.isEmpty else { return }
        await self.storeHistoryPage(
            messages,
            sessionKey: page.key,
            agentID: page.agentID,
            cursor: page.cursor,
            depth: -1)
    }
}
#endif
