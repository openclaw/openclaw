import Foundation
import GRDB
import OSLog

private let cacheLogger = Logger(subsystem: "ai.openclaw", category: "OpenClawChatTranscriptCache")

extension OpenClawChatSQLiteTranscriptCache {
    public func storeCanonicalTranscript(
        sessionKey: String,
        agentID: String?,
        messages: [OpenClawChatMessage],
        canonicalMessageIdempotencyKeys: Set<String>) async
    {
        await self.storeCanonicalTranscript(
            sessionKey: sessionKey,
            agentID: agentID,
            messages: messages,
            canonicalMessageIdempotencyKeys: canonicalMessageIdempotencyKeys,
            confirmedOlderIDs: [])
    }

    func storeCanonicalTranscript(
        sessionKey: String,
        agentID: String?,
        messages: [OpenClawChatMessage],
        canonicalMessageIdempotencyKeys: Set<String>,
        confirmedOlderIDs: Set<UUID>) async
    {
        self.observeCanonicalMessageIdempotencyKeys(canonicalMessageIdempotencyKeys)
        // Every local user echo uses the `<runId>:user` convention. Requiring
        // explicit gateway proof also rejects a canceled echo captured by an
        // overlapping history reconciliation before its state row was deleted.
        guard !self.isRetired else { return }
        let canonicalOnly = Array(messages.reversed().lazy.filter { message in
            if confirmedOlderIDs.contains(message.id) { return true }
            guard let key = message.idempotencyKey,
                  key.hasSuffix(":user"),
                  message.role.lowercased() == "user"
            else { return true }
            return canonicalMessageIdempotencyKeys.contains(key)
        }.prefix(Self.maxCachedMessagesPerSession).reversed())
        let normalizedAgentID = Self.normalizedAgentID(agentID)
        let gatewayID = self.gatewayID
        do {
            try await self.databases.cacheQueue.write { db in
                let encoder = Self.makeCacheEncoder()
                let records = try Self.cacheableMessages(canonicalOnly).map { try Self.encodedTranscriptRecord(
                    $0,
                    encoder: encoder) }
                try Self.replaceTranscript(
                    db,
                    gatewayID: gatewayID,
                    sessionKey: sessionKey,
                    agentID: normalizedAgentID,
                    messages: records)
            }
            #if os(iOS)
            try? await self.discardRecentPage(sessionKey: sessionKey, agentID: agentID, scope: nil)
            #endif
        } catch {
            cacheLogger.error("gateway transcript cache write failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    public func mergeCanonicalTranscriptMessage(
        sessionKey: String,
        agentID: String?,
        message: OpenClawChatMessage,
        canonicalMessageIdempotencyKey: String) async
    {
        self.observeCanonicalMessageIdempotencyKeys([canonicalMessageIdempotencyKey])
        guard !self.isRetired else { return }
        let normalizedAgentID = Self.normalizedAgentID(agentID)
        let gatewayID = self.gatewayID
        do {
            try await self.databases.cacheQueue.write { db in
                let scope = [gatewayID, sessionKey, normalizedAgentID]
                let partition = scope.map { Data($0.utf8) }
                let rows = try Row.fetchAll(db, sql: Self.transcriptRowsSQL, arguments: StatementArguments(scope))
                let decoder = self.databases.cacheDecoder
                var cached = rows.compactMap { row -> TranscriptRecord? in
                    let payload: Data = row["payload_json"]
                    guard let stored = try? self.databases.decodedTranscriptMessages.message(
                        rowID: row["rowid"], partition: partition, json: payload, decoder: decoder) else { return nil }
                    return TranscriptRecord(
                        timestamp: stored.timestamp,
                        idempotencyKey: stored.idempotencyKey,
                        json: payload)
                }
                let incoming = try Self.encodedTranscriptRecord(
                    Self.cacheableMessage(message),
                    encoder: Self.makeCacheEncoder())
                var insertion: Int?
                if let index = cached.firstIndex(where: {
                    $0.idempotencyKey?.trimmingCharacters(in: .whitespacesAndNewlines) ==
                        canonicalMessageIdempotencyKey
                }) {
                    cached[index] = incoming
                } else {
                    let index = message.timestamp.flatMap { timestamp in
                        cached.firstIndex { ($0.timestamp ?? .greatestFiniteMagnitude) > timestamp }
                    } ?? cached.endIndex
                    if !cached.isEmpty, cached.count == rows.count {
                        if cached.count < Self.maxCachedMessagesPerSession {
                            insertion = index
                        } else if cached.count == Self.maxCachedMessagesPerSession, index > 0 {
                            insertion = index - 1
                        }
                    }
                    cached.insert(incoming, at: index)
                }
                try Self.replaceTranscript(
                    db,
                    gatewayID: gatewayID,
                    sessionKey: sessionKey,
                    agentID: normalizedAgentID,
                    messages: Array(cached.suffix(Self.maxCachedMessagesPerSession)),
                    existingRows: rows,
                    insertion: insertion)
            }
            #if os(iOS)
            try? await self.discardRecentPage(sessionKey: sessionKey, agentID: agentID, scope: nil)
            #endif
        } catch {
            cacheLogger.error("gateway transcript cache merge failed: \(error.localizedDescription, privacy: .public)")
        }
    }
}

extension OpenClawChatSQLiteTranscriptCache {
    private struct TranscriptRecord {
        let timestamp: Double?
        let idempotencyKey: String?
        let json: Data

        func insert(_ db: Database, scope: StatementArguments, position: Int64) throws {
            try db.execute(sql: """
            INSERT INTO cached_messages(
                gateway_id, session_key, agent_id, position, timestamp_ms, idempotency_key, payload_json
            ) VALUES (?, ?, ?, ?, ?, ?, CAST(? AS TEXT))
            """, arguments: scope + [position, self.timestamp, self.idempotencyKey, self.json])
        }

        func update(_ db: Database, rowID: Int64, position: Int64) throws {
            try db.execute(sql: """
            UPDATE cached_messages
            SET position = ?, timestamp_ms = ?, idempotency_key = ?, payload_json = CAST(? AS TEXT)
            WHERE rowid = ?
            """, arguments: [position, self.timestamp, self.idempotencyKey, self.json, rowID])
        }
    }

    /// Positions are integer sort keys. Leave room for late confirmations without moving their neighbors.
    private static let positionStep: Int64 = 1024

    private static func encodedTranscriptRecord(
        _ message: OpenClawChatMessage,
        encoder: JSONEncoder) throws -> TranscriptRecord
    {
        try TranscriptRecord(
            timestamp: message.timestamp,
            idempotencyKey: message.idempotencyKey,
            json: encoder.encode(message))
    }

    private static let transcriptRowsSQL = """
    SELECT rowid, position, CAST(payload_json AS BLOB) AS payload_json FROM cached_messages
    WHERE gateway_id = ? AND session_key = ? AND agent_id = ? ORDER BY position
    """

    private nonisolated static func replaceTranscript(
        _ db: Database,
        gatewayID: String,
        sessionKey: String,
        agentID: String,
        messages bounded: [TranscriptRecord],
        existingRows: [Row]? = nil,
        insertion: Int? = nil) throws
    {
        let scope: StatementArguments = [gatewayID, sessionKey, agentID]
        guard !bounded.isEmpty else {
            try db.execute(sql: """
            DELETE FROM cached_transcripts WHERE gateway_id = ? AND session_key = ? AND agent_id = ?
            """, arguments: scope)
            return
        }
        let previous = try existingRows ?? Row.fetchAll(db, sql: Self.transcriptRowsSQL, arguments: scope)
        // Promote another conversation for offline retention, but not one that is already first.
        try db.execute(sql: """
        INSERT INTO cached_transcripts(gateway_id, session_key, agent_id, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(gateway_id, session_key, agent_id) DO UPDATE SET updated_at = excluded.updated_at
        WHERE cached_transcripts.rowid != (
            SELECT rowid FROM cached_transcripts WHERE gateway_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1
        )
        """, arguments: [gatewayID, sessionKey, agentID, Date().timeIntervalSince1970, gatewayID])

        let positions: [Int64] = previous.map { $0["position"] }
        let rollingInsertion = previous.count == bounded.count ? insertion : nil
        if let index = insertion {
            let slot = rollingInsertion == nil ? index : index + 1
            let position: Int64?
            if index == 0 {
                position = slot == 0 ? positions[0] - self.positionStep : positions[0]
            } else if slot == positions.count {
                position = positions[slot - 1] + self.positionStep
            } else {
                let lower = positions[slot - 1]
                let gap = positions[slot] - lower
                position = gap > 1 ? lower + gap / 2 : nil
            }
            if let position {
                if rollingInsertion == nil {
                    try bounded[index].insert(db, scope: scope, position: position)
                } else {
                    try bounded[index].update(db, rowID: previous[0]["rowid"], position: position)
                }
                return
            }
        }
        let payloads: [Data] = previous.map { $0["payload_json"] }
        // A full rolling window keeps its overlapping rows in place. Reuse evicted slots
        // at the tail instead of renumbering every surviving message.
        var shift = 0
        if let index = rollingInsertion {
            // Older caches can have consecutive sort keys. Rewrite the shorter side of the insertion.
            shift = previous.count - index < index + 1 ? 1 : 0
        } else if previous.count == self.maxCachedMessagesPerSession, previous.count == bounded.count {
            let last = payloads.count - 1
            let offset = payloads.firstIndex(of: bounded[0].json) ??
                bounded.lastIndex(where: { $0.json == payloads[last] }).map { last - $0 }
            if let offset, offset > 0 {
                func retainedBytes(shifting by: Int) -> Int {
                    zip(payloads.dropFirst(by), bounded).reduce(0) { total, pair in
                        total + (pair.0 == pair.1.json ? pair.0.count : 0)
                    }
                }
                if retainedBytes(shifting: offset) > retainedBytes(shifting: 0) {
                    shift = offset
                }
            }
        }
        for (index, message) in bounded.enumerated() {
            let offset = index + shift
            if index < previous.count {
                let slot = offset % previous.count
                let moved = offset >= previous.count
                guard moved || payloads[slot] != message.json else { continue }
                let position = moved ? positions[previous.count - 1] + Int64(slot + 1) * self
                    .positionStep : positions[slot]
                try message.update(db, rowID: previous[slot]["rowid"], position: position)
            } else {
                let position = (positions.last ?? -self.positionStep) + Int64(index - positions.count + 1) * self
                    .positionStep
                try message.insert(db, scope: scope, position: position)
            }
        }
        if previous.count > bounded.count {
            try db.execute(sql: """
            DELETE FROM cached_messages WHERE gateway_id = ? AND session_key = ? AND agent_id = ? AND position >= ?
            """, arguments: [gatewayID, sessionKey, agentID, positions[bounded.count]])
        }
        guard previous.isEmpty else { return }
        try db.execute(
            sql: """
            DELETE FROM cached_transcripts
            WHERE rowid IN (
                SELECT rowid FROM cached_transcripts
                WHERE gateway_id = ?
                ORDER BY updated_at DESC, rowid DESC
                LIMIT -1 OFFSET ?
            )
            """,
            arguments: [gatewayID, self.maxCachedTranscripts])
    }
}
