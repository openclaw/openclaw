import Foundation
import GRDB
import OpenClawKit
import OSLog

private let onDeviceStoreLogger = Logger(subsystem: "ai.openclaw", category: "OnDeviceTurns")

/// A question the person had this device answer while OpenClaw was unreachable. The Gateway never sees it.
public struct OpenClawOnDeviceTurn: Equatable, Sendable, Identifiable {
    public let gatewayID: String
    /// The queued message's ID.
    public let id: String
    /// The canonical delivery key, because one chat can be open under an alias such as `main`.
    public let sessionKey: String
    public let agentID: String?
    public let question: String
    public let replyToID: String?
    public let answer: String
    /// Seconds since 1970.
    public let askedAt: Double
    /// The last recorded message above the question. A rewind or another branch without it does not show the turn.
    let afterMessageID: String
    /// False when part of the chat did not fit in the model or was not loaded on this device.
    public let readWholeChat: Bool
    var questionMessageID = UUID()
    var answerMessageID = UUID()

    var outboxKey: String {
        OpenClawChatViewModel.outboxUserIdempotencyKey(self.id)
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.id == rhs.id && lhs.answer == rhs.answer && lhs.questionMessageID == rhs.questionMessageID
    }
}

/// One chat's saved turns, read before the first frame so they do not appear after it.
public struct OpenClawOnDeviceTurns: Sendable {
    let gatewayID: String
    let sessionKey: String
    let turns: [OpenClawOnDeviceTurn]
}

/// A queued message taken for an answer on this device.
struct OnDeviceQuestion: Sendable {
    let id: String
    let sessionKey: String
    let agentID: String?
    let text: String
    let replyToID: String?
    let askedAt: Double
}

/// The queued message being answered on this device. In memory only, so after a crash it is simply queued again.
final class OnDeviceOutboxHold: @unchecked Sendable {
    private let lock = NSLock()
    private var held: (gatewayID: String, commandID: String)?

    func commandID(gatewayID: String) -> String? {
        self.lock.withLock { self.held?.gatewayID == gatewayID ? self.held?.commandID : nil }
    }

    fileprivate func take(_ commandID: String, gatewayID: String) -> Bool {
        self.lock.withLock {
            guard self.held == nil else { return false }
            self.held = (gatewayID, commandID)
            return true
        }
    }

    fileprivate func release(_ commandID: String, gatewayID: String) {
        self.lock.withLock {
            if let held = self.held, held == (gatewayID, commandID) { self.held = nil }
        }
    }
}

extension OpenClawChatSQLiteTranscriptCache {
    /// Keeps a queued message, and later ones in the same chat, from being sent while this device answers it.
    /// Refused once a send was attempted: the Gateway may already be answering that message.
    func holdForOnDeviceAnswer(id: String) async -> OnDeviceQuestion? {
        guard !self.isRetired else { return nil }
        let gatewayID = self.gatewayID
        let hold = self.databases.onDeviceHold
        do {
            return try await self.databases.stateQueue.write { db in
                guard let row = try Row.fetchOne(
                    db,
                    sql: """
                    SELECT delivery_session_key, agent_id, text, reply_to_id, created_at FROM outbox_commands
                    WHERE gateway_id = ? AND client_uuid = ? AND status = 'queued' AND attempt_version = 1
                      AND retry_count = 0 AND had_unacknowledged_send = 0 AND last_error = ''
                      AND attachment_bytes = 0 AND new_chat_settings_json IS NULL
                    """,
                    arguments: [gatewayID, id]),
                    hold.take(id, gatewayID: gatewayID)
                else { return nil }
                return OnDeviceQuestion(
                    id: id,
                    sessionKey: row["delivery_session_key"],
                    agentID: (row["agent_id"] as String).trimmedNonEmpty,
                    text: row["text"],
                    replyToID: row["reply_to_id"],
                    askedAt: row["created_at"])
            }
        } catch {
            onDeviceStoreLogger.error("hold failed: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    func releaseOnDeviceHold(id: String) {
        self.databases.onDeviceHold.release(id, gatewayID: self.gatewayID)
    }

    /// Replaces the queued message in one transaction. False when the message is already gone.
    func finishOnDeviceAnswer(_ turn: OpenClawOnDeviceTurn) async throws -> Bool {
        let gatewayID = self.gatewayID
        defer { self.releaseOnDeviceHold(id: turn.id) }
        guard !self.isRetired else { return false }
        do {
            return try await self.databases.stateQueue.write { db in
                try db.execute(
                    sql: "DELETE FROM outbox_commands WHERE gateway_id = ? AND client_uuid = ? AND status = 'queued'",
                    arguments: [gatewayID, turn.id])
                guard db.changesCount > 0 else { return false }
                try db.execute(
                    sql: """
                    INSERT INTO on_device_turns(
                        gateway_id, id, session_key, agent_id, question, reply_to_id, answer, asked_at,
                        after_message_id, read_whole_chat
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    arguments: [
                        gatewayID, turn.id, turn.sessionKey, turn.agentID ?? "", turn.question, turn.replyToID,
                        turn.answer, turn.askedAt, turn.afterMessageID, turn.readWholeChat,
                    ])
                return true
            }
        } catch {
            onDeviceStoreLogger.error("save failed: \(error.localizedDescription, privacy: .public)")
            throw error
        }
    }

    func announceOnDeviceAnswer(id: String) {
        self.outboxChangeHub.yield(.canceled(gatewayID: self.gatewayID, id: id))
    }

    func loadOnDeviceTurns(sessionKey: String) async -> [OpenClawOnDeviceTurn]? {
        guard !self.isRetired else { return nil }
        let gatewayID = self.gatewayID
        do {
            return try await self.databases.stateQueue.read { db in
                try Row.fetchAll(
                    db,
                    sql: """
                    SELECT * FROM on_device_turns WHERE gateway_id = ? AND session_key = ? ORDER BY asked_at, rowid
                    """,
                    arguments: [gatewayID, sessionKey]).map { row in
                    OpenClawOnDeviceTurn(
                        gatewayID: gatewayID,
                        id: row["id"],
                        sessionKey: row["session_key"],
                        agentID: (row["agent_id"] as String).trimmedNonEmpty,
                        question: row["question"],
                        replyToID: row["reply_to_id"],
                        answer: row["answer"],
                        askedAt: row["asked_at"],
                        afterMessageID: row["after_message_id"],
                        readWholeChat: row["read_whole_chat"])
                }
            }
        } catch {
            onDeviceStoreLogger.error("load failed: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    func deleteOnDeviceTurn(id: String) async -> Bool {
        guard !self.isRetired else { return false }
        let gatewayID = self.gatewayID
        do {
            try await self.databases.stateQueue.write { db in
                try Self.deleteOnDeviceTurn(id, in: db, gatewayID: gatewayID)
            }
            return true
        } catch {
            onDeviceStoreLogger.error("delete failed: \(error.localizedDescription, privacy: .public)")
            return false
        }
    }

    func deleteOnDeviceTurns(sessionKey: String, agentID: String?) async {
        guard !self.isRetired else { return }
        let gatewayID = self.gatewayID
        try? await self.databases.stateQueue.write { db in
            try db.execute(
                sql: """
                DELETE FROM on_device_turns
                WHERE gateway_id = ?1 AND session_key = ?2 AND (?3 IS NULL OR agent_id IN ('', ?3))
                """,
                arguments: [gatewayID, sessionKey, agentID?.lowercased()])
        }
    }

    nonisolated static func deleteOnDeviceTurn(_ id: String, in db: Database, gatewayID: String) throws {
        try db.execute(
            sql: "DELETE FROM on_device_turns WHERE gateway_id = ? AND id = ?",
            arguments: [gatewayID, id])
    }
}
