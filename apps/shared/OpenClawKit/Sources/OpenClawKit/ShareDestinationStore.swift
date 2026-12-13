import Foundation
import OSLog
import SQLite3

private let shareDestinationLogger = Logger(subsystem: "ai.openclaw", category: "ShareDestinationStore")
private let sqliteTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

/// The app's last view of the selected agent and its conversations, kept in a small SQLite cache
/// in the App Group so the share extension can read it. The app owns writes and clears it with
/// its chat cache; the extension only reads.
public final class ShareDestinationStore: @unchecked Sendable {
    public static let filename = "share-destinations.sqlite"
    static let schemaVersion: Int32 = 1

    /// The App Group copy; nil when the App Group container is unavailable.
    public static let shared: ShareDestinationStore? = FileManager.default
        .containerURL(forSecurityApplicationGroupIdentifier: OpenClawAppGroup.identifier)
        .map { ShareDestinationStore(directoryURL: $0.appendingPathComponent("Library/Caches", isDirectory: true)) }

    public let fileURL: URL
    private let queue = DispatchQueue(label: "ai.openclaw.share-destinations")

    public init(directoryURL: URL) {
        self.fileURL = directoryURL.appendingPathComponent(Self.filename, isDirectory: false)
    }

    public func save(_ destinations: ShareRecentDestinations?) {
        self.queue.async {
            do {
                guard let destinations else {
                    try self.removeAll()
                    return
                }
                try self.write(destinations)
            } catch {
                shareDestinationLogger
                    .error("share destinations write failed: \(String(describing: error), privacy: .public)")
            }
        }
    }

    /// Only a list saved for the same Gateway is returned; another Gateway's sessions are not reachable.
    public func load(gatewayStableID: String?) async -> ShareRecentDestinations? {
        await withCheckedContinuation { continuation in
            self.queue.async {
                do {
                    try continuation.resume(returning: self.read(gatewayStableID: gatewayStableID))
                } catch {
                    shareDestinationLogger
                        .error("share destinations read failed: \(String(describing: error), privacy: .public)")
                    continuation.resume(returning: nil)
                }
            }
        }
    }

    public func clear() {
        self.save(nil)
    }

    public func waitForPendingWrites() async {
        await withCheckedContinuation { continuation in
            self.queue.async { continuation.resume() }
        }
    }

    // MARK: - SQLite

    private struct StoreError: Error, CustomStringConvertible {
        let description: String
    }

    private func open(readOnly: Bool) throws -> OpaquePointer? {
        if readOnly, !FileManager.default.fileExists(atPath: self.fileURL.path) { return nil }
        if !readOnly {
            try FileManager.default.createDirectory(
                at: self.fileURL.deletingLastPathComponent(),
                withIntermediateDirectories: true)
        }
        var db: OpaquePointer?
        let flags = readOnly
            ? SQLITE_OPEN_READONLY | SQLITE_OPEN_NOMUTEX
            : SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOMUTEX
        guard sqlite3_open_v2(self.fileURL.path, &db, flags, nil) == SQLITE_OK else {
            let message = db.map { String(cString: sqlite3_errmsg($0)) } ?? "open failed"
            sqlite3_close(db)
            throw StoreError(description: message)
        }
        // The app writes while the extension may be reading: wait briefly instead of failing.
        sqlite3_busy_timeout(db, 500)
        return db
    }

    private func exec(_ db: OpaquePointer?, _ sql: String) throws {
        guard sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else {
            throw StoreError(description: String(cString: sqlite3_errmsg(db)))
        }
    }

    private func prepare(_ db: OpaquePointer?, _ sql: String) throws -> OpaquePointer? {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else {
            throw StoreError(description: String(cString: sqlite3_errmsg(db)))
        }
        return statement
    }

    private func ensureSchema(_ db: OpaquePointer?) throws {
        try self.exec(db, """
        CREATE TABLE IF NOT EXISTS share_agent(
            id INTEGER PRIMARY KEY CHECK(id = 1),
            gateway_id TEXT,
            home_session_key TEXT,
            agent_id TEXT,
            agent_name TEXT,
            agent_avatar BLOB,
            agent_badge TEXT
        );
        CREATE TABLE IF NOT EXISTS share_sessions(
            position INTEGER PRIMARY KEY,
            session_key TEXT NOT NULL,
            title TEXT NOT NULL,
            updated_at REAL
        );
        PRAGMA user_version = \(Self.schemaVersion);
        """)
    }

    private func write(_ destinations: ShareRecentDestinations) throws {
        let db = try self.open(readOnly: false)
        defer { sqlite3_close(db) }
        try self.ensureSchema(db)
        try self.exec(db, "BEGIN IMMEDIATE")
        do {
            try self.exec(db, "DELETE FROM share_agent; DELETE FROM share_sessions;")
            let agent = try self.prepare(db, """
            INSERT INTO share_agent(id, gateway_id, home_session_key, agent_id, agent_name, agent_avatar, agent_badge)
            VALUES (1, ?, ?, ?, ?, ?, ?)
            """)
            defer { sqlite3_finalize(agent) }
            Self.bind(agent, 1, destinations.gatewayStableID)
            Self.bind(agent, 2, destinations.homeSessionKey)
            Self.bind(agent, 3, destinations.agentID)
            Self.bind(agent, 4, destinations.agentName)
            if let avatar = destinations.agentAvatar {
                _ = avatar.withUnsafeBytes { bytes in
                    sqlite3_bind_blob(agent, 5, bytes.baseAddress, Int32(bytes.count), sqliteTransient)
                }
            } else {
                sqlite3_bind_null(agent, 5)
            }
            Self.bind(agent, 6, destinations.agentBadge)
            guard sqlite3_step(agent) == SQLITE_DONE else {
                throw StoreError(description: String(cString: sqlite3_errmsg(db)))
            }
            let session = try self.prepare(db, """
            INSERT INTO share_sessions(position, session_key, title, updated_at) VALUES (?, ?, ?, ?)
            """)
            defer { sqlite3_finalize(session) }
            for (position, row) in destinations.sessions.enumerated() {
                sqlite3_reset(session)
                sqlite3_bind_int64(session, 1, Int64(position))
                Self.bind(session, 2, row.sessionKey)
                Self.bind(session, 3, row.title)
                if let updatedAt = row.updatedAtMs {
                    sqlite3_bind_double(session, 4, updatedAt)
                } else {
                    sqlite3_bind_null(session, 4)
                }
                guard sqlite3_step(session) == SQLITE_DONE else {
                    throw StoreError(description: String(cString: sqlite3_errmsg(db)))
                }
            }
            try self.exec(db, "COMMIT")
        } catch {
            try? self.exec(db, "ROLLBACK")
            throw error
        }
    }

    private func removeAll() throws {
        guard FileManager.default.fileExists(atPath: self.fileURL.path) else { return }
        let db = try self.open(readOnly: false)
        defer { sqlite3_close(db) }
        try self.ensureSchema(db)
        try self.exec(db, "DELETE FROM share_agent; DELETE FROM share_sessions;")
    }

    private func read(gatewayStableID: String?) throws -> ShareRecentDestinations? {
        guard let db = try self.open(readOnly: true) else { return nil }
        defer { sqlite3_close(db) }
        let agent = try self.prepare(db, """
        SELECT gateway_id, home_session_key, agent_id, agent_name, agent_avatar, agent_badge
        FROM share_agent WHERE id = 1
        """)
        defer { sqlite3_finalize(agent) }
        guard sqlite3_step(agent) == SQLITE_ROW else { return nil }
        let savedGatewayID = Self.text(agent, 0)
        guard savedGatewayID == gatewayStableID else { return nil }
        let avatar: Data? = {
            guard let bytes = sqlite3_column_blob(agent, 4) else { return nil }
            return Data(bytes: bytes, count: Int(sqlite3_column_bytes(agent, 4)))
        }()
        let rows = try self.prepare(db, "SELECT session_key, title, updated_at FROM share_sessions ORDER BY position")
        defer { sqlite3_finalize(rows) }
        var sessions: [ShareRecentSession] = []
        while sqlite3_step(rows) == SQLITE_ROW {
            guard let key = Self.text(rows, 0), let title = Self.text(rows, 1) else { continue }
            let updatedAt = sqlite3_column_type(rows, 2) == SQLITE_NULL ? nil : sqlite3_column_double(rows, 2)
            sessions.append(ShareRecentSession(sessionKey: key, title: title, updatedAtMs: updatedAt))
        }
        return ShareRecentDestinations(
            gatewayStableID: savedGatewayID,
            homeSessionKey: Self.text(agent, 1),
            agentID: Self.text(agent, 2),
            agentName: Self.text(agent, 3),
            agentAvatar: avatar,
            agentBadge: Self.text(agent, 5),
            sessions: sessions)
    }

    private static func bind(_ statement: OpaquePointer?, _ index: Int32, _ value: String?) {
        if let value {
            sqlite3_bind_text(statement, index, value, -1, sqliteTransient)
        } else {
            sqlite3_bind_null(statement, index)
        }
    }

    private static func text(_ statement: OpaquePointer?, _ index: Int32) -> String? {
        guard let pointer = sqlite3_column_text(statement, index) else { return nil }
        return String(cString: pointer)
    }
}
