import CryptoKit
import Foundation
import GRDB
import OpenClawKit

extension OpenClawClientDatabases {
    static func registerWatchMessageJournalMigration(_ migrator: inout DatabaseMigrator) {
        migrator.registerMigration("client-state-watch-message-journal-v9") { db in
            try db.execute(sql: """
            ALTER TABLE gateway_routing_identity ADD COLUMN watch_route_generation TEXT;
            CREATE TABLE watch_message_journal(
                command_id TEXT NOT NULL PRIMARY KEY,
                gateway_id TEXT,
                route_generation TEXT,
                kind TEXT,
                command_json TEXT,
                command_fingerprint BLOB,
                legacy_text TEXT,
                submitted_at_ms INTEGER,
                admitted_at_ms INTEGER NOT NULL,
                expires_at_ms INTEGER,
                phase TEXT NOT NULL CHECK(phase IN (
                    'queued', 'sending', 'accepted', 'receiptReady',
                    'received', 'needsReview', 'tombstone'
                )),
                receipt_destination TEXT NOT NULL CHECK(receipt_destination IN ('watch', 'phone')),
                attempt_version INTEGER NOT NULL DEFAULT 0,
                accepted_run_id TEXT,
                receipt_json TEXT,
                CHECK(command_json IS NULL OR (
                    gateway_id IS NOT NULL AND route_generation IS NOT NULL
                    AND expires_at_ms IS NOT NULL AND kind IS NOT NULL
                ))
            );
            CREATE INDEX watch_message_journal_delivery
                ON watch_message_journal(gateway_id, route_generation, phase, admitted_at_ms);
            CREATE INDEX watch_message_journal_expiry ON watch_message_journal(expires_at_ms);
            CREATE TRIGGER watch_message_forget
            AFTER UPDATE OF cleanup_phase ON forgotten_gateways
            WHEN NEW.cleanup_phase = 2 AND NEW.gateway_id IS NOT NULL
            BEGIN
                DELETE FROM watch_message_journal WHERE gateway_id = NEW.gateway_id;
            END;
            """)
        }
        migrator.registerMigration("client-state-watch-message-legacy-receipts-v1") { db in
            try db.execute(sql: """
            CREATE TABLE watch_message_legacy_imports(
                command_id_hash TEXT NOT NULL PRIMARY KEY,
                content_hash TEXT
            );
            """)
        }
    }
}

extension OpenClawWatchMessageJournal {
    static let legacyImportIdentifier = "client-state-watch-message-defaults-import-v1"

    /// Reconcile every captured snapshot: an older app may write again after import.
    /// Hash-only receipts survive Forget and never grant permission to send.
    @discardableResult
    public func importLegacy(
        _ prepared: OpenClawWatchMessageLegacyImport, nowMs: Int64) throws -> [OpenClawWatchMessageEntry]
    {
        guard nowMs >= 0, nowMs <= Int64.max - OpenClawWatchChatDeliveryCodec.lifetimeMs else {
            throw OpenClawWatchChatDeliveryError(code: "clock_error", message: "Check the date and time on iPhone.")
        }
        var recent: [String] = []
        for id in prepared.recentMessageIDs {
            recent.removeAll { $0.utf8.elementsEqual(id.utf8) }
            recent.append(id)
        }
        let recentIDs = recent.suffix(128).map { ($0, Self.legacyIDHash($0)) }
        let retiredIDs = Set(recentIDs.map(\.1))
        let messages = prepared.messages.map { ($0, Self.legacyIDHash($0.id), Self.legacyContentHash($0)) }
        var lastBodyByID = [String: String]()
        var conflictingIDs = Set<String>()
        for (_, idHash, bodyHash) in messages {
            if let previous = lastBodyByID.updateValue(bodyHash, forKey: idHash), previous != bodyHash {
                conflictingIDs.insert(idHash)
            }
        }
        return try self.queue.write { db in
            var disputed = try Set(String.fetchAll(db, sql: """
            SELECT DISTINCT substr(command_id_hash, 6, 64) FROM watch_message_legacy_imports
            WHERE command_id_hash GLOB 'held:*'
            """)).union(conflictingIDs)
            var importedIDs = Set<String>()
            var matchingRetirements = Set<String>()
            for (message, idHash, contentHash) in messages {
                let retired = retiredIDs.contains(idHash)
                var hold = false
                let receipt = try Row.fetchOne(
                    db,
                    sql: "SELECT content_hash FROM watch_message_legacy_imports WHERE command_id_hash = ?",
                    arguments: [idHash])
                if let original: String = receipt?["content_hash"] {
                    if original == contentHash {
                        if retired { matchingRetirements.insert(idHash) }
                        continue
                    }
                    hold = true
                } else {
                    let saved = try Row.fetchOne(
                        db,
                        sql: """
                        SELECT gateway_id, submitted_at_ms,
                               CASE WHEN phase = 'needsReview' AND kind IS NULL AND command_json IS NULL
                                    AND receipt_json IS NULL THEN legacy_text END AS review_text,
                               phase = 'tombstone' AND gateway_id IS NULL AND receipt_json IS NULL
                               AND command_json IS NULL AS retired
                        FROM watch_message_journal WHERE command_id = ?
                        """,
                        arguments: [message.id])
                    var originalHash: String? = contentHash
                    if let saved, let text: String = saved["review_text"] {
                        let original = OpenClawWatchMessageLegacyImport.Message(
                            id: message.id,
                            gatewayStableID: saved["gateway_id"],
                            text: text,
                            submittedAtMs: saved["submitted_at_ms"])
                        originalHash = Self.legacyContentHash(original)
                        hold = originalHash != contentHash
                    } else if let saved {
                        if saved["retired"] as Bool {
                            originalHash = nil
                            hold = disputed.contains(idHash)
                        } else {
                            hold = true
                        }
                    } else if retired || receipt != nil {
                        hold = disputed.contains(idHash)
                    } else {
                        if let gatewayID = message.gatewayStableID {
                            hold = try Table("forgotten_gateways")
                                .exists(db, key: OpenClawClientDatabases.gatewayIdentityHash(gatewayID))
                        }
                        if !hold { try Self.saveLegacyText(db, message, heldReceipt: nil, nowMs: nowMs) }
                    }
                    if receipt == nil {
                        try db.execute(
                            sql: """
                            INSERT INTO watch_message_legacy_imports(command_id_hash, content_hash) VALUES (?, ?)
                            """,
                            arguments: [idHash, originalHash])
                        importedIDs.insert(idHash)
                    }
                }
                if hold {
                    disputed.insert(idHash)
                    try Self.saveLegacyText(db, message, heldReceipt: "held:\(idHash):\(contentHash)", nowMs: nowMs)
                }
            }
            try Self.protectDisputedOriginals(db, disputed: disputed)
            for (id, idHash) in recentIDs {
                try db.execute(
                    sql: "INSERT OR IGNORE INTO watch_message_legacy_imports(command_id_hash) VALUES (?)",
                    arguments: [idHash])
                let firstImport = db.changesCount > 0 || importedIDs.contains(idHash)
                let matchesOriginal = matchingRetirements.contains(idHash) && !conflictingIDs.contains(idHash)
                try db.execute(
                    sql: """
                    DELETE FROM watch_message_journal WHERE phase = 'needsReview'
                      AND ((command_id = ? AND (kind IS NULL OR (? AND kind GLOB 'legacyReservation:*')))
                        OR (? AND kind = ?))
                    """,
                    arguments: [id, matchesOriginal, matchesOriginal, "legacyOriginal:\(idHash)"])
                guard firstImport || db.changesCount > 0 else { continue }
                try db.execute(
                    sql: """
                    INSERT OR IGNORE INTO watch_message_journal(
                        command_id, admitted_at_ms, expires_at_ms, phase, receipt_destination
                    ) VALUES (?, ?, ?, 'tombstone', 'phone')
                    """,
                    arguments: [id, nowMs, nowMs + OpenClawWatchChatDeliveryCodec.lifetimeMs])
            }
            try db.execute(
                sql: "INSERT OR IGNORE INTO grdb_migrations(identifier) VALUES (?)",
                arguments: [Self.legacyImportIdentifier])
            for gatewayID in try String.fetchAll(db, sql: """
            SELECT DISTINCT gateway_id FROM watch_message_journal
            WHERE kind = 'legacyRecovery' AND gateway_id IS NOT NULL
            """) {
                try db.execute(
                    sql: """
                    UPDATE watch_message_journal SET gateway_id = NULL, kind = ?
                    WHERE kind = 'legacyRecovery' AND gateway_id = ?
                    """,
                    arguments: [OpenClawWatchMessageEntry.legacyRecoveryKind(gatewayID), gatewayID])
            }
            return try Row.fetchAll(db, sql: """
            SELECT * FROM watch_message_journal
            WHERE kind = 'legacyRecovery' OR kind GLOB 'legacyRecovery:*' ORDER BY rowid
            """).map(Self.decode)
        }
    }

    private static func protectDisputedOriginals(_ db: Database, disputed: Set<String>) throws {
        guard !disputed.isEmpty else { return }
        let originals = try String.fetchAll(db, sql: """
        SELECT command_id FROM watch_message_journal WHERE phase = 'needsReview' AND kind IS NULL
        """)
        for id in originals {
            let idHash = Self.legacyIDHash(id)
            guard disputed.contains(idHash) else { continue }
            let localID = UUID().uuidString
            try db.execute(
                sql: "UPDATE watch_message_journal SET command_id = ?, kind = ? WHERE command_id = ?",
                arguments: [localID, "legacyOriginal:\(idHash)", id])
            try db.execute(
                sql: """
                INSERT INTO watch_message_journal(
                    command_id, gateway_id, kind, admitted_at_ms, phase, receipt_destination)
                SELECT ?, gateway_id, ?, admitted_at_ms, 'needsReview', 'phone' FROM watch_message_journal
                WHERE command_id = ?
                """,
                arguments: [id, "legacyReservation:\(localID)", localID])
        }
        try db.execute(sql: """
        DELETE FROM watch_message_journal AS reservation WHERE kind GLOB 'legacyReservation:*'
        AND NOT EXISTS (SELECT 1 FROM watch_message_journal
            WHERE command_id = substr(reservation.kind, length('legacyReservation:') + 1))
        """)
    }

    private static func saveLegacyText(
        _ db: Database, _ message: OpenClawWatchMessageLegacyImport.Message, heldReceipt: String?, nowMs: Int64) throws
    {
        var localID = message.id
        var kind: String?
        if let heldReceipt {
            try db.execute(
                sql: "INSERT OR IGNORE INTO watch_message_legacy_imports(command_id_hash) VALUES (?)",
                arguments: [heldReceipt])
            guard db.changesCount > 0 else { return }
            localID = UUID().uuidString
            kind = OpenClawWatchMessageEntry.legacyRecoveryKind(message.gatewayStableID)
        }
        try db.execute(
            sql: """
            INSERT INTO watch_message_journal(
                command_id, gateway_id, kind, legacy_text, submitted_at_ms, admitted_at_ms, phase, receipt_destination
            ) VALUES (?, ?, ?, ?, ?, ?, 'needsReview', 'phone')
            """,
            arguments: [
                localID,
                heldReceipt == nil ? message.gatewayStableID : nil,
                kind,
                message.text,
                message.submittedAtMs,
                nowMs,
            ])
    }

    static func legacyIDHash(_ id: String) -> String {
        SHA256.hash(data: Data(id.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private static func legacyContentHash(_ message: OpenClawWatchMessageLegacyImport.Message) -> String {
        var bytes = Data()
        // Presence and byte lengths distinguish nil, empty, zero and embedded separators.
        for field in [message.id, message.gatewayStableID, message.text, message.submittedAtMs.map(String.init)] {
            guard let field else {
                bytes.append(0)
                continue
            }
            bytes.append(1)
            var length = UInt64(field.utf8.count).bigEndian
            withUnsafeBytes(of: &length) { bytes.append(contentsOf: $0) }
            bytes.append(contentsOf: field.utf8)
        }
        return SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    }

    static func hasImportedLegacyMessages(_ db: Database) throws -> Bool {
        try Bool.fetchOne(
            db,
            sql: "SELECT EXISTS(SELECT 1 FROM grdb_migrations WHERE identifier = ?)",
            arguments: [self.legacyImportIdentifier]) == true
    }
}
