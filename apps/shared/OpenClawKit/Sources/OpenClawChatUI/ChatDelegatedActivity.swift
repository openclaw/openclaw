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

struct ChatLiveWake: Equatable {
    let id = UUID()
    let runID: String
    let source: String
    let at: Double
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
        liveWake: ChatLiveWake? = nil,
        isWakeRunning: Bool = false,
        isVisible: (OpenClawChatMessage) -> Bool) -> [ChatTranscriptRow]
    {
        guard liveWake != nil || rows.contains(where: { row in
            guard let message = row.workMessage else { return false }
            return message.resumesProjectedTurn || message.subagentCompletionReceipts != nil ||
                message.hasConfirmedSessionsYield || ChatTaskNotice.finishedChildren(in: message) != nil
        }) else { return rows }

        var output: [ChatTranscriptRow] = []
        output.reserveCapacity(rows.count + 2)
        var stoppedAt: Double?
        var handoff: (run: String?, at: Double?)?
        var lastMark: (run: String?, source: String)?
        // A wake recorded on a row that isn't shown still explains the next row that is.
        var carried: (source: String, at: Double?)?
        var turnStartedAt: Double?
        var showsLiveWake = false

        func pickUp(run: String?, source: String?, resumes: Bool, at: Double?, id: UUID, elapsed: Double?) {
            if let pickup = handoff, resumes {
                // A command or restart is a separate cause; the pickup line already names the subagents.
                if let source, source == "exec" || source == "restart" {
                    output.append(.delegatedActivity(Self(
                        id: Self.lineID(for: id, salt: 0x40),
                        runID: run,
                        timestamp: at,
                        kind: .wake(source),
                        elapsed: nil)))
                }
                output.append(.delegatedActivity(Self(
                    id: Self.lineID(for: id),
                    runID: run,
                    timestamp: at,
                    kind: .resumed(yieldedAt: pickup.at, resumedAt: at),
                    elapsed: Self.interval(from: pickup.at, to: at))))
                handoff = nil
            } else if let source {
                output.append(.delegatedActivity(Self(
                    id: Self.lineID(for: id),
                    runID: run,
                    timestamp: at,
                    kind: .wake(source),
                    elapsed: elapsed)))
            }
        }

        func showLiveWake(_ wake: ChatLiveWake) {
            showsLiveWake = true
            pickUp(
                run: wake.runID,
                source: wake.source,
                resumes: handoff != nil,
                at: wake.at,
                id: wake.id,
                elapsed: Self.interval(from: stoppedAt, to: wake.at))
        }

        for row in rows {
            guard let message = row.workMessage, !row.startsTurn else {
                if row.startsTurn {
                    turnStartedAt = row.workMessage?.timestamp
                    stoppedAt = nil
                    handoff = nil
                    lastMark = nil
                    carried = nil
                }
                output.append(row)
                continue
            }
            if var children = ChatTaskNotice.finishedChildren(in: message) {
                var earlier: Self?
                if case let .delegatedActivity(line) = output.last, case let .completion(previous) = line.kind {
                    func repeats(_ old: ChatSubagentCompletion, _ new: ChatSubagentCompletion) -> Bool {
                        new.sessionKey == old.sessionKey && (new.runId == old.runId || new.outcome == old.outcome)
                    }
                    if line.runID == nil, line.elapsed == nil {
                        children = previous.filter { old in !children.contains { repeats(old, $0) } } + children
                        earlier = line
                        output.removeLast()
                    } else {
                        children.removeAll { new in previous.contains { repeats($0, new) } }
                        if children.isEmpty { continue }
                    }
                }
                output.append(.delegatedActivity(Self(
                    id: earlier?.id ?? row.id,
                    runID: nil,
                    timestamp: message.timestamp,
                    kind: .completion(children),
                    elapsed: nil)))
                continue
            }
            let receipts = message.subagentCompletionReceipts ?? []
            guard !receipts.isEmpty || isVisible(message) else {
                let isWoken = liveWake != nil && message.workRunID == liveWake?.runID
                if let liveWake, isWoken, message.hasConfirmedSessionsYield, !showsLiveWake {
                    showLiveWake(liveWake)
                    lastMark = (liveWake.runID, liveWake.source)
                    carried = nil
                }
                output.append(row)
                if carried == nil, !(isWoken && showsLiveWake), message.resumesProjectedTurn,
                   let source = message.sourceMetadata?.continuation?.source
                {
                    carried = (source, message.timestamp)
                }
                if message.hasConfirmedSessionsYield { handoff = (message.workRunID, message.timestamp) }
                continue
            }
            let run = message.workRunID
            let own = message.resumesProjectedTurn ? message.sourceMetadata?.continuation?.source : nil
            let isWoken = run != nil && run == liveWake?.runID
            let live = own == nil && carried == nil && isWoken && !showsLiveWake ? liveWake : nil
            if isWoken { showsLiveWake = true }
            let source = own ?? carried?.source ?? live?.source
            let wokenAt = own == nil ? carried?.at ?? live?.at ?? message.timestamp : message.timestamp
            carried = nil
            // Rows split from one woken message share its mark; only the first says what woke it.
            let opensWake = source.map { source in lastMark?.run != run || lastMark?.source != source } ?? false
            // The handing-off run's own closing line is not a pickup; another run or a wake is.
            let resumes = handoff != nil && message.role.lowercased() == "assistant" &&
                (source != nil || (run != nil && run != handoff?.run))
            let wakeElapsed = Self.interval(from: stoppedAt, to: wokenAt)

            pickUp(
                run: run,
                source: opensWake && (resumes || source != "subagent" || receipts.isEmpty) ? source : nil,
                resumes: resumes,
                at: live?.at ?? message.timestamp,
                id: live?.id ?? row.id,
                elapsed: wakeElapsed)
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
            lastMark = source.map { (run, $0) } ?? (isWoken ? lastMark : nil)
            stoppedAt = message.timestamp
            if message.hasConfirmedSessionsYield { handoff = (run, message.timestamp) }
        }
        if let liveWake, isWakeRunning, !showsLiveWake, liveWake.at >= turnStartedAt ?? 0 {
            showLiveWake(liveWake)
        }
        return output
    }

    private static func lineID(for id: UUID, salt: UInt8 = 0x80) -> UUID {
        var bytes = id.uuid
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
