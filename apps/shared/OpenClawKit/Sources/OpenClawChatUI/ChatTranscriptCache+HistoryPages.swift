import Foundation
import GRDB
import OSLog

private let historyPageCacheLogger = Logger(subsystem: "ai.openclaw", category: "OpenClawChatHistoryPageCache")

extension OpenClawClientDatabases {
    static let historyPageCacheFilename = "gateway-history-pages.sqlite"
    static let historyPageDatabaseBytes = 32 * 1024 * 1024

    static func openHistoryPageCache(at url: URL) throws -> DatabaseQueue {
        var configuration = Configuration()
        configuration.label = "OpenClaw.gateway-history-pages"
        configuration.busyMode = .timeout(5)
        configuration.prepareDatabase { db in
            try db.execute(sql: "PRAGMA secure_delete = ON")
        }
        func open() throws -> DatabaseQueue {
            let queue = try DatabaseQueue(path: url.path, configuration: configuration)
            // Set connection-local limits again when the installation store reopens.
            try queue.writeWithoutTransaction { db in
                let pageSize = try Int.fetchOne(db, sql: "PRAGMA page_size") ?? 4096
                let pages = Self.historyPageDatabaseBytes / pageSize
                try db.execute(sql: "PRAGMA max_page_count = \(pages)")
                try db.execute(sql: """
                CREATE TABLE IF NOT EXISTS history_pages(
                    gateway_id TEXT NOT NULL,
                    agent_id TEXT NOT NULL,
                    session_key TEXT NOT NULL,
                    cursor TEXT NOT NULL,
                    depth INTEGER NOT NULL,
                    payload BLOB NOT NULL,
                    message_count INTEGER NOT NULL,
                    touched_at REAL NOT NULL,
                    UNIQUE(gateway_id, agent_id, session_key, cursor)
                );
                """)
            }
            return queue
        }
        do {
            return try open()
        } catch let error as DatabaseError where [.SQLITE_CORRUPT, .SQLITE_NOTADB].contains(error.resultCode) {
            Self.removeDatabaseFiles(at: url)
            return try open()
        }
    }
}

extension OpenClawChatSQLiteTranscriptCache {
    static let maxHistoryPageMessagesPerSession = 600
    static let maxHistoryPageBytesPerSession = 512 * 1024
    static let maxHistoryPageBytesPerInstallation = 24 * 1024 * 1024
    private static let maxHistoryPagesPerSession = 8
    static let recentPageDepth = maxHistoryPagesPerSession
    static let maxHistoryPagesPerInstallation = maxHistoryPagesPerSession * maxCachedTranscripts

    func loadHistoryPage(sessionKey: String, agentID: String?, cursor: String) async -> [OpenClawChatMessage]? {
        guard !self.isRetired, let queue = self.databases.existingHistoryPageQueue else { return nil }
        do {
            let args: StatementArguments = [self.gatewayID, Self.normalizedAgentID(agentID), sessionKey, cursor]
            let data = try await queue.read { db in
                let sql = """
                SELECT payload FROM history_pages
                WHERE gateway_id = ? AND agent_id = ? AND session_key = ? AND cursor = ?
                """
                return try Data.fetchOne(db, sql: sql, arguments: args)
            }
            return data.flatMap { try? JSONDecoder().decode([OpenClawChatMessage].self, from: $0) }
        } catch is CancellationError {
            return nil
        } catch {
            historyPageCacheLogger.error("history page cache read failed")
            return nil
        }
    }

    func storeHistoryPage(
        _ messages: [OpenClawChatMessage],
        sessionKey: String,
        agentID: String?,
        cursor: String,
        depth requestedDepth: Int?) async
    {
        guard !self.isRetired, !Task.isCancelled, let queue = self.databases.historyPageQueue else { return }
        let count = messages.count
        let gateway = self.gatewayID
        let agent = Self.normalizedAgentID(agentID)
        let depth = requestedDepth ?? Self.recentPageDepth
        let now = requestedDepth == nil ? 0 : Date().timeIntervalSince1970
        let data: Data?
        if requestedDepth == nil || depth < Self.maxHistoryPagesPerSession,
           count <= Self.maxHistoryPageMessagesPerSession
        {
            let encoder = JSONEncoder()
            encoder.outputFormatting = .withoutEscapingSlashes
            data = try? encoder.encode(messages.map(Self.cacheableMessage))
        } else {
            data = nil
        }
        do {
            try await queue.write { db in
                try db.execute(sql: """
                DELETE FROM history_pages
                WHERE gateway_id = ? AND agent_id = ? AND session_key = ? AND depth = ? AND cursor != ?
                """, arguments: [gateway, agent, sessionKey, depth, cursor])
                guard let data, data.count <= Self.maxHistoryPageBytesPerSession else {
                    try db.execute(sql: """
                    DELETE FROM history_pages
                    WHERE gateway_id = ? AND agent_id = ? AND session_key = ? AND cursor = ?
                    """, arguments: [gateway, agent, sessionKey, cursor])
                    return
                }
                if depth > 0, try Bool.fetchOne(
                    db,
                    sql: """
                    SELECT SUM(message_count) > ? OR SUM(length(payload)) > ?
                    FROM history_pages
                    WHERE gateway_id = ? AND agent_id = ? AND session_key = ? AND depth < ? AND cursor != ?
                    """,
                    arguments: [
                        Self.maxHistoryPageMessagesPerSession - count,
                        Self.maxHistoryPageBytesPerSession - data.count,
                        gateway, agent, sessionKey, depth, cursor,
                    ]) == true
                {
                    try db.execute(sql: """
                    DELETE FROM history_pages
                    WHERE gateway_id = ? AND agent_id = ? AND session_key = ? AND (depth >= ? OR cursor = ?)
                    """, arguments: [gateway, agent, sessionKey, depth, cursor])
                    return
                }
                try db.execute(sql: """
                INSERT INTO history_pages(gateway_id, agent_id, session_key, cursor, depth, payload, message_count,
                    touched_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(gateway_id, agent_id, session_key, cursor) DO UPDATE SET
                    depth = excluded.depth, payload = excluded.payload, message_count = excluded.message_count,
                    touched_at = excluded.touched_at
                """, arguments: [gateway, agent, sessionKey, cursor, depth, data, count, now])
                try db.execute(sql: """
                DELETE FROM history_pages WHERE rowid IN (
                    SELECT rowid FROM (
                        SELECT rowid,
                            SUM(message_count) OVER (ORDER BY depth, touched_at DESC, rowid DESC) AS messages,
                            SUM(length(payload)) OVER (ORDER BY depth, touched_at DESC, rowid DESC) AS bytes,
                            ROW_NUMBER() OVER (ORDER BY depth, touched_at DESC, rowid DESC) AS pages
                        FROM history_pages WHERE gateway_id = ? AND agent_id = ? AND session_key = ?
                    ) WHERE messages > ? OR bytes > ? OR pages > ?
                );
                """, arguments: [
                    gateway,
                    agent,
                    sessionKey,
                    Self.maxHistoryPageMessagesPerSession,
                    Self.maxHistoryPageBytesPerSession,
                    Self.maxHistoryPagesPerSession,
                ])
                if try Bool.fetchOne(
                    db,
                    sql: """
                    SELECT 1 FROM history_pages WHERE gateway_id = ?
                    GROUP BY agent_id, session_key LIMIT 1 OFFSET ?
                    """,
                    arguments: [gateway, Self.maxCachedTranscripts]) == true
                {
                    try db.execute(sql: """
                    DELETE FROM history_pages WHERE gateway_id = ? AND (agent_id, session_key) IN (
                        SELECT agent_id, session_key FROM history_pages WHERE gateway_id = ?
                        GROUP BY agent_id, session_key ORDER BY MAX(touched_at) DESC, MAX(rowid) DESC LIMIT -1 OFFSET ?
                    );
                    """, arguments: [gateway, gateway, Self.maxCachedTranscripts])
                }
                guard try Bool.fetchOne(
                    db,
                    sql: "SELECT COUNT(*) > ? OR SUM(length(payload)) > ? FROM history_pages",
                    arguments: [Self.maxHistoryPagesPerInstallation, Self.maxHistoryPageBytesPerInstallation]) == true
                else { return }
                try db.execute(sql: """
                WITH sizes AS MATERIALIZED (
                    SELECT rowid AS id, depth, touched_at, length(payload) AS size FROM history_pages
                )
                DELETE FROM history_pages WHERE rowid IN (
                    SELECT id FROM (
                        SELECT id, SUM(size) OVER ranked AS bytes, ROW_NUMBER() OVER ranked AS pages
                        FROM sizes WINDOW ranked AS (ORDER BY depth, touched_at DESC, id DESC)
                    ) WHERE bytes > ? OR pages > ?
                )
                """, arguments: [Self.maxHistoryPageBytesPerInstallation, Self.maxHistoryPagesPerInstallation])
            }
        } catch is CancellationError {
            return
        } catch {
            historyPageCacheLogger.error("history page cache write failed")
        }
    }

    func invalidateHistoryPages(sessionKey: String, agentID: String?) async {
        guard !self.isRetired, let queue = self.databases.existingHistoryPageQueue else { return }
        do {
            let args: StatementArguments = [self.gatewayID, Self.normalizedAgentID(agentID), sessionKey]
            try await queue.write { db in
                try db.execute(sql: """
                DELETE FROM history_pages WHERE gateway_id = ? AND agent_id = ? AND session_key = ?
                """, arguments: args)
            }
        } catch {
            historyPageCacheLogger.error("history page cache invalidation failed")
        }
    }
}
