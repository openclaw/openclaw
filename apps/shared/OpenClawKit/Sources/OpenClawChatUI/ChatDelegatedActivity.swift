import Foundation

/// One child the Gateway recorded as finished in a settle receipt (src/shared/subagent-completion.ts).
/// A missing outcome means the child finished normally.
struct ChatSubagentCompletion: Codable, Hashable, Sendable {
    let runId: String
    let sessionKey: String
    let label: String?
    let outcome: String?
}

/// Decodes each receipt entry on its own, so one malformed child never hides the others.
struct ChatLossySubagentCompletion: Decodable {
    let value: ChatSubagentCompletion?

    init(from decoder: Decoder) throws {
        let value = try? ChatSubagentCompletion(from: decoder)
        self.value = value.flatMap { completion in
            completion.runId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                completion.sessionKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : completion
        }
    }
}

extension OpenClawChatMessage {
    /// The children a settle receipt names, only on the receipt row itself (web messageSubagentCompletions).
    var subagentCompletionReceipts: [ChatSubagentCompletion]? {
        guard self.role.lowercased() == "assistant", let completions = self.subagentCompletions,
              !completions.isEmpty, self.content.contains(where: { $0.type == "subagent_completion" })
        else { return nil }
        return completions
    }
}

/// A line that says what brought work back into the turn: subagents that finished, a Gateway wake,
/// or the pickup after a `sessions_yield` handoff (web chat-subagent-completion.tsx,
/// chat-handoff-sessions.tsx). Every fact comes from a recorded row; an interval needs both times.
struct ChatDelegatedActivity: Hashable {
    enum Kind: Hashable {
        /// Children that finished, from the Gateway's settle receipt.
        case completion([ChatSubagentCompletion])
        /// The Gateway woke the turn without a message: "exec", "restart" or "subagent".
        case wake(String)
        /// The turn picked up after it handed work off. The window names the children it waited on.
        case resumed(yieldedAt: Double?, resumedAt: Double?)
    }

    let id: UUID
    let runID: String?
    let timestamp: Double?
    let kind: Kind
    /// Milliseconds between the row that stopped and the row that picked up, when both were recorded.
    let elapsed: Double?

    /// Places the lines in a prepared transcript. A receipt row becomes its completion line; wake and
    /// resume lines sit directly above the row that picked up. A new message from the person ends the turn,
    /// so nothing before it supplies a time or a handoff.
    static func inserting(
        in rows: [ChatTranscriptRow],
        isVisible: (OpenClawChatMessage) -> Bool) -> [ChatTranscriptRow]
    {
        guard rows.contains(where: { row in
            guard let message = row.workMessage else { return false }
            return message.resumesProjectedTurn || message.subagentCompletionReceipts != nil ||
                message.hasConfirmedSessionsYield
        }) else { return rows }

        var output: [ChatTranscriptRow] = []
        output.reserveCapacity(rows.count + 2)
        var stoppedAt: Double?
        var handoff: (run: String?, at: Double?)?
        var lastMark: (run: String?, source: String)?
        // A wake recorded on a row that isn't shown still explains the next row that is.
        var carried: (source: String, at: Double?)?
        for row in rows {
            guard let message = row.workMessage, !row.startsTurn else {
                if row.startsTurn {
                    stoppedAt = nil
                    handoff = nil
                    lastMark = nil
                    carried = nil
                }
                output.append(row)
                continue
            }
            let receipts = message.subagentCompletionReceipts ?? []
            guard !receipts.isEmpty || isVisible(message) else {
                output.append(row)
                if carried == nil, message.resumesProjectedTurn,
                   let source = message.sourceMetadata?.continuation?.source
                {
                    carried = (source, message.timestamp)
                }
                if message.hasConfirmedSessionsYield { handoff = (message.workRunID, message.timestamp) }
                continue
            }
            let run = message.workRunID
            let own = message.resumesProjectedTurn ? message.sourceMetadata?.continuation?.source : nil
            let source = own ?? carried?.source
            let wokenAt = own == nil ? carried?.at ?? message.timestamp : message.timestamp
            carried = nil
            // Rows split from one woken message share its mark; only the first says what woke it.
            let opensWake = source.map { source in lastMark?.run != run || lastMark?.source != source } ?? false
            // The handing-off run's own closing line is not a pickup; another run or a wake is.
            let resumes = handoff != nil && message.role.lowercased() == "assistant" &&
                (source != nil || (run != nil && run != handoff?.run))
            let wakeElapsed = Self.interval(from: stoppedAt, to: wokenAt)

            if let pickup = handoff, resumes {
                // A command or restart is a separate cause; the pickup line already names the subagents.
                if opensWake, let source, source == "exec" || source == "restart" {
                    output.append(.delegatedActivity(Self(
                        id: Self.lineID(for: row, salt: 0x40),
                        runID: run,
                        timestamp: message.timestamp,
                        kind: .wake(source),
                        elapsed: nil)))
                }
                output.append(.delegatedActivity(Self(
                    id: Self.lineID(for: row),
                    runID: run,
                    timestamp: message.timestamp,
                    kind: .resumed(yieldedAt: pickup.at, resumedAt: message.timestamp),
                    elapsed: Self.interval(from: pickup.at, to: message.timestamp))))
                handoff = nil
            } else if opensWake, let source, source != "subagent" || receipts.isEmpty {
                output.append(.delegatedActivity(Self(
                    id: Self.lineID(for: row),
                    runID: run,
                    timestamp: message.timestamp,
                    kind: .wake(source),
                    elapsed: wakeElapsed)))
            }
            if receipts.isEmpty {
                output.append(row)
            } else {
                // A receipt that woke the turn already says why; it carries the wait instead of a second line.
                output.append(.delegatedActivity(Self(
                    id: row.id,
                    runID: run,
                    timestamp: message.timestamp,
                    kind: .completion(receipts),
                    elapsed: !resumes && opensWake ? wakeElapsed : nil)))
            }
            lastMark = source.map { (run, $0) }
            stoppedAt = message.timestamp
            if message.hasConfirmedSessionsYield { handoff = (run, message.timestamp) }
        }
        return output
    }

    private static func lineID(for row: ChatTranscriptRow, salt: UInt8 = 0x80) -> UUID {
        var bytes = row.id.uuid
        bytes.2 ^= salt
        return UUID(uuid: bytes)
    }

    /// The chat's direct subagents whose run overlapped the wait (web listResumedHandoffSessions). Only a
    /// complete child list can name them: a partial one would pass for the whole set.
    static func handoffChildren(
        _ children: ChatActivityChildren,
        from yieldedAt: Double?,
        to resumedAt: Double?) -> [OpenClawChatSessionEntry]
    {
        guard let yieldedAt, let resumedAt, children.load == .complete else { return [] }
        return children.rows.values.filter { row in
            let started = row.startedAt ?? row.createdAt ?? 0
            return started <= resumedAt &&
                (!ChatActivityChild.state(of: row).isFinished || (row.endedAt ?? 0) >= yieldedAt)
        }
    }

    private static func interval(from start: Double?, to end: Double?) -> Double? {
        guard let start, let end, start.isFinite, end.isFinite, start > 0, end > start else { return nil }
        return end - start
    }
}
