import CryptoKit
import Foundation
import GRDB
import OSLog

private let databaseLogger = Logger(subsystem: "ai.openclaw", category: "OpenClawClientDatabases")

private struct GatewayCacheFormatMismatch: Error {}

private enum GatewayRemovalPhase: Int {
    case finalized = 0
    case staged = 1
    case committing = 2
    case scrubbing = 3
}

private struct RegisteredGatewayIDs {
    private let exactIDs: Set<Data>

    init(_ gatewayIDs: [String]) {
        self.exactIDs = Set(gatewayIDs.map { Data($0.utf8) })
    }

    func contains(_ gatewayID: String) -> Bool {
        self.exactIDs.contains(Data(gatewayID.utf8))
    }
}

/// Installation-wide storage for every paired gateway.
///
/// Gateway-derived snapshots and client-owned work deliberately live in
/// separate files. The cache may be rebuilt at any time; client state uses
/// forward migrations and is never erased as a cache-repair strategy.
public final class OpenClawClientDatabases: @unchecked Sendable {
    public static let gatewayCacheFilename = "gateway-cache.sqlite"
    public static let clientStateFilename = "client-state.sqlite"
    static let gatewayCacheFormatVersion = 1

    private enum HistoryPageQueueState {
        case unopened
        case open(DatabaseQueue)
        case unavailable
        case closed
    }

    public let directoryURL: URL
    let cacheQueue: DatabaseQueue
    let cacheDecoder = JSONDecoder()
    let decodedTranscriptMessages = DecodedTranscriptMessages()
    public let mediaCache: OpenClawChatMediaCache?
    private let historyPageQueueState = OSAllocatedUnfairLock<HistoryPageQueueState>(initialState: .unopened)
    let stateQueue: DatabaseQueue

    private var historyPageCacheURL: URL {
        self.directoryURL.appendingPathComponent(Self.historyPageCacheFilename, isDirectory: false)
    }

    private enum HistoryPageLookup {
        case absent
        case open(DatabaseQueue)
        case unavailable
    }

    private func resolveHistoryPageQueue(createIfAbsent: Bool) -> HistoryPageLookup {
        self.historyPageQueueState.withLock { state in
            switch state {
            case let .open(queue):
                return .open(queue)
            case .unavailable, .closed:
                return .unavailable
            case .unopened:
                if !createIfAbsent, !FileManager.default.fileExists(atPath: self.historyPageCacheURL.path) {
                    return .absent
                }
                do {
                    let queue = try Self.openHistoryPageCache(at: self.historyPageCacheURL)
                    state = .open(queue)
                    return .open(queue)
                } catch {
                    state = .unavailable
                    databaseLogger.error("history page cache unavailable")
                    return .unavailable
                }
            }
        }
    }

    var historyPageQueue: DatabaseQueue? {
        if case let .open(queue) = self.resolveHistoryPageQueue(createIfAbsent: true) { return queue }
        return nil
    }

    var existingHistoryPageQueue: DatabaseQueue? {
        if case let .open(queue) = self.resolveHistoryPageQueue(createIfAbsent: false) { return queue }
        return nil
    }

    let outboxChangeHub = OutboxChangeHub()
    let composerDraftWrites = ComposerDraftWriteChain()
    public let watchMessages: OpenClawWatchMessageJournal
    private let legacyDirectoryURLs: [URL]
    private let unreadLegacyDatabase = OSAllocatedUnfairLock(initialState: false)
    public var hasUnreadLegacyDatabase: Bool {
        self.unreadLegacyDatabase.withLock { $0 }
    }

    private let unfinishedGatewayRemovals = OSAllocatedUnfairLock(initialState: false)
    public var hasUnfinishedGatewayRemovals: Bool {
        self.unfinishedGatewayRemovals.withLock { $0 }
    }

    private let requestWatchImportIfNeeded: @Sendable () -> Bool

    public init(
        directoryURL: URL,
        mediaCacheDirectoryURL: URL? = nil,
        legacyDirectoryURLs: [URL] = [],
        registeredGatewayIDs: [String]? = nil,
        isWatchAdmissionPaused: @escaping @Sendable (String) -> Bool = { _ in false },
        requestWatchImportIfNeeded: @escaping @Sendable () -> Bool = { false }) throws
    {
        self.directoryURL = directoryURL
        self.mediaCache = mediaCacheDirectoryURL.map(OpenClawChatMediaCache.init(directoryURL:))
        self.legacyDirectoryURLs = legacyDirectoryURLs
        self.requestWatchImportIfNeeded = requestWatchImportIfNeeded
        try FileManager.default.createDirectory(at: directoryURL, withIntermediateDirectories: true)

        let stateURL = directoryURL.appendingPathComponent(Self.clientStateFilename, isDirectory: false)
        self.stateQueue = try Self.openStateDatabase(at: stateURL)
        self.watchMessages = OpenClawWatchMessageJournal(
            queue: self.stateQueue,
            isAdmissionPaused: isWatchAdmissionPaused)
        self.cacheQueue = try Self.openRepairableCacheDatabase(
            at: directoryURL.appendingPathComponent(Self.gatewayCacheFilename, isDirectory: false))
        self.cacheQueue.add(transactionObserver: self.decodedTranscriptMessages)
        let exactRegisteredGatewayIDs = registeredGatewayIDs.map(RegisteredGatewayIDs.init)
        self.resolvePendingGatewayRemovals(registeredGatewayIDs: exactRegisteredGatewayIDs)
        importLegacyDatabases(registeredGatewayIDs: exactRegisteredGatewayIDs)
    }

    public struct GatewayCacheUsage: Sendable {
        public let bytes: Int64
        public let conversations: Int
        public let hasCachedData: Bool
    }

    public func gatewayCacheUsage() async throws -> GatewayCacheUsage {
        let hasHistoryPages = try await self.existingHistoryPageQueue?.read { db in
            try Bool.fetchOne(db, sql: "SELECT EXISTS (SELECT 1 FROM history_pages)") ?? false
        }
        return try await self.cacheQueue.read { db in
            try self.gatewayCacheUsage(in: db, hasHistoryPages: hasHistoryPages ?? false)
        }
    }

    public func clearGatewayCache() async throws -> GatewayCacheUsage {
        let openHistoryPageQueue: DatabaseQueue? = try self.historyPageQueueState.withLock { state in
            switch state {
            case let .open(queue):
                return queue
            case .closed:
                return nil
            case .unopened, .unavailable:
                try Self.removeDatabaseFilesChecked(at: self.historyPageCacheURL)
                state = .unopened
                return nil
            }
        }
        if let openHistoryPageQueue {
            try await openHistoryPageQueue.writeWithoutTransaction { db in
                try db.execute(sql: "DELETE FROM history_pages")
                do {
                    try db.execute(sql: "VACUUM")
                } catch {
                    databaseLogger.warning("could not compact the cleared history page cache")
                }
            }
        }
        return try await self.cacheQueue.writeWithoutTransaction { db in
            try db.inTransaction {
                // The two child tables cascade from these roster/transcript owners.
                try db.execute(sql: """
                DELETE FROM cached_sessions;
                DELETE FROM cached_session_rosters;
                DELETE FROM cached_transcripts;
                DELETE FROM cached_agent_identities;
                DELETE FROM cached_settings_accounts;
                """)
                return .commit
            }
            self.decodedTranscriptMessages.entries.removeAllObjects()
            // Deletion committed even if a full disk prevents compaction.
            do {
                try db.execute(sql: "VACUUM")
            } catch {
                databaseLogger.warning("could not compact the cleared gateway cache")
            }
            _ = try db.checkpoint(.truncate)
            return try self.gatewayCacheUsage(in: db, hasHistoryPages: false)
        }
    }

    private func gatewayCacheUsage(in db: Database, hasHistoryPages: Bool) throws -> GatewayCacheUsage {
        let conversations = try Int.fetchOne(db, sql: "SELECT COUNT(*) FROM cached_transcripts") ?? 0
        let hasSessionList = try Bool.fetchOne(db, sql: """
        SELECT EXISTS (SELECT 1 FROM cached_sessions)
            OR EXISTS (SELECT 1 FROM cached_agent_sessions)
            OR EXISTS (SELECT 1 FROM cached_session_rosters WHERE sidebar_json IS NOT NULL)
            OR EXISTS (SELECT 1 FROM cached_settings_accounts)
        """) ?? false
        let filename = Self.gatewayCacheFilename
        let files = [filename, filename + "-wal", filename + "-shm", Self.historyPageCacheFilename]
        let bytes = try files.reduce(into: Int64(0)) { total, name in
            let url = self.directoryURL.appendingPathComponent(name, isDirectory: false)
            guard FileManager.default.fileExists(atPath: url.path) else { return }
            let values = try url.resourceValues(forKeys: [.fileAllocatedSizeKey, .fileSizeKey])
            total += Int64(values.fileAllocatedSize ?? values.fileSize ?? 0)
        }
        return GatewayCacheUsage(
            bytes: bytes,
            conversations: conversations,
            hasCachedData: hasSessionList || conversations > 0 || hasHistoryPages)
    }

    public func store(gatewayID: String) -> OpenClawChatSQLiteTranscriptCache {
        OpenClawChatSQLiteTranscriptCache(databases: self, gatewayID: gatewayID)
    }

    /// Retries one-time import and forgotten-gateway cleanup. iOS calls this
    /// again on foreground because old complete-protection files may have been
    /// unreadable during a locked background launch.
    public func retryLegacyImport(registeredGatewayIDs: [String]? = nil) {
        importLegacyDatabases(
            registeredGatewayIDs: registeredGatewayIDs.map(RegisteredGatewayIDs.init))
    }

    public func loadSessionRoutingIdentity(
        gatewayID: String) -> OpenClawChatSessionRoutingIdentity?
    {
        do {
            return try self.stateQueue.read { db in
                guard let row = try Row.fetchOne(
                    db,
                    sql: """
                    SELECT scope, main_session_key, default_agent_id
                    FROM gateway_routing_identity WHERE gateway_id = ?
                    """,
                    arguments: [gatewayID])
                else { return nil }
                return OpenClawChatSessionRoutingIdentity(
                    scope: row["scope"],
                    mainSessionKey: row["main_session_key"],
                    defaultAgentID: row["default_agent_id"])
            }
        } catch {
            databaseLogger.error("client state routing read failed: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    /// Removes one forgotten gateway without disturbing the other gateways in
    /// either installation-wide database.
    public func removeGatewayData(gatewayID: String) throws {
        try self.stageGatewayRemoval(gatewayID: gatewayID)
        try self.commitGatewayRemoval(gatewayID: gatewayID)
    }

    /// Stages the cross-owner Forget before pairing metadata is removed.
    public func stageGatewayRemoval(gatewayID: String) throws {
        let gatewayHash = Self.gatewayIdentityHash(gatewayID)
        let existingPhase = try self.gatewayRemovalPhase(gatewayHash: gatewayHash)
        if existingPhase == GatewayRemovalPhase.committing.rawValue {
            try self.commitGatewayRemoval(gatewayID: gatewayID)
        } else if existingPhase == GatewayRemovalPhase.scrubbing.rawValue {
            try self.finishGatewayRemovalScrub(gatewayHash: gatewayHash)
        }
        try self.rejectPreservedSharedLegacyDatabase()
        try self.stateQueue.write { db in
            try Self.stageGatewayRemoval(db, gatewayID: gatewayID, gatewayHash: gatewayHash)
        }
    }

    private static func stageGatewayRemoval(_ db: Database, gatewayID: String, gatewayHash: String) throws {
        try db.execute(
            sql: """
            INSERT INTO forgotten_gateways(
                gateway_hash, gateway_id, forgotten_at, cleanup_phase, restore_finalized
            ) VALUES (?, ?, ?, ?, 0)
            ON CONFLICT(gateway_hash) DO UPDATE SET
                gateway_id = excluded.gateway_id,
                forgotten_at = CASE
                    WHEN forgotten_gateways.cleanup_phase = 0
                        THEN forgotten_gateways.forgotten_at
                    ELSE excluded.forgotten_at
                END,
                cleanup_phase = excluded.cleanup_phase,
                restore_finalized = CASE
                    WHEN forgotten_gateways.cleanup_phase = 0 THEN 1
                    ELSE forgotten_gateways.restore_finalized
                END
            WHERE forgotten_gateways.cleanup_phase NOT IN (2, 3)
            """,
            arguments: [
                gatewayHash,
                gatewayID,
                Date().timeIntervalSince1970,
                GatewayRemovalPhase.staged.rawValue,
            ])
    }

    public func commitGatewayRemoval(
        gatewayID: String,
        replacingPairing: Bool = false,
        onClientStateErased: (String) -> Void = { _ in }) throws
    {
        let gatewayHash = Self.gatewayIdentityHash(gatewayID)
        if replacingPairing { try self.rejectPreservedSharedLegacyDatabase() }
        let existingPhase = try self.gatewayRemovalPhase(gatewayHash: gatewayHash)
        if existingPhase == GatewayRemovalPhase.scrubbing.rawValue {
            try self.finishGatewayRemovalScrub(gatewayHash: gatewayHash)
            if !replacingPairing { return }
        }
        // Mark the irreversible phase in the same transaction that deletes
        // client state. Recovery must finish this phase even if pairing was
        // preserved (for example, a cache-only purge).
        try self.stateQueue.write { db in
            if replacingPairing {
                try Self.stageGatewayRemoval(db, gatewayID: gatewayID, gatewayHash: gatewayHash)
            }
            guard let phase = try Int.fetchOne(
                db,
                sql: """
                SELECT cleanup_phase FROM forgotten_gateways
                WHERE gateway_hash = ? AND gateway_id = ?
                """,
                arguments: [gatewayHash, gatewayID]),
                phase == GatewayRemovalPhase.staged.rawValue ||
                phase == GatewayRemovalPhase.committing.rawValue
            else {
                throw DatabaseError(message: "gateway removal was not staged")
            }
            if phase == GatewayRemovalPhase.staged.rawValue {
                guard !self.requestWatchImportIfNeeded()
                else { throw DatabaseError(message: "Older Watch messages need importing.") }
                let preserved: [String] = if replacingPairing {
                    try String.fetchAll(
                        db,
                        sql: """
                        UPDATE watch_message_journal SET gateway_id = NULL WHERE gateway_id = ?
                          AND (kind = 'legacyOriginal' OR kind GLOB 'legacyReservation:*')
                        RETURNING command_id
                        """,
                        arguments: [gatewayID])
                } else {
                    []
                }
                try db.execute(
                    sql: """
                    UPDATE forgotten_gateways SET cleanup_phase = ?
                    WHERE gateway_hash = ? AND gateway_id = ? AND cleanup_phase = ?
                    """,
                    arguments: [
                        GatewayRemovalPhase.committing.rawValue,
                        gatewayHash,
                        gatewayID,
                        GatewayRemovalPhase.staged.rawValue,
                    ])
                for id in preserved {
                    try db.execute(
                        sql: "UPDATE watch_message_journal SET gateway_id = ? WHERE command_id = ?",
                        arguments: [gatewayID, id])
                }
            }
            try db.execute(sql: "DELETE FROM outbox_commands WHERE gateway_id = ?", arguments: [gatewayID])
            try db.execute(sql: "DELETE FROM composer_drafts WHERE gateway_id = ?", arguments: [gatewayID])
            try db.execute(sql: "DELETE FROM outbox_branch_scopes WHERE gateway_id = ?", arguments: [gatewayID])
            try db.execute(
                sql: "DELETE FROM gateway_routing_identity WHERE gateway_id = ?",
                arguments: [gatewayID])
        }
        onClientStateErased(gatewayID)
        try self.cacheQueue.write { db in
            try db.execute(
                sql: "DELETE FROM cached_agent_sessions WHERE gateway_id = ?",
                arguments: [gatewayID])
            try db.execute(
                sql: "DELETE FROM cached_session_rosters WHERE gateway_id = ?",
                arguments: [gatewayID])
            try db.execute(sql: "DELETE FROM cached_sessions WHERE gateway_id = ?", arguments: [gatewayID])
            try db.execute(sql: "DELETE FROM cached_transcripts WHERE gateway_id = ?", arguments: [gatewayID])
            try db.execute(
                sql: "DELETE FROM cached_agent_identities WHERE gateway_id = ?",
                arguments: [gatewayID])
            try db.execute(sql: "DELETE FROM cached_settings_accounts WHERE gateway_id = ?", arguments: [gatewayID])
        }
        try self.mediaCache?.remove(gatewayID: gatewayID)
        switch self.resolveHistoryPageQueue(createIfAbsent: false) {
        case .absent:
            break
        case let .open(historyPageQueue):
            try historyPageQueue.write { db in
                try db.execute(sql: "DELETE FROM history_pages WHERE gateway_id = ?", arguments: [gatewayID])
            }
        case .unavailable:
            if FileManager.default.fileExists(atPath: self.historyPageCacheURL.path) {
                throw DatabaseError(message: "history page cache unavailable during gateway removal")
            }
        }
        try self.removeLegacyGatewayDatabaseFiles(gatewayID: gatewayID)
        // secure_delete scrubs deleted cells; truncating both WALs removes
        // pre-delete frames while preserving every other gateway's rows.
        _ = try self.cacheQueue.writeWithoutTransaction { db in
            try db.checkpoint(.truncate)
        }
        _ = try self.stateQueue.writeWithoutTransaction { db in
            try db.checkpoint(.truncate)
        }
        try self.stateQueue.write { db in
            try db.execute(
                sql: """
                UPDATE forgotten_gateways
                SET gateway_id = NULL, cleanup_phase = 3, restore_finalized = 0
                WHERE gateway_hash = ? AND cleanup_phase = 2
                """,
                arguments: [gatewayHash])
        }
        try self.finishGatewayRemovalScrub(gatewayHash: gatewayHash)
    }

    private func gatewayRemovalPhase(gatewayHash: String) throws -> Int? {
        try self.stateQueue.read { db in
            try Int.fetchOne(
                db,
                sql: "SELECT cleanup_phase FROM forgotten_gateways WHERE gateway_hash = ?",
                arguments: [gatewayHash])
        }
    }

    /// Cancels an uncommitted forget when the registry owner could not remove
    /// the pairing. Since staging deletes no payload, the gateway stays intact.
    public func cancelGatewayRemoval(gatewayID: String) throws {
        let gatewayHash = Self.gatewayIdentityHash(gatewayID)
        try self.stateQueue.write { db in
            // A repeated forget temporarily expands a finalized hash-only
            // tombstone. Cancellation must collapse it again, not erase it.
            try db.execute(
                sql: """
                UPDATE forgotten_gateways
                SET gateway_id = NULL, cleanup_phase = 0, restore_finalized = 0
                WHERE gateway_hash = ? AND gateway_id = ?
                    AND cleanup_phase = 1 AND restore_finalized = 1
                """,
                arguments: [gatewayHash, gatewayID])
            try db.execute(
                sql: """
                DELETE FROM forgotten_gateways
                WHERE gateway_hash = ? AND gateway_id = ?
                    AND cleanup_phase = 1 AND restore_finalized = 0
                """,
                arguments: [gatewayHash, gatewayID])
        }
        _ = try self.stateQueue.writeWithoutTransaction { db in
            try db.checkpoint(.truncate)
        }
    }

    /// Resolves a crash between staging, registry removal, and commit. A still
    /// registered gateway cancels safely; an absent gateway finishes erasure.
    /// Without an authoritative registry, only irreversible commits advance;
    /// cancelable stages remain untouched.
    public func resolvePendingGatewayRemovals(
        registeredGatewayIDs: [String]? = nil,
        excludingActiveGatewayIDs: [String] = [],
        onClientStateErased: (String) -> Void = { _ in })
    {
        self.resolvePendingGatewayRemovals(
            registeredGatewayIDs: registeredGatewayIDs.map(RegisteredGatewayIDs.init),
            active: RegisteredGatewayIDs(excludingActiveGatewayIDs),
            onClientStateErased: onClientStateErased)
    }

    private func resolvePendingGatewayRemovals(
        registeredGatewayIDs: RegisteredGatewayIDs?,
        active: RegisteredGatewayIDs = RegisteredGatewayIDs([]),
        onClientStateErased: (String) -> Void = { _ in })
    {
        let pending: [Row]
        do {
            pending = try self.stateQueue.read { db in
                try Row.fetchAll(
                    db,
                    sql: """
                    SELECT gateway_hash, gateway_id, cleanup_phase FROM forgotten_gateways
                    WHERE cleanup_phase IN (1, 2, 3)
                    ORDER BY gateway_hash
                    """)
            }
        } catch {
            self.unfinishedGatewayRemovals.withLock { $0 = true }
            databaseLogger.error(
                "pending gateway removal read failed: \(error.localizedDescription, privacy: .public)")
            return
        }
        var hasUnfinished = false
        for row in pending {
            let gatewayHash: String = row["gateway_hash"]
            let gatewayID: String? = row["gateway_id"]
            let phase: Int = row["cleanup_phase"]
            if let gatewayID, active.contains(gatewayID) {
                hasUnfinished = true
                continue
            }
            do {
                if phase == GatewayRemovalPhase.scrubbing.rawValue {
                    try self.finishGatewayRemovalScrub(gatewayHash: gatewayHash)
                } else if phase == GatewayRemovalPhase.committing.rawValue, let gatewayID {
                    try self.commitGatewayRemoval(gatewayID: gatewayID, onClientStateErased: onClientStateErased)
                } else if let gatewayID, let registeredGatewayIDs {
                    if registeredGatewayIDs.contains(gatewayID) {
                        try self.cancelGatewayRemoval(gatewayID: gatewayID)
                    } else {
                        try self.commitGatewayRemoval(gatewayID: gatewayID, onClientStateErased: onClientStateErased)
                    }
                } else {
                    hasUnfinished = true
                }
            } catch {
                hasUnfinished = true
                let reason = error.localizedDescription
                databaseLogger.error(
                    "pending removal \(gatewayHash.prefix(12), privacy: .public) failed: \(reason, privacy: .public)")
            }
        }
        let stillUnfinished = hasUnfinished
        self.unfinishedGatewayRemovals.withLock { $0 = stillUnfinished }
    }

    /// Fail closed while an irreversible or cancelable removal marker still
    /// exists. Callers use this after recovery before exposing a new writable
    /// facade for the same gateway.
    public func hasPendingGatewayRemoval(gatewayID: String) -> Bool {
        do {
            let gatewayHash = Self.gatewayIdentityHash(gatewayID)
            return try self.stateQueue.read { db in
                try Int.fetchOne(
                    db,
                    sql: """
                    SELECT 1 FROM forgotten_gateways
                    WHERE gateway_hash = ? AND cleanup_phase IN (1, 2, 3)
                    """,
                    arguments: [gatewayHash]) != nil
            }
        } catch {
            let reason = error.localizedDescription
            databaseLogger.error(
                "pending gateway removal check failed: \(reason, privacy: .public)")
            return true
        }
    }

    /// A hash-only marker survives until the checkpoint that physically drops
    /// old WAL frames. If that checkpoint fails, startup can retry without
    /// retaining the raw gateway identifier.
    private func finishGatewayRemovalScrub(gatewayHash: String) throws {
        _ = try self.stateQueue.writeWithoutTransaction { db in
            try db.checkpoint(.truncate)
        }
        try self.stateQueue.write { db in
            try db.execute(
                sql: """
                UPDATE forgotten_gateways SET cleanup_phase = 0
                WHERE gateway_hash = ? AND cleanup_phase = 3
                """,
                arguments: [gatewayHash])
        }
    }

    /// Closes installation-wide handles before a full reset removes the
    /// files. Gateway-scoped deletion keeps the shared handles open.
    public func close() throws {
        self.outboxChangeHub.finish()
        try self.mediaCache?.close()
        try self.cacheQueue.close()
        self.decodedTranscriptMessages.entries.removeAllObjects()
        let openHistoryPageQueue = self.historyPageQueueState.withLock { state -> DatabaseQueue? in
            let current = state
            state = .closed
            if case let .open(queue) = current { return queue }
            return nil
        }
        try openHistoryPageQueue?.close()
        try self.stateQueue.close()
    }

    /// Startup-only removal after all store/container references have been
    /// released. Sidecars are named explicitly so WAL pages cannot survive a
    /// full onboarding reset.
    public static func removeDatabaseFiles(in directoryURL: URL) throws {
        for filename in [self.gatewayCacheFilename, self.historyPageCacheFilename, self.clientStateFilename] {
            try self.removeDatabaseFilesChecked(
                at: directoryURL.appendingPathComponent(filename, isDirectory: false))
        }
        for legacyURL in legacyDatabaseURLs(in: directoryURL) {
            try self.removeDatabaseFilesChecked(at: legacyURL)
        }
    }

    static func removeDatabaseFiles(at databaseURL: URL) {
        let fileManager = FileManager.default
        try? fileManager.removeItem(at: databaseURL)
        for suffix in ["-wal", "-shm", "-journal"] {
            try? fileManager.removeItem(at: URL(fileURLWithPath: databaseURL.path + suffix))
        }
    }

    static func legacyPerGatewayDatabaseURL(gatewayID: String, directoryURL: URL) -> URL {
        directoryURL.appendingPathComponent("\(self.gatewayIdentityHash(gatewayID)).sqlite", isDirectory: false)
    }

    static func gatewayIdentityHash(_ gatewayID: String) -> String {
        SHA256.hash(data: Data(gatewayID.utf8))
            .map { String(format: "%02x", $0) }
            .joined()
    }

    private static func removeDatabaseFilesChecked(at databaseURL: URL) throws {
        let fileManager = FileManager.default
        for url in [databaseURL] + ["-wal", "-shm", "-journal"].map({ suffix in
            URL(fileURLWithPath: databaseURL.path + suffix)
        }) where fileManager.fileExists(atPath: url.path) {
            try fileManager.removeItem(at: url)
        }
    }

    private func removeLegacyGatewayDatabaseFiles(gatewayID: String) throws {
        let directories = Set([directoryURL] + self.legacyDirectoryURLs)
        for directoryURL in directories {
            try Self.removeDatabaseFilesChecked(at: Self.legacyPerGatewayDatabaseURL(
                gatewayID: gatewayID,
                directoryURL: directoryURL))
        }
    }

    private func rejectPreservedSharedLegacyDatabase() throws {
        let directories = Set([directoryURL] + self.legacyDirectoryURLs)
        guard directories.contains(where: { directoryURL in
            FileManager.default.fileExists(
                atPath: directoryURL.appendingPathComponent("chat-cache.sqlite").path)
        }) else { return }
        // A shared legacy file may contain several gateways. If startup could
        // not import it, targeted erasure cannot be proven without data loss.
        throw DatabaseError(message: "shared legacy database blocks targeted gateway removal")
    }
}

extension OpenClawClientDatabases {
    // MARK: - Schema ownership

    private static func configuration(label: String) -> Configuration {
        var configuration = Configuration()
        configuration.label = label
        // Use the platform app-container default so background cache/outbox
        // work is not coupled to iOS protected-data availability.
        configuration.busyMode = .timeout(5)
        configuration.prepareDatabase { db in
            // DatabaseQueue owns a single connection and does not need GRDB's
            // DatabasePool WAL bootstrap savepoint on every cold open.
            let journalMode = try String.fetchOne(db, sql: "PRAGMA journal_mode")
            if journalMode?.lowercased() != "wal" {
                let updated = try String.fetchOne(db, sql: "PRAGMA journal_mode = WAL")
                guard updated?.lowercased() == "wal" else {
                    throw DatabaseError(message: "could not activate WAL mode")
                }
            }
            try db.execute(sql: "PRAGMA synchronous = NORMAL")
            try db.execute(sql: "PRAGMA secure_delete = ON")
        }
        return configuration
    }

    private static func openStateDatabase(at url: URL) throws -> DatabaseQueue {
        let queue = try DatabaseQueue(
            path: url.path,
            configuration: self.configuration(label: "OpenClaw.client-state"))
        var migrator = DatabaseMigrator()
        self.registerClientStateMigrationsV1ThroughV5(&migrator)
        self.registerClientStateMigrationsV6ThroughV8(&migrator)
        self.registerWatchMessageJournalMigration(&migrator)
        self.registerOutboxQueueModeMigration(&migrator)
        self.registerComposerDraftsMigration(&migrator)
        self.registerOutboxReplyMigration(&migrator)
        self.registerOutboxNewChatMigration(&migrator)
        if try !queue.read({ try migrator.hasCompletedMigrations($0) }) {
            try migrator.migrate(queue)
        }
        return queue
    }

    private static func openRepairableCacheDatabase(at url: URL) throws -> DatabaseQueue {
        func openCache() throws -> DatabaseQueue {
            let queue = try DatabaseQueue(
                path: url.path,
                configuration: self.configuration(label: "OpenClaw.gateway-cache"))
            try self.prepareCacheSchema(queue)
            return queue
        }
        do {
            return try openCache()
        } catch {
            // This file contains gateway snapshots only. A format mismatch or
            // corruption is repaired by rebuilding, never by migrating rows.
            self.removeDatabaseFiles(at: url)
            return try openCache()
        }
    }

    private struct CacheSchemaObject {
        let type: String
        let name: String
        let sql: String
    }

    private struct CacheAdditiveColumn {
        let table: String
        let name: String
        let definition: String
    }

    private static let cacheSchemaObjects: [CacheSchemaObject] = [
        CacheSchemaObject(
            type: "table",
            name: "cache_metadata",
            sql: """
            CREATE TABLE IF NOT EXISTS cache_metadata(
                id INTEGER NOT NULL PRIMARY KEY CHECK(id = 1),
                format_version INTEGER NOT NULL
            )
            """),
        CacheSchemaObject(
            type: "table",
            name: "cached_settings_accounts",
            sql: """
            CREATE TABLE IF NOT EXISTS cached_settings_accounts(
                gateway_id TEXT PRIMARY KEY NOT NULL,
                credential_binding TEXT NOT NULL,
                profile_id TEXT NOT NULL,
                name TEXT NOT NULL,
                detail TEXT,
                avatar_revision INTEGER,
                avatar BLOB
            )
            """),
        CacheSchemaObject(
            type: "table",
            name: "cached_sessions",
            sql: """
            CREATE TABLE IF NOT EXISTS cached_sessions(
                gateway_id TEXT NOT NULL,
                session_key TEXT NOT NULL,
                position INTEGER NOT NULL,
                updated_at REAL NOT NULL,
                payload_json TEXT NOT NULL,
                PRIMARY KEY(gateway_id, session_key)
            )
            """),
        CacheSchemaObject(
            type: "index",
            name: "cached_sessions_order",
            sql: """
            CREATE INDEX IF NOT EXISTS cached_sessions_order
                ON cached_sessions(gateway_id, position)
            """),
        CacheSchemaObject(
            type: "table",
            name: "cached_transcripts",
            sql: """
            CREATE TABLE IF NOT EXISTS cached_transcripts(
                gateway_id TEXT NOT NULL,
                session_key TEXT NOT NULL,
                agent_id TEXT NOT NULL,
                updated_at REAL NOT NULL,
                PRIMARY KEY(gateway_id, session_key, agent_id)
            )
            """),
        CacheSchemaObject(
            type: "index",
            name: "cached_transcripts_recency",
            sql: """
            CREATE INDEX IF NOT EXISTS cached_transcripts_recency
                ON cached_transcripts(gateway_id, updated_at DESC)
            """),
        CacheSchemaObject(
            type: "table",
            name: "cached_messages",
            sql: """
            CREATE TABLE IF NOT EXISTS cached_messages(
                gateway_id TEXT NOT NULL,
                session_key TEXT NOT NULL,
                agent_id TEXT NOT NULL,
                position INTEGER NOT NULL,
                timestamp_ms REAL,
                idempotency_key TEXT,
                payload_json TEXT NOT NULL,
                PRIMARY KEY(gateway_id, session_key, agent_id, position),
                FOREIGN KEY(gateway_id, session_key, agent_id)
                    REFERENCES cached_transcripts(gateway_id, session_key, agent_id)
                    ON DELETE CASCADE
            )
            """),
        CacheSchemaObject(
            type: "table",
            name: "cached_session_rosters",
            sql: """
            CREATE TABLE IF NOT EXISTS cached_session_rosters(
                gateway_id TEXT NOT NULL,
                agent_id TEXT NOT NULL,
                last_used_at REAL NOT NULL,
                PRIMARY KEY(gateway_id, agent_id)
            )
            """),
        CacheSchemaObject(
            type: "table",
            name: "cached_agent_sessions",
            sql: """
            CREATE TABLE IF NOT EXISTS cached_agent_sessions(
                gateway_id TEXT NOT NULL,
                agent_id TEXT NOT NULL,
                session_key TEXT NOT NULL,
                position INTEGER NOT NULL,
                updated_at REAL NOT NULL,
                payload_json TEXT NOT NULL,
                PRIMARY KEY(gateway_id, agent_id, session_key),
                FOREIGN KEY(gateway_id, agent_id)
                    REFERENCES cached_session_rosters(gateway_id, agent_id)
                    ON DELETE CASCADE
            )
            """),
        CacheSchemaObject(
            type: "index",
            name: "cached_agent_sessions_order",
            sql: """
            CREATE INDEX IF NOT EXISTS cached_agent_sessions_order
                ON cached_agent_sessions(gateway_id, agent_id, position)
            """),
        CacheSchemaObject(
            type: "table",
            name: "cached_agent_identities",
            sql: """
            CREATE TABLE IF NOT EXISTS cached_agent_identities(
                gateway_id TEXT NOT NULL,
                agent_id TEXT NOT NULL,
                position INTEGER NOT NULL,
                payload_json TEXT NOT NULL,
                avatar BLOB,
                PRIMARY KEY(gateway_id, agent_id)
            )
            """),
    ]

    private static let cacheAdditiveColumns: [CacheAdditiveColumn] = [
        CacheAdditiveColumn(table: "cached_session_rosters", name: "sidebar_json", definition: "TEXT"),
    ]

    private static let cacheSchemaTriggers: [CacheSchemaObject] = [
        // Older clients update last_used_at before replacing the rows. Invalidate their confirmation
        // in the same transaction, including when they replace the roster with an empty list.
        CacheSchemaObject(
            type: "trigger",
            name: "invalidate_sidebar_roster_on_replace",
            sql: """
            CREATE TRIGGER IF NOT EXISTS invalidate_sidebar_roster_on_replace
            AFTER UPDATE OF last_used_at ON cached_session_rosters
            WHEN OLD.sidebar_json IS NOT NULL
            BEGIN
                UPDATE cached_session_rosters SET sidebar_json = NULL
                WHERE gateway_id = NEW.gateway_id AND agent_id = NEW.agent_id;
            END
            """),
    ]

    private static let expectedCacheSchemaObjects: Set<String> = Set(
        (cacheSchemaObjects + cacheSchemaTriggers).map { "\($0.type):\($0.name)" })

    private static func hasCurrentCacheSchema(_ db: Database) throws -> Bool {
        let objects = try Set(Row.fetchAll(
            db,
            sql: "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index', 'trigger')")
            .compactMap { row -> String? in
                guard let type: String = row["type"], let name: String = row["name"] else { return nil }
                return "\(type):\(name)"
            })
        guard self.expectedCacheSchemaObjects.isSubset(of: objects) else { return false }
        guard try Int.fetchOne(db, sql: "SELECT format_version FROM cache_metadata WHERE id = 1")
            == self.gatewayCacheFormatVersion
        else { return false }
        for column in self.cacheAdditiveColumns {
            guard try db.columns(in: column.table).contains(where: { $0.name == column.name }) else {
                return false
            }
        }
        return true
    }

    private static func prepareCacheSchema(_ queue: DatabaseQueue) throws {
        if try queue.read({ try Self.hasCurrentCacheSchema($0) }) {
            return
        }
        try queue.write { db in
            let currentVersion: Int? = if try db.tableExists("cache_metadata") {
                try Int.fetchOne(db, sql: "SELECT format_version FROM cache_metadata WHERE id = 1")
            } else {
                nil
            }
            if let currentVersion, currentVersion != self.gatewayCacheFormatVersion {
                throw GatewayCacheFormatMismatch()
            }
            if currentVersion == nil,
               try db.tableExists("cached_sessions") ||
               db.tableExists("cached_transcripts") ||
               db.tableExists("cached_messages")
            {
                throw GatewayCacheFormatMismatch()
            }
            for object in self.cacheSchemaObjects {
                try db.execute(sql: object.sql)
            }
            try db.execute(
                sql: "INSERT OR REPLACE INTO cache_metadata(id, format_version) VALUES (1, ?)",
                arguments: [self.gatewayCacheFormatVersion])
            for column in self.cacheAdditiveColumns {
                if try !db.columns(in: column.table).contains(where: { $0.name == column.name }) {
                    try db.execute(
                        sql: "ALTER TABLE \(column.table) ADD COLUMN \(column.name) \(column.definition)")
                }
            }
            for trigger in self.cacheSchemaTriggers {
                try db.execute(sql: trigger.sql)
            }
        }
    }
}

extension OpenClawClientDatabases {
    // MARK: - One-time legacy import

    private struct LegacySnapshot {
        var commands: [LegacyCommand]
        var routingIdentities: [LegacyRoutingIdentity]
    }

    private struct LegacyCommand {
        var gatewayID: String
        var id: String
        var sessionKey: String
        var deliverySessionKey: String
        var routingContract: String
        var agentID: String
        var text: String
        var attachments: [OpenClawChatOutboxAttachment]
        var thinking: String
        var createdAt: Double
        var status: String
        var retryCount: Int
        var lastError: String
    }

    private struct LegacyRoutingIdentity {
        var gatewayID: String
        var scope: String
        var mainSessionKey: String
        var defaultAgentID: String
        var updatedAt: Double
    }

    private func importLegacyDatabases(registeredGatewayIDs: RegisteredGatewayIDs?) {
        let directories = [directoryURL] + self.legacyDirectoryURLs
        let legacyURLs = Set(directories.flatMap(Self.legacyDatabaseURLs(in:)))
        for legacyURL in legacyURLs.sorted(by: { $0.path < $1.path }) {
            do {
                guard let snapshot = try Self.readLegacySnapshot(at: legacyURL) else { continue }
                let legacyGatewayIDs = Set(
                    snapshot.commands.map(\.gatewayID) + snapshot.routingIdentities.map(\.gatewayID))
                let ownedSnapshot: LegacySnapshot = if let registeredGatewayIDs {
                    LegacySnapshot(
                        commands: snapshot.commands.filter {
                            registeredGatewayIDs.contains($0.gatewayID)
                        },
                        routingIdentities: snapshot.routingIdentities.filter {
                            registeredGatewayIDs.contains($0.gatewayID)
                        })
                } else {
                    snapshot
                }
                try self.writeLegacySnapshot(ownedSnapshot)
                // Preserve bytes for unregistered gateways rather than
                // importing or destroying state whose ownership is unknown.
                let forgottenGatewayHashes = try self.stateQueue.read(Self.forgottenGatewayHashesForLegacyImport)
                let allLegacyGatewaysAccountedFor = legacyGatewayIDs.allSatisfy { gatewayID in
                    registeredGatewayIDs?.contains(gatewayID) == true ||
                        forgottenGatewayHashes.contains(Self.gatewayIdentityHash(gatewayID))
                }
                if registeredGatewayIDs == nil || allLegacyGatewaysAccountedFor {
                    Self.removeDatabaseFiles(at: legacyURL)
                }
            } catch {
                self.unreadLegacyDatabase.withLock { $0 = true }
                // The new stores remain usable, but unknown/corrupt durable
                // bytes stay untouched for a future compatible importer.
                let filename = legacyURL.lastPathComponent
                let reason = error.localizedDescription
                databaseLogger.error(
                    "legacy import failed: \(filename, privacy: .public): \(reason, privacy: .public)")
            }
        }
    }

    private static func legacyDatabaseURLs(in directoryURL: URL) -> [URL] {
        guard let urls = try? FileManager.default.contentsOfDirectory(
            at: directoryURL,
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles])
        else { return [] }
        return urls.filter { url in
            let name = url.lastPathComponent
            guard name.hasSuffix(".sqlite"),
                  name != self.gatewayCacheFilename,
                  name != self.clientStateFilename
            else { return false }
            if name == "chat-cache.sqlite" {
                return true
            }
            let stem = String(name.dropLast(".sqlite".count))
            return stem.count == 64 && stem.allSatisfy(\.isHexDigit)
        }.sorted { $0.lastPathComponent < $1.lastPathComponent }
    }

    private static func readLegacySnapshot(at url: URL) throws -> LegacySnapshot? {
        var configuration = Configuration()
        configuration.label = "OpenClaw.legacy-chat-import"
        configuration.readonly = true
        configuration.busyMode = .timeout(5)
        let queue = try DatabaseQueue(path: url.path, configuration: configuration)
        return try queue.read { db in
            let version = try Int.fetchOne(db, sql: "PRAGMA user_version") ?? 0
            guard (1...6).contains(version) else { return nil }

            var snapshot = LegacySnapshot(commands: [], routingIdentities: [])
            if try db.tableExists("outbox_commands") {
                let columns = try Set(db.columns(in: "outbox_commands").map(\.name))
                func expression(_ name: String, fallback: String) -> String {
                    columns.contains(name) ? name : fallback
                }
                let rows = try Row.fetchAll(db, sql: """
                SELECT client_uuid, gateway_id, session_key,
                       \(expression("delivery_session_key", fallback: "''")) AS delivery_session_key,
                       \(expression("routing_contract", fallback: "''")) AS routing_contract,
                       \(expression("agent_id", fallback: "''")) AS agent_id,
                       text,
                       \(expression("attachments", fallback: "'[]'")) AS attachments,
                       thinking, created_at, status, retry_count, last_error
                FROM outbox_commands ORDER BY created_at, id
                """)
                for row in rows {
                    let attachmentsJSON: String = row["attachments"]
                    let attachments = try JSONDecoder().decode(
                        [OpenClawChatOutboxAttachment].self,
                        from: Data(attachmentsJSON.utf8))
                    let originalStatus: String = row["status"]
                    guard OpenClawChatOutboxCommand.Status(rawValue: originalStatus) != nil else {
                        throw DatabaseError(message: "unknown legacy outbox status")
                    }
                    let routingContract: String = row["routing_contract"]
                    let originalError: String = row["last_error"]
                    let lacksVerifiedTarget = routingContract.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    let status = lacksVerifiedTarget ? OpenClawChatOutboxCommand.Status.failed.rawValue : originalStatus
                    let lastError: String = if lacksVerifiedTarget {
                        if originalStatus == OpenClawChatOutboxCommand.Status.sending.rawValue ||
                            originalStatus == OpenClawChatOutboxCommand.Status.awaitingConfirmation.rawValue ||
                            originalError == OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError
                        {
                            OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError
                        } else {
                            OpenClawChatSQLiteTranscriptCache.outboxUnknownTargetError
                        }
                    } else {
                        originalError
                    }
                    snapshot.commands.append(LegacyCommand(
                        gatewayID: row["gateway_id"],
                        id: row["client_uuid"],
                        sessionKey: row["session_key"],
                        deliverySessionKey: lacksVerifiedTarget ? "" : row["delivery_session_key"],
                        routingContract: lacksVerifiedTarget ? "" : routingContract,
                        agentID: lacksVerifiedTarget ? "" : row["agent_id"],
                        text: row["text"],
                        attachments: attachments,
                        thinking: row["thinking"],
                        createdAt: row["created_at"],
                        status: status,
                        retryCount: row["retry_count"],
                        lastError: lastError))
                }
            }
            if try db.tableExists("gateway_routing_identity") {
                let rows = try Row.fetchAll(db, sql: """
                SELECT gateway_id, scope, main_session_key, default_agent_id, updated_at
                FROM gateway_routing_identity
                """)
                snapshot.routingIdentities = rows.map { row in
                    LegacyRoutingIdentity(
                        gatewayID: row["gateway_id"],
                        scope: row["scope"],
                        mainSessionKey: row["main_session_key"],
                        defaultAgentID: row["default_agent_id"],
                        updatedAt: row["updated_at"])
                }
            }
            return snapshot
        }
    }

    private func writeLegacySnapshot(_ snapshot: LegacySnapshot) throws {
        try self.stateQueue.write { db in
            let forgottenGatewayHashes = try Self.forgottenGatewayHashesForLegacyImport(db)
            for identity in snapshot.routingIdentities
                where !forgottenGatewayHashes.contains(Self.gatewayIdentityHash(identity.gatewayID))
            {
                try db.execute(
                    sql: """
                    INSERT INTO gateway_routing_identity(
                        gateway_id, scope, main_session_key, default_agent_id, updated_at
                    ) VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(gateway_id) DO UPDATE SET
                        scope = excluded.scope,
                        main_session_key = excluded.main_session_key,
                        default_agent_id = excluded.default_agent_id,
                        updated_at = excluded.updated_at
                    WHERE excluded.updated_at > gateway_routing_identity.updated_at
                    """,
                    arguments: [
                        identity.gatewayID,
                        identity.scope,
                        identity.mainSessionKey,
                        identity.defaultAgentID,
                        identity.updatedAt,
                    ])
            }
            for command in snapshot.commands
                where !forgottenGatewayHashes.contains(Self.gatewayIdentityHash(command.gatewayID))
            {
                let attachmentBytes = command.attachments.reduce(0) { $0 + $1.data.count }
                try db.execute(
                    sql: """
                    INSERT OR IGNORE INTO outbox_commands(
                        gateway_id, client_uuid, session_key, delivery_session_key,
                        routing_contract, agent_id, text, thinking, created_at,
                        status, retry_count, last_error, attachment_bytes
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    arguments: [
                        command.gatewayID,
                        command.id,
                        command.sessionKey,
                        command.deliverySessionKey,
                        command.routingContract,
                        command.agentID,
                        command.text,
                        command.thinking,
                        command.createdAt,
                        command.status,
                        command.retryCount,
                        command.lastError,
                        attachmentBytes,
                    ])
                guard db.changesCount > 0 else { continue }
                try db.execute(
                    sql: """
                    INSERT OR IGNORE INTO outbox_branch_scopes(
                        gateway_id, session_key, agent_id, branch_epoch, needs_reconciliation
                    ) VALUES (?, ?, ?, 0, 1)
                    """,
                    arguments: [command.gatewayID, command.sessionKey, command.agentID])
                try Self.insertOutboxAttachments(
                    command.attachments, in: db, gatewayID: command.gatewayID, commandID: command.id)
            }
        }
    }

    private static func forgottenGatewayHashesForLegacyImport(_ db: Database) throws -> Set<String> {
        try Set(String.fetchAll(
            db,
            sql: """
            SELECT gateway_hash FROM forgotten_gateways
            WHERE cleanup_phase IN (0, 2, 3) OR restore_finalized = 1
            """))
    }

    static func insertOutboxAttachments(
        _ attachments: [OpenClawChatOutboxAttachment],
        in db: Database,
        gatewayID: String,
        commandID: String) throws
    {
        for (position, attachment) in attachments.enumerated() {
            try db.execute(
                sql: """
                INSERT INTO outbox_attachments(
                    gateway_id, command_id, position, type, mime_type,
                    file_name, payload, duration_seconds
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                arguments: [
                    gatewayID,
                    commandID,
                    position,
                    attachment.type,
                    attachment.mimeType,
                    attachment.fileName,
                    attachment.data,
                    attachment.durationSeconds,
                ])
        }
    }
}
