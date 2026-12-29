import Foundation
import GRDB
import OpenClawKit
import OSLog

private let cacheLogger = Logger(subsystem: "ai.openclaw", category: "OpenClawChatTranscriptCache")

struct CanonicalMessageKeys {
    private static let maxKeys = 512
    private var keys: [String] = []

    mutating func observe(_ observed: Set<String>) {
        guard !observed.isEmpty else { return }
        let ordered = observed.sorted()
        if observed.count <= 8 {
            for key in ordered {
                if let index = self.keys.lastIndex(of: key) { self.keys.remove(at: index) }
            }
        } else {
            self.keys.removeAll(where: observed.contains)
        }
        self.keys.append(contentsOf: ordered)
        if self.keys.count > Self.maxKeys {
            self.keys.removeFirst(self.keys.count - Self.maxKeys)
        }
    }

    func contains(_ key: String) -> Bool {
        self.keys.contains(key)
    }
}

/// Canonical gateway evidence must beat a user cancellation synchronously;
/// actor hops would leave a window where an already-delivered row is hidden.
private final class CanonicalMessageProofHub: @unchecked Sendable {
    private let lock = NSLock()
    private var keys = CanonicalMessageKeys()

    func observe(_ observed: Set<String>) {
        guard !observed.isEmpty else { return }
        self.lock.withLock { self.keys.observe(observed) }
    }

    func lockProofDecision(for key: String) -> Bool {
        self.lock.lock()
        return self.keys.contains(key)
    }

    func unlockProofDecision() {
        self.lock.unlock()
    }
}

/// Gateway-scoped facade over the installation-wide cache and client-state
/// databases. The facade owns no SQLite connection; every gateway store from
/// one container shares exactly one GRDB queue per database file.
public actor OpenClawChatSQLiteTranscriptCache: OpenClawChatTranscriptCache,
    OpenClawChatCommandOutbox
{
    public static let maxCachedSessions = 50
    public static let maxCachedSessionOwners = 50
    public static let maxCachedTranscripts = 50
    public static let maxCachedMessagesPerSession = 200
    public static let maxQueuedCommands = 50
    static let maxConcurrentSends = 3
    public static let maxAttachmentBytesPerCommand = 40_000_000
    public static let maxQueuedAttachmentBytes = 50_000_000
    public static let outboxCommandMaxAge: TimeInterval = 48 * 60 * 60
    public static let outboxExpiredError = "expired"
    public static let outboxUnconfirmedError = "delivery_unconfirmed"
    /// A tap can authorize another attempt, not a new message or proof the first one failed.
    static let outboxExplicitUnconfirmedRetry = "delivery_unconfirmed_retry"

    static func deliveryIsUnconfirmed(_ error: String?) -> Bool {
        error == self.outboxUnconfirmedError || error == self.outboxExplicitUnconfirmedRetry
    }

    public static let outboxUnknownTargetError = "delivery_target_unknown"
    public static let outboxChangedTargetError = "delivery_target_changed"
    public static let outboxClientUpgradeRequiredError = "client_upgrade_required"
    public static let outboxSettingsUpgradeRequiredError = "settings_client_upgrade_required"
    public static let outboxSettingsGatewayUpgradeRequiredError = "settings_gateway_upgrade_required"
    public static let outboxSettingsReviewRequiredError = "settings_review_required"
    public static let outboxSettingsChangedError = "settings_changed"
    public static let outboxQueueModeUpgradeRequiredError = "queue_mode_client_upgrade_required"

    static func outboxDisplayError(_ lastError: String?) -> String? {
        guard let lastError else { return nil }
        switch lastError {
        case self.outboxClientUpgradeRequiredError, self.outboxSettingsUpgradeRequiredError,
             self.outboxQueueModeUpgradeRequiredError:
            return String(localized: "A previous app version could not safely send this message. Review and retry it.")
        case self.outboxSettingsGatewayUpgradeRequiredError:
            return String(localized: "Update the gateway before sending queued messages with session settings.")
        case self.outboxSettingsReviewRequiredError:
            return String(localized: "Session settings were not captured. Review and retry this message.")
        case self.outboxSettingsChangedError:
            return String(localized: "Session settings changed. Review and retry this message.")
        case self.outboxExpiredError:
            return String(localized: "Queued for more than 48 hours")
        default:
            break
        }
        guard
            let marker = lastError.range(of: "\n# branch-park:")
        else { return lastError }
        return String(lastError[..<marker.lowerBound])
    }

    private var sendOwnership: OpenClawChatSendOwnership?
    private var pendingEnqueues = 0
    let databases: OpenClawClientDatabases
    public nonisolated let gatewayID: String
    private(set) var isRetired = false
    private var hasRecoveredInterruptedSends = false
    nonisolated var outboxChangeHub: OutboxChangeHub {
        self.databases.outboxChangeHub
    }

    private nonisolated let storeChangeHub: OutboxChangeHub
    private nonisolated let storeChangeRelay: Task<Void, Never>

    private nonisolated let canonicalMessageProofHub = CanonicalMessageProofHub()

    init(databases: OpenClawClientDatabases, gatewayID: String) {
        self.databases = databases
        self.gatewayID = gatewayID
        let storeChangeHub = OutboxChangeHub()
        self.storeChangeHub = storeChangeHub
        let upstream = databases.outboxChangeHub.stream()
        self.storeChangeRelay = Task {
            for await change in upstream where change.gatewayID == gatewayID {
                storeChangeHub.yield(change)
            }
        }
    }

    deinit {
        storeChangeRelay.cancel()
        storeChangeHub.finish()
    }

    // MARK: - Gateway cache

    public func loadSessions() async -> [OpenClawChatSessionEntry] {
        await self.loadSessions(agentID: nil)
    }

    public func loadSessions(agentID: String?) async -> [OpenClawChatSessionEntry] {
        guard !self.isRetired else { return [] }
        return await self.loadCachedRows(
            OpenClawChatSessionEntry.self,
            select: """
            SELECT sessions.rowid, CAST(sessions.payload_json AS BLOB) AS payload_json
            FROM cached_agent_sessions AS sessions
            JOIN cached_session_rosters AS roster USING (gateway_id, agent_id)
            WHERE sessions.gateway_id = ? AND sessions.agent_id = ? AND roster.sidebar_json IS NULL
            ORDER BY sessions.position
            """,
            discard: "DELETE FROM cached_agent_sessions WHERE rowid = ?",
            arguments: [self.gatewayID, Self.normalizedAgentID(agentID)],
            context: "gateway session cache")
    }

    public func loadTranscript(sessionKey: String) async -> [OpenClawChatMessage] {
        await self.loadTranscript(sessionKey: sessionKey, agentID: nil)
    }

    public func loadTranscript(sessionKey: String, agentID: String?) async -> [OpenClawChatMessage] {
        guard !self.isRetired else { return [] }
        let scope = [self.gatewayID, sessionKey, Self.normalizedAgentID(agentID)]
        let partition = scope.map { Data($0.utf8) }
        return await self.loadCachedRows(
            OpenClawChatMessage.self,
            select: """
            SELECT rowid, CAST(payload_json AS BLOB) AS payload_json FROM cached_messages
            WHERE gateway_id = ? AND session_key = ? AND agent_id = ?
            ORDER BY position
            """,
            discard: "DELETE FROM cached_messages WHERE rowid = ?",
            arguments: scope,
            context: "gateway transcript cache")
        { [databases] decoder, payload, rowID in
            try databases.decodedTranscriptMessages.message(
                rowID: rowID, partition: partition, json: payload, decoder: decoder)
        }
    }

    private func loadCachedRows<Value: Decodable & Sendable>(
        _ type: Value.Type,
        select: String,
        discard: String,
        arguments: [String],
        context: String,
        decode: (@Sendable (JSONDecoder, Data, Int64) throws -> Value)? = nil) async -> [Value]
    {
        do {
            return try await self.databases.cacheQueue.write { db in
                try Self.readCachedRows(
                    type,
                    in: db,
                    select: select,
                    discard: discard,
                    arguments: StatementArguments(arguments),
                    context: context,
                    decoder: self.databases.cacheDecoder,
                    decode: decode)
            }
        } catch is CancellationError {
            return []
        } catch {
            cacheLogger
                .error("\(context, privacy: .public) read failed: \(error.localizedDescription, privacy: .public)")
            return []
        }
    }

    static func readCachedRows<Value: Decodable>(
        _ type: Value.Type,
        in db: Database,
        select: String,
        discard: String,
        arguments: StatementArguments,
        context: String,
        decoder: JSONDecoder = JSONDecoder(),
        decode: ((JSONDecoder, Data, Int64) throws -> Value)? = nil) throws -> [Value]
    {
        let rows = try Row.fetchAll(db, sql: select, arguments: arguments)
        var discarded = 0
        let decoded: [Value] = try rows.compactMap { row in
            try Task.checkCancellation()
            let payload: Data = row["payload_json"]
            let rowID: Int64 = row["rowid"]
            if let value = try? decode?(decoder, payload, rowID) ?? decoder.decode(type, from: payload) {
                return value
            }
            try db.execute(sql: discard, arguments: [rowID])
            discarded += 1
            return nil
        }
        if discarded > 0 {
            cacheLogger.error("\(context, privacy: .public) discarded \(discarded, privacy: .public) malformed rows")
        }
        return decoded
    }

    public func storeSessions(_ sessions: [OpenClawChatSessionEntry]) async {
        await self.storeSessions(sessions, agentID: nil)
    }

    public func storeSessions(_ sessions: [OpenClawChatSessionEntry], agentID: String?) async {
        await self.storeSessions(sessions, agentID: agentID, sidebar: nil)
    }

    public func storeSidebarSessions(
        _ sessions: [OpenClawChatSessionEntry], agentID: String, roster: SidebarRoster) async
    {
        await self.storeSessions(sessions, agentID: agentID, sidebar: roster)
    }

    public func updateSidebarPins(
        _ roster: SidebarRoster, agentID: String, pinnedRows: [OpenClawChatSessionEntry]) async
    {
        guard !Task.isCancelled else { return }
        await self.storeSessions(pinnedRows, agentID: agentID, sidebar: roster, updatingPinsOnly: true)
    }

    private func storeSessions(
        _ sessions: [OpenClawChatSessionEntry],
        agentID: String?,
        sidebar: SidebarRoster?,
        updatingPinsOnly: Bool = false) async
    {
        guard !self.isRetired else { return }
        let normalizedAgentID = Self.normalizedAgentID(agentID)
        let gatewayID = self.gatewayID
        do {
            let sidebarJSON = try sidebar.map(Self.encodeJSON)
            let sidebarReplacement = sidebar == nil || updatingPinsOnly ? nil : try Self.encodedSessionRows(
                sessions, agentID: normalizedAgentID, sidebar: sidebar)
            try await self.databases.cacheQueue.write { db in
                var rows = sidebarReplacement
                if updatingPinsOnly, let sidebar {
                    // A pin change can update only the confirmed roster still present in this transaction.
                    guard let cached = try Self.readSidebarSessions(
                        in: db,
                        arguments: [gatewayID, normalizedAgentID],
                        credentialBinding: sidebar.credentialBinding,
                        profileID: sidebar.profileID) else { return }
                    let existingKeys = Set(cached.rows.map(\.key))
                    let added = sessions.filter { !existingKeys.contains($0.key) }
                    guard cached.roster.pinKeys != sidebar.pinKeys || !added.isEmpty else { return }
                    rows = try Self.encodedSessionRows(
                        cached.rows + added,
                        agentID: normalizedAgentID,
                        sidebar: sidebar)
                }
                if sidebar == nil {
                    guard try Bool.fetchOne(
                        db,
                        sql: """
                        SELECT EXISTS(SELECT 1 FROM cached_session_rosters
                            WHERE gateway_id = ? AND agent_id = ? AND sidebar_json IS NOT NULL)
                        """,
                        arguments: [gatewayID, normalizedAgentID]) != true else { return }
                    rows = try Self.encodedSessionRows(sessions, agentID: normalizedAgentID, sidebar: nil)
                }
                guard let rows else { return }
                // The legacy gateway-wide rows cannot represent agent ownership.
                // Keep them empty so a downgraded client cannot paint a mixed roster.
                try db.execute(
                    sql: "DELETE FROM cached_sessions WHERE gateway_id = ?",
                    arguments: [gatewayID])
                try db.execute(
                    sql: """
                    INSERT INTO cached_session_rosters(gateway_id, agent_id, last_used_at)
                    VALUES (?, ?, ?)
                    ON CONFLICT(gateway_id, agent_id)
                    DO UPDATE SET last_used_at = excluded.last_used_at
                    WHERE EXISTS (
                        SELECT 1 FROM cached_session_rosters AS other
                        WHERE other.gateway_id = excluded.gateway_id AND other.agent_id != excluded.agent_id
                            AND other.last_used_at >= cached_session_rosters.last_used_at
                    )
                    """,
                    arguments: [gatewayID, normalizedAgentID, Date().timeIntervalSince1970])
                try Self.writeSessionRows(rows, gatewayID: gatewayID, agentID: normalizedAgentID, in: db)
                if let sidebarJSON {
                    try db.execute(
                        sql: """
                        UPDATE cached_session_rosters SET sidebar_json = ?1
                        WHERE gateway_id = ?2 AND agent_id = ?3 AND sidebar_json IS NOT ?1
                        """,
                        arguments: [sidebarJSON, gatewayID, normalizedAgentID])
                }
                try db.execute(
                    sql: """
                    DELETE FROM cached_session_rosters
                    WHERE rowid IN (
                        SELECT rowid FROM cached_session_rosters
                        WHERE gateway_id = ?
                        ORDER BY last_used_at DESC, agent_id
                        LIMIT -1 OFFSET ?
                    )
                    """,
                    arguments: [gatewayID, Self.maxCachedSessionOwners])
            }
        } catch {
            cacheLogger.error("gateway session cache write failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    private struct EncodedSessionRow {
        let key: String
        let updatedAt: Double
        let json: String
    }

    private static func writeSessionRows(
        _ rows: [EncodedSessionRow], gatewayID: String, agentID: String, in db: Database) throws
    {
        var existing: [Data: (key: String, position: Int, updatedAt: Double, json: String)] = [:]
        let cursor = try Row.fetchCursor(
            db,
            sql: """
            SELECT session_key, position, updated_at, payload_json FROM cached_agent_sessions
            WHERE gateway_id = ? AND agent_id = ?
            """,
            arguments: [gatewayID, agentID])
        while let row = try cursor.next() {
            let key: String = row[0]
            // SQLite's key uses binary equality; Swift String uses Unicode canonical equivalence.
            existing[Data(key.utf8)] = (key, row[1], row[2], row[3])
        }
        for (position, row) in rows.enumerated() {
            if let previous = existing.removeValue(forKey: Data(row.key.utf8)) {
                guard previous.position != position || previous.updatedAt != row.updatedAt ||
                    !previous.json.utf8.elementsEqual(row.json.utf8) else { continue }
                try db.execute(
                    sql: """
                    UPDATE cached_agent_sessions SET position = ?, updated_at = ?, payload_json = ?
                    WHERE gateway_id = ? AND agent_id = ? AND session_key = ?
                    """,
                    arguments: [position, row.updatedAt, row.json, gatewayID, agentID, row.key])
            } else {
                // A duplicate key still fails the insert and rolls back the entire snapshot.
                try db.execute(
                    sql: """
                    INSERT INTO cached_agent_sessions(
                        gateway_id, agent_id, session_key, position, updated_at, payload_json
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    arguments: [gatewayID, agentID, row.key, position, row.updatedAt, row.json])
            }
        }
        for row in existing.values {
            try db.execute(
                sql: """
                DELETE FROM cached_agent_sessions WHERE gateway_id = ? AND agent_id = ? AND session_key = ?
                """,
                arguments: [gatewayID, agentID, row.key])
        }
    }

    private static func encodedSessionRows(
        _ sessions: [OpenClawChatSessionEntry], agentID: String, sidebar: SidebarRoster?) throws -> [EncodedSessionRow]?
    {
        guard let owned = sessionsOwnedBy(sessions, agentID: agentID) else {
            cacheLogger.error("gateway session cache rejected a mixed-agent snapshot")
            return nil
        }
        let bounded: [OpenClawChatSessionEntry]
        if let sidebar {
            // Pick the recent set by timestamp, then preserve the Gateway's wire order.
            let retainedKeys = Set(Self.boundedSessions(owned).map(\.key)).union(sidebar.pinKeys)
            bounded = owned.filter { retainedKeys.contains($0.key) }
        } else {
            bounded = Self.boundedSessions(owned)
        }
        return try bounded.map {
            try EncodedSessionRow(
                key: $0.key,
                updatedAt: $0.updatedAt ?? 0,
                json: Self.encodeJSON(Self.sessionCacheProjection($0)))
        }
    }

    public nonisolated func observeCanonicalMessageIdempotencyKeys(_ keys: Set<String>) {
        self.canonicalMessageProofHub.observe(keys)
    }

    public func loadSessionRoutingIdentity() async -> OpenClawChatSessionRoutingIdentity? {
        guard !self.isRetired else { return nil }
        return self.databases.loadSessionRoutingIdentity(gatewayID: self.gatewayID)
    }

    public func storeSessionRoutingIdentity(_ identity: OpenClawChatSessionRoutingIdentity) async {
        guard !self.isRetired else { return }
        let gatewayID = self.gatewayID
        do {
            try await self.databases.stateQueue.write { db in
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
                    """,
                    arguments: [
                        gatewayID,
                        identity.scope,
                        identity.mainSessionKey,
                        identity.defaultAgentID,
                        Date().timeIntervalSince1970,
                    ])
            }
        } catch {
            cacheLogger.error("client state routing write failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    public func retire() async {
        self.isRetired = true
        self.databases.decodedTranscriptMessages.entries.removeAllObjects()
        self.storeChangeRelay.cancel()
        self.storeChangeHub.finish()
    }
}

extension OpenClawChatSQLiteTranscriptCache {
    // MARK: - Client-state outbox

    public nonisolated func changes() -> AsyncStream<OpenClawChatOutboxChange> {
        self.storeChangeHub.stream()
    }

    public func reserveWebConversation(
        scope: OpenClawChatSendOwnership.Scope, owner: UUID, ownership: OpenClawChatSendOwnership) async -> Bool
    {
        guard !self.isRetired, self.pendingEnqueues == 0,
              self.sendOwnership == nil || self.sendOwnership === ownership else { return false }
        self.sendOwnership = ownership
        guard ownership.beginWeb(scope, owner: owner) else { return false }
        // Reserve admission before the database read so an enqueue cannot cross cutover.
        guard let commands = await self.loadCommandsIfAvailable() else {
            ownership.endWeb(scope, owner: owner)
            return false
        }
        guard !commands.contains(where: {
            OpenClawChatSendOwnership.Scope(
                sessionKey: $0.deliverySessionKey, agentID: $0.agentID, routingContract: $0.routingContract) == scope
        }) else {
            ownership.endWeb(scope, owner: owner)
            return false
        }
        return true
    }

    public func enqueueCommand(_ command: OpenClawChatOutboxCommand) async -> Bool {
        await self.enqueueCommand(command, consumingComposerDraft: nil)
    }

    /// The consumed draft clears in the outbox insert's transaction, so a crash
    /// cannot leave both a queued message and the draft that produced it.
    func enqueueCommand(
        _ command: OpenClawChatOutboxCommand,
        consumingComposerDraft consumption: OpenClawChatComposerDraftConsumption?) async -> Bool
    {
        let scope = OpenClawChatSendOwnership.Scope(
            sessionKey: command.deliverySessionKey, agentID: command.agentID, routingContract: command.routingContract)
        let ownership = self.sendOwnership
        guard ownership?.beginNative(scope) != false else { return false }
        self.pendingEnqueues += 1
        defer { self.pendingEnqueues -= 1
            ownership?.endNative(scope)
        }
        guard !self.isRetired,
              let attachmentByteCount = Self.attachmentByteCount(command.attachments),
              Self.canEnqueueAttachmentBytes(commandBytes: attachmentByteCount, queuedBytes: 0)
        else { return false }
        let gatewayID = self.gatewayID
        do {
            let accepted = try await self.databases.stateQueue.write { db in
                let count = try Int.fetchOne(
                    db,
                    sql: "SELECT COUNT(*) FROM outbox_commands WHERE gateway_id = ?",
                    arguments: [gatewayID]) ?? 0
                let queuedBytes = try Int.fetchOne(
                    db,
                    sql: """
                    SELECT COALESCE(SUM(attachment_bytes), 0)
                    FROM outbox_commands WHERE gateway_id = ?
                    """,
                    arguments: [gatewayID]) ?? 0
                guard count < Self.maxQueuedCommands,
                      Self.canEnqueueAttachmentBytes(
                          commandBytes: attachmentByteCount,
                          queuedBytes: queuedBytes)
                else { return false }
                let scope = OpenClawChatOutboxScope(
                    sessionKey: command.sessionKey,
                    agentID: command.agentID)
                try Self.ensureBranchScope(db, gatewayID: gatewayID, scope: scope)
                let branchState = try Self.readBranchState(db, gatewayID: gatewayID, scope: scope)
                try db.execute(
                    sql: """
                    INSERT INTO outbox_commands(
                        gateway_id, client_uuid, session_key, delivery_session_key,
                        routing_contract, agent_id, text, thinking, queue_mode, reply_to_id, expected_settings_json,
                        new_chat_settings_json, created_at, status, attempt_version, branch_epoch, retry_count,
                        last_error, attachment_bytes
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    arguments: [
                        gatewayID,
                        command.id,
                        command.sessionKey,
                        command.deliverySessionKey,
                        command.routingContract ?? "",
                        command.agentID ?? "",
                        command.text,
                        command.thinking,
                        command.queueMode?.rawValue,
                        command.replyToId,
                        Self.encodeSessionSettingsExpectation(command.expectedSessionSettings),
                        command.newChatSettings?.newChatSettingsJSON(),
                        command.createdAt,
                        command.status.rawValue,
                        command.attemptVersion,
                        branchState.epoch,
                        command.retryCount,
                        command.lastError ?? "",
                        attachmentByteCount,
                    ])
                if let consumption {
                    try Self.consumeComposerDraft(consumption, in: db, gatewayID: gatewayID)
                }
                try OpenClawClientDatabases.insertOutboxAttachments(
                    command.attachments, in: db, gatewayID: gatewayID, commandID: command.id)
                return true
            }
            if accepted, command.newChatSettings != nil {
                self.outboxChangeHub.yield(.newChatQueued(gatewayID: gatewayID, id: command.id))
            }
            return accepted
        } catch {
            cacheLogger.error("outbox enqueue failed: \(error.localizedDescription, privacy: .public)")
            return false
        }
    }

    public func loadCommands() async -> [OpenClawChatOutboxCommand] {
        await self.loadCommandsIfAvailable() ?? []
    }

    public func loadCommandsIfAvailable() async -> [OpenClawChatOutboxCommand]? {
        guard !self.isRetired else { return nil }
        let gatewayID = self.gatewayID
        do {
            return try await self.databases.stateQueue.write { db in
                try Self.applyOutboxStaleness(db, gatewayID: gatewayID)
                return try Self.readCommands(db, gatewayID: gatewayID)
            }
        } catch {
            cacheLogger.error("outbox read failed: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    public func loadCommandStatusesIfAvailable() async -> [(id: String, status: OpenClawChatOutboxCommand.Status)]? {
        guard !self.isRetired else { return nil }
        let gatewayID = self.gatewayID
        do {
            return try await self.databases.stateQueue.write { db in
                try Self.applyOutboxStaleness(db, gatewayID: gatewayID)
                let rows = try Row.fetchAll(
                    db,
                    sql: """
                    SELECT client_uuid, status FROM outbox_commands
                    WHERE gateway_id = ? ORDER BY created_at, enqueue_sequence
                    """,
                    arguments: [gatewayID])
                return try rows.map { row in
                    let statusRaw: String = row["status"]
                    guard let status = OpenClawChatOutboxCommand.Status(rawValue: statusRaw) else {
                        throw DatabaseError(message: "unknown outbox status")
                    }
                    return (id: row["client_uuid"], status: status)
                }
            }
        } catch {
            cacheLogger.error("outbox status read failed \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    @discardableResult
    public func recoverInterruptedSends() async -> Bool {
        guard !self.isRetired else { return false }
        if self.hasRecoveredInterruptedSends {
            return true
        }
        let gatewayID = self.gatewayID
        do {
            try await self.databases.stateQueue.write { db in
                // A send interrupted by process death may have reached the gateway;
                // keep that uncertainty so a post-park retry mints a fresh identity.
                try db.execute(
                    sql: """
                    UPDATE outbox_commands
                    SET status = 'failed', last_error = ?, had_unacknowledged_send = 1
                    WHERE gateway_id = ? AND status = 'sending'
                    """,
                    arguments: [Self.outboxUnconfirmedError, gatewayID])
            }
            self.hasRecoveredInterruptedSends = true
            return true
        } catch {
            return false
        }
    }

    public func claimNextCommand() async -> OpenClawChatOutboxCommand? {
        await self.claimNextCommand(in: nil)
    }

    public func claimNextCommand(
        in scopes: Set<OpenClawChatOutboxScope>?) async -> OpenClawChatOutboxCommand?
    {
        guard !self.isRetired else { return nil }
        let gatewayID = self.gatewayID
        do {
            let result = try await databases.stateQueue.write { db -> (
                OpenClawChatOutboxCommand?,
                [OpenClawChatOutboxScope]) in
                try Self.applyOutboxStaleness(db, gatewayID: gatewayID)
                let expiredScopes = try Self.expireBranchSwitchLeases(db, gatewayID: gatewayID)
                let active = try Int.fetchOne(
                    db,
                    sql: """
                    SELECT COUNT(*) FROM outbox_commands
                    WHERE gateway_id = ? AND status = 'sending'
                    """,
                    arguments: [gatewayID]) ?? 0
                guard active < Self.maxConcurrentSends else { return (nil, expiredScopes) }
                let heads = try Row.fetchCursor(
                    db,
                    sql: """
                    SELECT c.*, s.branch_epoch AS scope_branch_epoch, s.last_active_leaf_id
                    FROM outbox_commands c
                    LEFT JOIN outbox_branch_scopes s
                      ON s.gateway_id = c.gateway_id AND s.session_key = c.session_key
                        AND s.agent_id = c.agent_id
                    WHERE c.gateway_id = ? AND c.status = 'queued'
                      AND s.switch_pending_since IS NULL
                      AND COALESCE(s.needs_reconciliation, 1) = 0
                      AND NOT EXISTS (
                        SELECT 1 FROM outbox_commands earlier
                        WHERE earlier.gateway_id = c.gateway_id
                          AND (earlier.agent_id = c.agent_id OR '' IN (earlier.agent_id, c.agent_id))
                          AND (earlier.delivery_session_key = c.delivery_session_key
                            OR earlier.session_key = c.session_key)
                          AND (earlier.status = 'sending'
                            OR (c.new_chat_settings_json IS NULL
                              AND earlier.new_chat_settings_json IS NOT NULL)
                            OR ((earlier.created_at, earlier.enqueue_sequence)
                                < (c.created_at, c.enqueue_sequence)
                              AND (earlier.new_chat_settings_json IS NOT NULL
                                OR (earlier.status = 'queued' AND c.new_chat_settings_json IS NULL)))))
                    ORDER BY c.created_at, c.enqueue_sequence
                    """,
                    arguments: [gatewayID])
                guard let row = try heads.first(where: { row in
                    scopes?.contains(OpenClawChatOutboxScope(
                        sessionKey: row["session_key"], agentID: row["agent_id"])) ?? true
                })?.copy() else { return (nil, expiredScopes) }
                let id: String = row["client_uuid"]
                try db.execute(
                    sql: """
                    UPDATE outbox_commands
                    SET status = 'sending',
                        settings_retry_authorization = COALESCE(settings_retry_authorization, 0) + 1,
                        queue_mode_authorization = COALESCE(queue_mode_authorization, 0) + 1
                    WHERE gateway_id = ? AND client_uuid = ? AND status = 'queued'
                    """,
                    arguments: [gatewayID, id])
                guard db.changesCount > 0 else { return (nil, expiredScopes) }
                var command = try Self.command(from: row, in: db, gatewayID: gatewayID)
                command.status = .sending
                command.expectedLeafEntryID = row["last_active_leaf_id"]
                return (command, expiredScopes)
            }
            for scope in result.1 {
                self.outboxChangeHub.yield(.invalidated(gatewayID: gatewayID, scope: scope))
            }
            return result.0
        } catch {
            cacheLogger.error("outbox claim failed: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    public func markCommandQueued(
        id: String,
        attemptVersion: Int,
        retryCount: Int,
        lastError: String?) async -> OpenClawChatOutboxUpdateResult
    {
        await transitionClaimedCommand(
            id: id,
            attemptVersion: attemptVersion,
            status: .queued,
            retryCount: retryCount,
            lastError: lastError)
    }

    public func markCommandAwaitingConfirmation(
        id: String,
        attemptVersion: Int) async -> OpenClawChatOutboxUpdateResult
    {
        await transitionClaimedCommand(
            id: id,
            attemptVersion: attemptVersion,
            status: .awaitingConfirmation,
            retryCount: 0,
            lastError: nil)
    }

    public func markCommandFailedIfPresent(
        id: String,
        attemptVersion: Int,
        retryCount: Int,
        lastError: String?) async -> OpenClawChatOutboxUpdateResult
    {
        await transitionClaimedCommand(
            id: id,
            attemptVersion: attemptVersion,
            status: .failed,
            retryCount: retryCount,
            lastError: lastError)
    }

    public func markCommandRetriedIfPresent(
        id: String,
        expectation: OpenClawChatOutboxRetryExpectation,
        agentID: String?,
        deliverySessionKey: String,
        routingContract: String,
        expectedSessionSettings: OpenClawChatSessionSettingsExpectation,
        replacementID: String?) async -> OpenClawChatOutboxUpdateResult
    {
        guard !self.isRetired else { return .unavailable }
        let normalizedAgentID = Self.normalizedAgentID(agentID)
        let normalizedDeliverySessionKey = deliverySessionKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedRoutingContract = routingContract.trimmingCharacters(in: .whitespacesAndNewlines)
        let allowsUntargetedAgent = normalizedRoutingContract == OpenClawChatOutboxCommand
            .legacyUnboundRoutingContract || normalizedDeliverySessionKey.lowercased() == "unknown"
        guard !normalizedAgentID.isEmpty || allowsUntargetedAgent,
              !normalizedDeliverySessionKey.isEmpty,
              !normalizedRoutingContract.isEmpty
        else { return .unavailable }
        let gatewayID = self.gatewayID
        do {
            return try await self.databases.stateQueue.write { db in
                guard let row = try Row.fetchOne(
                    db,
                    sql: """
                    SELECT session_key, agent_id, delivery_session_key, routing_contract, branch_epoch,
                           parked_was_accepted, had_unacknowledged_send, last_error
                    FROM outbox_commands
                    WHERE gateway_id = ? AND client_uuid = ? AND status = 'failed'
                      AND attempt_version = ? AND retry_count = ? AND last_error = ?
                    """,
                    arguments: [
                        gatewayID,
                        id,
                        expectation.attemptVersion,
                        expectation.retryCount,
                        expectation.lastError ?? "",
                    ])
                else { return .superseded }
                let previousSessionKey: String = row["session_key"]
                let retryScope = OpenClawChatOutboxScope(
                    sessionKey: previousSessionKey,
                    agentID: normalizedAgentID)
                try Self.ensureBranchScope(db, gatewayID: gatewayID, scope: retryScope)
                let branchState = try Self.readBranchState(db, gatewayID: gatewayID, scope: retryScope)
                let lastError: String = row["last_error"]
                let unconfirmed = Self.deliveryIsUnconfirmed(lastError)
                if unconfirmed {
                    // The receipt belongs to the original destination. Don't authorize a new target.
                    guard row["agent_id"] == normalizedAgentID,
                          row["delivery_session_key"] == normalizedDeliverySessionKey,
                          row["routing_contract"] == normalizedRoutingContract,
                          row["branch_epoch"] == branchState.epoch
                    else { return .unavailable }
                }
                let wasBranchParked = lastError.contains("\n# branch-park:")
                let parkedWasAccepted: Int = row["parked_was_accepted"]
                let hadUnacknowledgedSend: Int = row["had_unacknowledged_send"]
                let wasPossiblyAccepted = wasBranchParked &&
                    (parkedWasAccepted != 0 || hadUnacknowledgedSend != 0)
                let nextID = replacementID?.trimmedNonEmpty ?? UUID().uuidString
                let updateID = wasPossiblyAccepted ? nextID : id
                try db.execute(
                    sql: """
                    UPDATE outbox_commands
                    SET client_uuid = ?, status = 'queued',
                        attempt_version = ?,
                        branch_epoch = ?, parked_was_accepted = 0, had_unacknowledged_send = 0,
                        settings_retry_authorization = COALESCE(settings_retry_authorization, 0) + 1,
                        queue_mode_authorization = COALESCE(queue_mode_authorization, 0) + 1,
                        retry_count = 0, last_error = ?, created_at = ?,
                        agent_id = ?, delivery_session_key = ?, routing_contract = ?,
                        expected_settings_json = ?
                    WHERE gateway_id = ? AND client_uuid = ? AND status = 'failed'
                      AND attempt_version = ? AND retry_count = ? AND last_error = ?
                    """,
                    arguments: [
                        updateID,
                        wasPossiblyAccepted ? 1 : expectation.attemptVersion + 1,
                        branchState.epoch,
                        unconfirmed ? Self.outboxExplicitUnconfirmedRetry : "",
                        Date().timeIntervalSince1970,
                        normalizedAgentID,
                        normalizedDeliverySessionKey,
                        normalizedRoutingContract,
                        Self.encodeSessionSettingsExpectation(expectedSessionSettings),
                        gatewayID,
                        id,
                        expectation.attemptVersion,
                        expectation.retryCount,
                        expectation.lastError ?? "",
                    ])
                return db.changesCount > 0 ? .updated : .superseded
            }
        } catch {
            return .unavailable
        }
    }

    public func parkQueuedCommands(
        in scope: OpenClawChatOutboxScope,
        lastError: String) async -> Bool
    {
        guard !self.isRetired else { return false }
        let gatewayID = self.gatewayID
        do {
            let changed = try await self.databases.stateQueue.write { db in
                try Self.parkQueuedCommands(db, gatewayID: gatewayID, scope: scope, lastError: lastError)
                return db.changesCount > 0
            }
            if changed {
                self.outboxChangeHub.yield(.invalidated(gatewayID: gatewayID, scope: scope))
            }
            return true
        } catch {
            cacheLogger.error("outbox settings-failure park failed: \(error.localizedDescription, privacy: .public)")
            return false
        }
    }

    public func cancelCommand(id: String) async -> OpenClawChatOutboxUpdateResult {
        await self.cancelCommand(id: id, confirmedAttempt: nil)
    }

    public func confirmCancellation(id: String, attemptVersion: Int) async -> OpenClawChatOutboxUpdateResult {
        await self.cancelCommand(id: id, confirmedAttempt: attemptVersion)
    }

    private func cancelCommand(id: String, confirmedAttempt: Int?) async -> OpenClawChatOutboxUpdateResult {
        guard !self.isRetired else { return .unavailable }
        let gatewayID = self.gatewayID
        do {
            let (deleted, isProven) = try await self.decideAgainstCanonicalProof(commandID: id) { db, _ in
                if let confirmedAttempt {
                    return try Self.deleteConfirmedAttempt(
                        db,
                        gatewayID: gatewayID,
                        id: id,
                        attemptVersion: confirmedAttempt)
                }
                return try Self.deleteRemovableCommand(db, gatewayID: gatewayID, id: id)
            }
            guard deleted else { return isProven ? .confirmed : .missing }
            if isProven {
                self.outboxChangeHub.yield(.confirmed(gatewayID: gatewayID, id: id))
                return .confirmed
            }
            self.outboxChangeHub.yield(.canceled(gatewayID: gatewayID, id: id))
            return .updated
        } catch {
            return .unavailable
        }
    }

    /// Runs `body` in one immediate transaction while canonical proof for the
    /// command's user turn cannot change, so a user removal never hides or
    /// copies back a turn history already proved delivered.
    func decideAgainstCanonicalProof<T: Sendable>(
        commandID id: String,
        _ body: @escaping @Sendable (Database, _ isProven: Bool) throws -> T) async throws -> (T, isProven: Bool)
    {
        let messageKey = "\(id):user"
        let proofHub = self.canonicalMessageProofHub
        return try await self.databases.stateQueue.writeWithoutTransaction { db in
            let isProven = proofHub.lockProofDecision(for: messageKey)
            defer { proofHub.unlockProofDecision() }
            var outcome: T?
            try db.inTransaction(.immediate) {
                outcome = try body(db, isProven)
                return .commit
            }
            guard let outcome else { throw DatabaseError(message: "outbox proof decision did not run") }
            return (outcome, isProven)
        }
    }

    /// Removal succeeds only before a sender claims the row.
    nonisolated static func deleteRemovableCommand(_ db: Database, gatewayID: String, id: String) throws -> Bool {
        let removed = try Row.fetchOne(
            db,
            sql: """
            DELETE FROM outbox_commands
            WHERE gateway_id = ? AND client_uuid = ? AND status IN ('queued', 'failed')
            RETURNING session_key, agent_id, new_chat_settings_json
            """,
            arguments: [gatewayID, id])
        guard let removed else { return false }
        if let settings: String = removed["new_chat_settings_json"] {
            try db.execute(
                sql: """
                UPDATE outbox_commands SET new_chat_settings_json = COALESCE(new_chat_settings_json, ?)
                WHERE gateway_id = ? AND client_uuid = (
                    SELECT client_uuid FROM outbox_commands
                    WHERE gateway_id = ? AND session_key = ? AND agent_id = ?
                    ORDER BY created_at, enqueue_sequence LIMIT 1)
                """,
                arguments: [
                    settings, gatewayID, gatewayID,
                    removed["session_key"] as String, removed["agent_id"] as String,
                ])
        }
        return true
    }

    private nonisolated static func deleteConfirmedAttempt(
        _ db: Database, gatewayID: String, id: String, attemptVersion: Int) throws -> Bool
    {
        try db.execute(
            sql: """
            DELETE FROM outbox_commands
            WHERE gateway_id = ? AND client_uuid = ? AND attempt_version = ?
            """,
            arguments: [gatewayID, id, attemptVersion])
        return db.changesCount > 0
    }

    public func confirmCommand(
        id: String,
        attemptVersion: Int) async -> OpenClawChatOutboxUpdateResult
    {
        guard !self.isRetired else { return .unavailable }
        let gatewayID = self.gatewayID
        do {
            let deleted = try await databases.stateQueue.write { db in
                try Self.deleteConfirmedAttempt(db, gatewayID: gatewayID, id: id, attemptVersion: attemptVersion)
            }
            guard deleted else { return .missing }
            self.outboxChangeHub.yield(.confirmed(gatewayID: gatewayID, id: id))
            return .updated
        } catch {
            return .unavailable
        }
    }

    public func branchState(
        for scope: OpenClawChatOutboxScope) async -> OpenClawChatOutboxBranchState?
    {
        guard !self.isRetired else { return nil }
        let gatewayID = self.gatewayID
        do {
            return try await self.databases.stateQueue.write { db in
                try Self.ensureBranchScope(db, gatewayID: gatewayID, scope: scope)
                let state = try Self.readBranchState(db, gatewayID: gatewayID, scope: scope)
                var current = try OpenClawChatOutboxBranchState(
                    epoch: state.epoch,
                    lastActiveLeafEntryID: state.lastActiveLeafEntryID,
                    hadPendingCommands: Self.unconfirmedCommandCount(
                        db, gatewayID: gatewayID, scope: scope, includingFailed: true) > 0,
                    switchPendingSince: state.switchPendingSince,
                    needsReconciliation: state.needsReconciliation,
                    revision: state.revision)
                current.hasPendingSteer = try Bool.fetchOne(
                    db,
                    sql: """
                    SELECT EXISTS(
                        SELECT 1 FROM outbox_commands
                        WHERE gateway_id = ? AND session_key = ? AND agent_id = ?
                          AND status <> 'failed' AND queue_mode = ?)
                    """,
                    arguments: [
                        gatewayID, scope.sessionKey, scope.agentID ?? "", OpenClawChatQueueMode.steer.rawValue,
                    ]) ?? false
                return current
            }
        } catch { return nil }
    }

    public func beginBranchSwitch(_ scope: OpenClawChatOutboxScope) async -> Bool {
        guard !self.isRetired else { return false }
        let gatewayID = self.gatewayID
        do {
            let result = try await databases.stateQueue.write { db -> Int in
                try Self.ensureBranchScope(db, gatewayID: gatewayID, scope: scope)
                let expired = try Self.expireBranchSwitchLeases(db, gatewayID: gatewayID, scope: scope)
                guard expired.isEmpty else { return 1 }
                let state = try Self.readBranchState(db, gatewayID: gatewayID, scope: scope)
                guard !state.needsReconciliation,
                      state.switchPendingSince == nil,
                      try Self.unconfirmedCommandCount(db, gatewayID: gatewayID, scope: scope) == 0
                else { return 0 }
                try db.execute(
                    sql: """
                    UPDATE outbox_branch_scopes
                    SET switch_pending_since = ?, branch_state_revision = branch_state_revision + 1
                    WHERE gateway_id = ? AND session_key = ? AND agent_id = ?
                      AND switch_pending_since IS NULL
                    """,
                    arguments: [
                        Date().timeIntervalSince1970,
                        gatewayID,
                        scope.sessionKey,
                        scope.agentID ?? "",
                    ])
                return db.changesCount > 0 ? 2 : 0
            }
            if result == 1 {
                self.outboxChangeHub.yield(.invalidated(gatewayID: gatewayID, scope: scope))
            }
            return result == 2
        } catch { return false }
    }

    public func cancelBranchSwitch(_ scope: OpenClawChatOutboxScope) async -> Bool {
        await self.clearBranchSwitch(scope, needsReconciliation: false)
    }

    public func demoteBranchSwitchToReconcile(_ scope: OpenClawChatOutboxScope) async -> Bool {
        await self.clearBranchSwitch(scope, needsReconciliation: true)
    }

    private func clearBranchSwitch(_ scope: OpenClawChatOutboxScope, needsReconciliation: Bool) async -> Bool {
        guard !self.isRetired else { return false }
        let gatewayID = self.gatewayID
        do {
            let changed = try await databases.stateQueue.write { db -> Bool in
                try Self.ensureBranchScope(db, gatewayID: gatewayID, scope: scope)
                try db.execute(
                    sql: """
                    UPDATE outbox_branch_scopes
                    SET switch_pending_since = NULL,
                        needs_reconciliation = CASE WHEN ? THEN 1 ELSE needs_reconciliation END,
                        branch_state_revision = branch_state_revision + 1
                    WHERE gateway_id = ? AND session_key = ? AND agent_id = ?
                    """,
                    arguments: [
                        needsReconciliation,
                        gatewayID,
                        scope.sessionKey,
                        scope.agentID ?? "",
                    ])
                return db.changesCount > 0
            }
            if changed {
                self.outboxChangeHub.yield(.invalidated(gatewayID: gatewayID, scope: scope))
            }
            return true
        } catch { return false }
    }

    public func updateLastActiveLeafEntryID(
        _ leafEntryID: String,
        expectedEpoch: Int,
        for scope: OpenClawChatOutboxScope) async -> Bool
    {
        let leaf = leafEntryID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !self.isRetired, !leaf.isEmpty else { return false }
        let gatewayID = self.gatewayID
        do {
            return try await self.databases.stateQueue.write { db in
                try Self.ensureBranchScope(db, gatewayID: gatewayID, scope: scope)
                try db.execute(
                    sql: """
                    UPDATE outbox_branch_scopes
                    SET last_active_leaf_id = ?,
                        branch_state_revision = branch_state_revision + (last_active_leaf_id IS NOT NULL)
                    WHERE gateway_id = ? AND session_key = ? AND agent_id = ?
                      AND branch_epoch = ? AND switch_pending_since IS NULL
                      AND needs_reconciliation = 0
                      AND (last_active_leaf_id IS NULL OR NOT EXISTS (
                          SELECT 1 FROM outbox_commands
                          WHERE gateway_id = ? AND session_key = ? AND agent_id = ?
                            AND status IN ('queued', 'sending', 'awaiting_confirmation')
                      ))
                    """,
                    arguments: [
                        leaf,
                        gatewayID,
                        scope.sessionKey,
                        scope.agentID ?? "",
                        expectedEpoch,
                        gatewayID,
                        scope.sessionKey,
                        scope.agentID ?? "",
                    ])
                return db.changesCount > 0
            }
        } catch { return false }
    }

    public func replaceDisplayOnlyLeafEntryID(
        _ leafEntryID: String,
        replacing invalidLeafEntryID: String,
        expectedEpoch: Int,
        for scope: OpenClawChatOutboxScope) async -> Bool
    {
        let leaf = leafEntryID.trimmingCharacters(in: .whitespacesAndNewlines)
        let invalid = invalidLeafEntryID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !self.isRetired, !leaf.isEmpty, !invalid.isEmpty, leaf != invalid else { return false }
        let gatewayID = self.gatewayID
        do {
            return try await self.databases.stateQueue.write { db in
                try db.execute(
                    sql: """
                    UPDATE outbox_branch_scopes
                    SET last_active_leaf_id = ?,
                        branch_state_revision = branch_state_revision + 1
                    WHERE gateway_id = ? AND session_key = ? AND agent_id = ?
                      AND branch_epoch = ? AND switch_pending_since IS NULL
                      AND needs_reconciliation = 0
                      AND last_active_leaf_id = ?
                    """,
                    arguments: [
                        leaf,
                        gatewayID,
                        scope.sessionKey,
                        scope.agentID ?? "",
                        expectedEpoch,
                        invalid,
                    ])
                return db.changesCount > 0
            }
        } catch { return false }
    }

    public func holdCommandsForUnknownBranch(
        in scope: OpenClawChatOutboxScope,
        observed: OpenClawChatOutboxBranchState,
        lastError: String) async -> Bool
    {
        guard !self.isRetired else { return false }
        let gatewayID = self.gatewayID
        do {
            let changed = try await self.databases.stateQueue.write { db in
                let state = try Self.readBranchState(db, gatewayID: gatewayID, scope: scope)
                guard state.revision == observed.revision,
                      state.lastActiveLeafEntryID == observed.lastActiveLeafEntryID
                else { throw DatabaseError(message: "stale branch state") }
                guard state.switchPendingSince == nil else { return false }
                try db.execute(
                    sql: """
                    UPDATE outbox_branch_scopes
                    SET branch_epoch = branch_epoch + 1, branch_state_revision = branch_state_revision + 1
                    WHERE gateway_id = ? AND session_key = ? AND agent_id = ?
                      AND EXISTS (
                          SELECT 1 FROM outbox_commands c
                          WHERE c.gateway_id = outbox_branch_scopes.gateway_id
                            AND c.session_key = outbox_branch_scopes.session_key
                            AND c.agent_id = outbox_branch_scopes.agent_id
                            AND c.branch_epoch = outbox_branch_scopes.branch_epoch)
                    """,
                    arguments: [gatewayID, scope.sessionKey, scope.agentID ?? ""])
                guard db.changesCount > 0 else { return false }
                try Self.parkQueuedCommands(db, gatewayID: gatewayID, scope: scope, lastError: lastError)
                return true
            }
            if changed {
                self.outboxChangeHub.yield(.invalidated(gatewayID: gatewayID, scope: scope))
            }
            return true
        } catch {
            cacheLogger.error("outbox unknown-branch hold failed: \(error.localizedDescription, privacy: .public)")
            return false
        }
    }

    public func reconcileBranchScope(
        _ scope: OpenClawChatOutboxScope,
        previousState: OpenClawChatOutboxBranchState,
        activeLeafEntryID: String?,
        branchLeafEntryIDs: Set<String>,
        activeTranscriptEntryIDs: Set<String> = [],
        lastError: String) async -> [OpenClawChatOutboxCommand]?
    {
        await self.reconcileBranchScope(
            scope,
            previousState: previousState,
            activeLeafEntryID: activeLeafEntryID,
            branchLeafEntryIDs: branchLeafEntryIDs,
            activeTranscriptEntryIDs: activeTranscriptEntryIDs,
            gatewayChecksLeaf: false,
            lastError: lastError)
    }

    public func reconcileBranchScope(
        _ scope: OpenClawChatOutboxScope,
        previousState: OpenClawChatOutboxBranchState,
        activeLeafEntryID: String?,
        branchLeafEntryIDs: Set<String>,
        activeTranscriptEntryIDs: Set<String>,
        gatewayChecksLeaf: Bool,
        lastError: String) async -> [OpenClawChatOutboxCommand]?
    {
        let leaf = activeLeafEntryID?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !self.isRetired, activeLeafEntryID == nil || leaf?.isEmpty == false else { return nil }
        let gatewayID = self.gatewayID
        do {
            let result = try await databases.stateQueue.write { db -> ([OpenClawChatOutboxCommand], Bool) in
                try Self.ensureBranchScope(db, gatewayID: gatewayID, scope: scope)
                _ = try Self.expireBranchSwitchLeases(db, gatewayID: gatewayID, scope: scope)
                let state = try Self.readBranchState(db, gatewayID: gatewayID, scope: scope)
                guard state.revision == previousState.revision, state.switchPendingSince == nil else {
                    throw DatabaseError(message: "stale branch reconciliation")
                }
                let pending = try Self.unconfirmedCommandCount(
                    db, gatewayID: gatewayID, scope: scope, includingFailed: true)
                var invalidated = false
                if let leaf,
                   let lastLeaf = previousState.lastActiveLeafEntryID,
                   lastLeaf != leaf,
                   branchLeafEntryIDs.contains(lastLeaf)
                {
                    try Self.installConfirmedBranchChange(
                        db,
                        gatewayID: gatewayID,
                        scope: scope,
                        previousEpoch: state.epoch,
                        activeLeafEntryID: leaf,
                        lastError: lastError)
                    invalidated = true
                } else {
                    let advancedOnActivePath = leaf != nil && previousState.lastActiveLeafEntryID.map {
                        activeTranscriptEntryIDs.contains($0)
                    } ?? false
                    let hasMoved = previousState.lastActiveLeafEntryID != leaf
                    let defersToGateway = hasMoved && leaf != nil && pending > 0 && gatewayChecksLeaf
                    if hasMoved, !advancedOnActivePath, pending > 0 || leaf == nil {
                        // The Gateway does not check the last read entry of a steering message.
                        try Self.parkPendingCommands(
                            db,
                            gatewayID: gatewayID,
                            scope: scope,
                            lastError: lastError,
                            steeringOnly: defersToGateway)
                        invalidated = db.changesCount > 0 || !defersToGateway
                    }
                    try Self.writeBranchState(
                        db,
                        gatewayID: gatewayID,
                        scope: scope,
                        epoch: state.epoch,
                        lastActiveLeafEntryID: defersToGateway ? state.lastActiveLeafEntryID : leaf,
                        expectedRevision: previousState.revision)
                }
                return try (Self.readCommands(db, gatewayID: gatewayID), invalidated)
            }
            if result.1 {
                self.outboxChangeHub.yield(.invalidated(gatewayID: gatewayID, scope: scope))
            }
            return result.0
        } catch { return nil }
    }

    public func confirmBranchChange(
        _ scope: OpenClawChatOutboxScope,
        activeLeafEntryID: String,
        lastError: String) async -> [OpenClawChatOutboxCommand]?
    {
        let leaf = activeLeafEntryID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !self.isRetired, !leaf.isEmpty else { return nil }
        let gatewayID = self.gatewayID
        do {
            let result = try await databases.stateQueue.write { db -> ([OpenClawChatOutboxCommand], Bool) in
                try Self.ensureBranchScope(db, gatewayID: gatewayID, scope: scope)
                let state = try Self.readBranchState(db, gatewayID: gatewayID, scope: scope)
                let invalidated: Bool
                if state.lastActiveLeafEntryID == leaf {
                    try Self.writeBranchState(
                        db,
                        gatewayID: gatewayID,
                        scope: scope,
                        epoch: state.epoch,
                        lastActiveLeafEntryID: leaf)
                    invalidated = state.switchPendingSince != nil
                } else {
                    try Self.installConfirmedBranchChange(
                        db,
                        gatewayID: gatewayID,
                        scope: scope,
                        previousEpoch: state.epoch,
                        activeLeafEntryID: leaf,
                        lastError: lastError)
                    invalidated = true
                }
                return try (Self.readCommands(db, gatewayID: gatewayID), invalidated)
            }
            if result.1 {
                self.outboxChangeHub.yield(.invalidated(gatewayID: gatewayID, scope: scope))
            }
            return result.0
        } catch { return nil }
    }
}

extension OpenClawChatSQLiteTranscriptCache {
    private func transitionClaimedCommand(
        id: String,
        attemptVersion: Int,
        status: OpenClawChatOutboxCommand.Status,
        retryCount: Int,
        lastError: String?) async -> OpenClawChatOutboxUpdateResult
    {
        guard !self.isRetired else {
            self.hasRecoveredInterruptedSends = false
            return .unavailable
        }
        let gatewayID = self.gatewayID
        do {
            let updated = try await databases.stateQueue.write { db in
                try db.execute(
                    sql: """
                    UPDATE outbox_commands
                    SET status = ?, had_unacknowledged_send = 1,
                        attempt_version = CASE WHEN ? = 'queued' THEN attempt_version + 1 ELSE attempt_version END,
                        retry_count = ?, last_error = ?
                    WHERE gateway_id = ? AND client_uuid = ? AND attempt_version = ?
                      AND status = 'sending'
                    """,
                    arguments: [
                        status.rawValue,
                        status.rawValue,
                        retryCount,
                        lastError ?? "",
                        gatewayID,
                        id,
                        attemptVersion,
                    ])
                return db.changesCount > 0
            }
            return updated ? .updated : .missing
        } catch {
            self.hasRecoveredInterruptedSends = false
            return .unavailable
        }
    }

    private nonisolated static func applyOutboxStaleness(
        _ db: Database,
        gatewayID: String) throws
    {
        try db.execute(
            sql: """
            UPDATE outbox_commands
            SET status = 'failed',
                last_error = CASE
                    WHEN status = 'awaiting_confirmation' OR last_error IN (?, ?) THEN ? ELSE ?
                END
            WHERE gateway_id = ?
              AND status IN ('queued', 'awaiting_confirmation')
              AND created_at < ?
            """,
            arguments: [
                self.outboxUnconfirmedError, self.outboxExplicitUnconfirmedRetry,
                self.outboxUnconfirmedError, self.outboxExpiredError,
                gatewayID,
                Date().timeIntervalSince1970 - self.outboxCommandMaxAge,
            ])
    }

    private nonisolated static func readCommands(
        _ db: Database,
        gatewayID: String) throws -> [OpenClawChatOutboxCommand]
    {
        let rows = try Row.fetchAll(
            db,
            sql: """
            SELECT c.*, s.branch_epoch AS scope_branch_epoch,
              (SELECT COUNT(*) FROM outbox_attachments a
               WHERE a.gateway_id = c.gateway_id AND a.command_id = c.client_uuid) AS attachment_count
            FROM outbox_commands c
            LEFT JOIN outbox_branch_scopes s
              ON s.gateway_id = c.gateway_id AND s.session_key = c.session_key
                AND s.agent_id = c.agent_id
            WHERE c.gateway_id = ?
            ORDER BY c.created_at, c.enqueue_sequence
            """,
            arguments: [gatewayID])
        guard !rows.isEmpty else { return [] }
        // CROSS JOIN streams attachments in command order without sorting payloads.
        let attachmentCursor = try Row.fetchCursor(
            db,
            sql: """
            SELECT a.type, a.mime_type, a.file_name, a.payload, a.duration_seconds
            FROM outbox_commands c
            CROSS JOIN outbox_attachments a
              ON a.gateway_id = c.gateway_id AND a.command_id = c.client_uuid
            WHERE c.gateway_id = ?
            ORDER BY c.created_at, c.enqueue_sequence, a.position
            """,
            arguments: [gatewayID])
        return try rows.map { row in
            let id: String = row["client_uuid"]
            let attachmentCount: Int = row["attachment_count"]
            var attachmentRows: [Row] = []
            // Counts avoid reading the next command before this command's decoding can fail.
            for _ in 0..<attachmentCount {
                guard let attachmentRow = try attachmentCursor.next() else {
                    throw DatabaseError(message: "outbox attachment group is incomplete")
                }
                attachmentRows.append(attachmentRow.copy())
            }
            return try self.command(from: row, id: id, attachmentRows: attachmentRows)
        }
    }

    private nonisolated static func command(
        from row: Row,
        in db: Database,
        gatewayID: String) throws -> OpenClawChatOutboxCommand
    {
        let id: String = row["client_uuid"]
        let attachmentRows = try Row.fetchAll(
            db,
            sql: """
            SELECT type, mime_type, file_name, payload, duration_seconds
            FROM outbox_attachments
            WHERE gateway_id = ? AND command_id = ? ORDER BY position
            """,
            arguments: [gatewayID, id])
        return try self.command(from: row, id: id, attachmentRows: attachmentRows)
    }

    private nonisolated static func command(
        from row: Row,
        id: String,
        attachmentRows: [Row]) throws -> OpenClawChatOutboxCommand
    {
        let attachments = attachmentRows.map { attachmentRow in
            OpenClawChatOutboxAttachment(
                type: attachmentRow["type"],
                mimeType: attachmentRow["mime_type"],
                fileName: attachmentRow["file_name"],
                data: attachmentRow["payload"],
                durationSeconds: attachmentRow["duration_seconds"])
        }
        let statusRaw: String = row["status"]
        guard let status = OpenClawChatOutboxCommand.Status(rawValue: statusRaw) else {
            throw DatabaseError(message: "unknown outbox status")
        }
        let lastError: String = row["last_error"]
        let expectedSettingsJSON: String? = row["expected_settings_json"]
        let queueModeRaw: String? = row["queue_mode"]
        let queueMode = queueModeRaw.flatMap(OpenClawChatQueueMode.init(rawValue:))
        guard queueModeRaw == nil || queueMode != nil else {
            throw DatabaseError(message: "unknown outbox queue mode")
        }
        return try OpenClawChatOutboxCommand(
            id: id,
            sessionKey: row["session_key"],
            deliverySessionKey: row["delivery_session_key"],
            routingContract: row["routing_contract"],
            agentID: row["agent_id"],
            branchEpoch: row["branch_epoch"],
            scopeBranchEpoch: row["scope_branch_epoch"],
            text: row["text"],
            attachments: attachments,
            thinking: row["thinking"],
            queueMode: queueMode,
            replyToId: row["reply_to_id"],
            expectedSessionSettings: Self.decodeSessionSettingsExpectation(expectedSettingsJSON),
            newChatSettings: (row["new_chat_settings_json"] as String?)
                .map(OpenClawChatSessionSettingsPatch.init(newChatSettingsJSON:)),
            createdAt: row["created_at"],
            status: status,
            attemptVersion: row["attempt_version"],
            retryCount: row["retry_count"],
            lastError: lastError.isEmpty ? nil : lastError)
    }

    nonisolated static func normalizedAgentID(_ agentID: String?) -> String {
        agentID?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    }

    private nonisolated static func ensureBranchScope(
        _ db: Database,
        gatewayID: String,
        scope: OpenClawChatOutboxScope) throws
    {
        try db.execute(
            sql: """
            INSERT OR IGNORE INTO outbox_branch_scopes(
                gateway_id, session_key, agent_id, branch_epoch, last_active_leaf_id, needs_reconciliation
            ) VALUES (?, ?, ?, 0, NULL, 0)
            """,
            arguments: [gatewayID, scope.sessionKey, scope.agentID ?? ""])
    }

    private nonisolated static func readBranchState(
        _ db: Database,
        gatewayID: String,
        scope: OpenClawChatOutboxScope) throws -> OpenClawChatOutboxBranchState
    {
        guard let row = try Row.fetchOne(
            db,
            sql: """
            SELECT branch_epoch, last_active_leaf_id, switch_pending_since, needs_reconciliation, branch_state_revision
            FROM outbox_branch_scopes
            WHERE gateway_id = ? AND session_key = ? AND agent_id = ?
            """,
            arguments: [gatewayID, scope.sessionKey, scope.agentID ?? ""])
        else { throw DatabaseError(message: "missing branch scope") }
        return OpenClawChatOutboxBranchState(
            epoch: row["branch_epoch"],
            lastActiveLeafEntryID: row["last_active_leaf_id"],
            switchPendingSince: row["switch_pending_since"],
            needsReconciliation: row["needs_reconciliation"],
            revision: row["branch_state_revision"])
    }

    /// `includingFailed` widens the count for branch-reconcile decisions: failed rows
    /// still hold a retryable idempotency identity, so a branch change must observe and
    /// park them. The mutation lease gate stays narrow — a visible failed message must
    /// not block rewind/fork/switch.
    private nonisolated static func unconfirmedCommandCount(
        _ db: Database,
        gatewayID: String,
        scope: OpenClawChatOutboxScope,
        includingFailed: Bool = false) throws -> Int
    {
        let statuses = includingFailed
            ? "'queued', 'sending', 'awaiting_confirmation', 'failed'"
            : "'queued', 'sending', 'awaiting_confirmation'"
        return try Int.fetchOne(
            db,
            sql: """
            SELECT COUNT(*) FROM outbox_commands
            WHERE gateway_id = ? AND session_key = ? AND agent_id = ?
              AND status IN (\(statuses))
            """,
            arguments: [gatewayID, scope.sessionKey, scope.agentID ?? ""]) ?? 0
    }

    private nonisolated static func expireBranchSwitchLeases(
        _ db: Database,
        gatewayID: String,
        scope: OpenClawChatOutboxScope? = nil) throws -> [OpenClawChatOutboxScope]
    {
        let cutoff = Date().timeIntervalSince1970 - 5 * 60
        let rows = try Row.fetchAll(
            db,
            sql: """
            UPDATE outbox_branch_scopes
            SET switch_pending_since = NULL, needs_reconciliation = 1,
                branch_state_revision = branch_state_revision + 1
            WHERE gateway_id = ? AND switch_pending_since <= ?
              AND (? IS NULL OR (session_key = ? AND agent_id = ?))
            RETURNING session_key, agent_id
            """,
            arguments: [gatewayID, cutoff, scope?.sessionKey, scope?.sessionKey, scope?.agentID ?? ""])
        return rows.map { row in
            OpenClawChatOutboxScope(sessionKey: row["session_key"], agentID: row["agent_id"])
        }
    }

    private nonisolated static func writeBranchState(
        _ db: Database,
        gatewayID: String,
        scope: OpenClawChatOutboxScope,
        epoch: Int,
        lastActiveLeafEntryID: String?,
        expectedRevision: Int? = nil) throws
    {
        try db.execute(
            sql: """
            UPDATE outbox_branch_scopes
            SET branch_epoch = ?, last_active_leaf_id = ?, switch_pending_since = NULL,
                needs_reconciliation = 0, branch_state_revision = branch_state_revision + 1
            WHERE gateway_id = ? AND session_key = ? AND agent_id = ?
              AND (? IS NULL OR branch_state_revision = ?)
            """,
            arguments: [
                epoch,
                lastActiveLeafEntryID,
                gatewayID,
                scope.sessionKey,
                scope.agentID ?? "",
                expectedRevision,
                expectedRevision,
            ])
        guard db.changesCount > 0 else { throw DatabaseError(message: "stale branch state") }
    }

    private nonisolated static func installConfirmedBranchChange(
        _ db: Database,
        gatewayID: String,
        scope: OpenClawChatOutboxScope,
        previousEpoch: Int,
        activeLeafEntryID: String,
        lastError: String) throws
    {
        let nextEpoch = previousEpoch + 1
        try Self.writeBranchState(
            db,
            gatewayID: gatewayID,
            scope: scope,
            epoch: nextEpoch,
            lastActiveLeafEntryID: activeLeafEntryID)
        try Self.parkPendingCommands(
            db, gatewayID: gatewayID, scope: scope, lastError: lastError, excludingEpoch: nextEpoch)
    }

    private nonisolated static func parkQueuedCommands(
        _ db: Database,
        gatewayID: String,
        scope: OpenClawChatOutboxScope,
        lastError: String) throws
    {
        try db.execute(
            sql: """
            UPDATE outbox_commands
            SET status = 'failed', last_error = CASE WHEN last_error IN (?, ?) THEN ? ELSE ? END
            WHERE gateway_id = ? AND session_key = ? AND agent_id = ?
              AND status = 'queued'
            """,
            arguments: [
                self.outboxUnconfirmedError, self.outboxExplicitUnconfirmedRetry, self.outboxUnconfirmedError,
                lastError,
                gatewayID,
                scope.sessionKey,
                scope.agentID ?? "",
            ])
    }

    private nonisolated static func parkPendingCommands(
        _ db: Database,
        gatewayID: String,
        scope: OpenClawChatOutboxScope,
        lastError: String,
        excludingEpoch: Int? = nil,
        steeringOnly: Bool = false) throws
    {
        try db.execute(
            sql: """
            UPDATE outbox_commands
            SET parked_was_accepted = CASE
                    WHEN status IN ('sending', 'awaiting_confirmation') OR had_unacknowledged_send = 1
                    THEN 1 ELSE parked_was_accepted END,
                status = 'failed', last_error = CASE WHEN last_error IN (?, ?) THEN ? ELSE ? END
            WHERE gateway_id = ? AND session_key = ? AND agent_id = ?
              AND (? IS NULL OR branch_epoch <> ?)
              AND status IN ('queued', 'sending', 'awaiting_confirmation', 'failed')
              AND (? = 0 OR (status <> 'failed' AND queue_mode = ?))
            """,
            arguments: [
                self.outboxUnconfirmedError, self.outboxExplicitUnconfirmedRetry, self.outboxUnconfirmedError,
                lastError + "\n# branch-park:" + UUID().uuidString,
                gatewayID,
                scope.sessionKey,
                scope.agentID ?? "",
                excludingEpoch,
                excludingEpoch,
                steeringOnly,
                OpenClawChatQueueMode.steer.rawValue,
            ])
    }
}

extension OpenClawChatSQLiteTranscriptCache {
    static func boundedSessions(_ sessions: [OpenClawChatSessionEntry]) -> [OpenClawChatSessionEntry] {
        guard sessions.count > self.maxCachedSessions else { return sessions }
        return Array(
            sessions
                .sorted { ($0.updatedAt ?? 0) > ($1.updatedAt ?? 0) }
                .prefix(self.maxCachedSessions))
    }

    private nonisolated static func sessionsOwnedBy(
        _ sessions: [OpenClawChatSessionEntry],
        agentID: String) -> [OpenClawChatSessionEntry]?
    {
        guard !agentID.isEmpty else { return sessions }
        var owned: [OpenClawChatSessionEntry] = []
        owned.reserveCapacity(sessions.count)
        for var session in sessions {
            let rowAgentID = self.normalizedAgentID(session.agentId)
            let keyAgentID = self.normalizedAgentID(OpenClawChatSessionKey.agentID(from: session.key))
            guard rowAgentID.isEmpty || rowAgentID == agentID,
                  keyAgentID.isEmpty || keyAgentID == agentID
            else { return nil }
            // The request owner is authoritative for bare and global keys.
            session.agentId = agentID
            owned.append(session)
        }
        return owned
    }

    private static func attachmentByteCount(_ attachments: [OpenClawChatOutboxAttachment]) -> Int? {
        var total = 0
        for attachment in attachments {
            let (next, overflow) = total.addingReportingOverflow(attachment.data.count)
            guard !overflow else { return nil }
            total = next
        }
        return total
    }

    static func canEnqueueAttachmentBytes(commandBytes: Int, queuedBytes: Int) -> Bool {
        guard commandBytes >= 0,
              queuedBytes >= 0,
              commandBytes <= self.maxAttachmentBytesPerCommand
        else { return false }
        return queuedBytes <= self.maxQueuedAttachmentBytes - commandBytes
    }

    static func makeCacheEncoder() -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return encoder
    }

    private static func encodeJSON(_ value: some Encodable) throws -> String {
        try String(bytes: self.makeCacheEncoder().encode(value), encoding: .utf8)!
    }
}
