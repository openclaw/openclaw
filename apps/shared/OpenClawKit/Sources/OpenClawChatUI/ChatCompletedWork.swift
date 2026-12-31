import Foundation

extension ChatTranscriptRow {
    struct CompletedWork: Hashable, Identifiable {
        let anchorID: UUID
        let messages: [OpenClawChatMessage]
        let durationMilliseconds: Double?
        /// Adjacent tool-only rows of a turn that did not fold, named by what they did
        /// (web activity runs) rather than by elapsed time.
        var isActivityRun = false

        var id: UUID {
            // Keep the disclosure distinct from its anchor row, including
            // when that message also owns a visible paragraph.
            var bytes = self.anchorID.uuid
            bytes.0 ^= 0x80
            return UUID(uuid: bytes)
        }

        /// The same disclosure showing only `messages`, for presentation filters.
        func replacingMessages(_ messages: [OpenClawChatMessage]) -> Self {
            Self(
                anchorID: self.anchorID,
                messages: messages,
                durationMilliseconds: self.durationMilliseconds,
                isActivityRun: self.isActivityRun)
        }
    }

    #if os(iOS)
    /// Removes progress updates before rows are grouped, so one never bounds or joins the work around it.
    /// A row the reader still sees stays, and counts as work only while its reasoning is shown.
    static func hidingProgressUpdates(
        in rows: [Self],
        options: OpenClawChatDisplayOptions,
        activeRunIDs: Set<String> = []) -> [Self]
    {
        rows.compactMap { row in
            guard case var .message(message) = row, !row.startsTurn, message.recordsOnlyProgressUpdates
            else { return row }
            // A row that ended its run or resumed the turn still bounds the work on each side of it.
            if !message.endsRunInFailure, !message.resumesProjectedTurn,
               !options.isMessageVisible(message, activeRunIDs: activeRunIDs) { return nil }
            message.presentationHidesWork = !options.contains(.reasoning) ||
                !ChatMessageVisibleText.hasReasoning(in: message)
            return .message(message)
        }
    }
    #endif

    private var startsWorkTurn: Bool {
        if case let .historyDivider(divider) = self, case .projectMove = divider.kind { return true }
        return self.startsTurn
    }

    static func collapseCompletedWork(
        _ rows: [Self],
        runWorking: Bool,
        activeRunIDs: Set<String> = [],
        searchActive: Bool = false,
        liveToolRunIDs: Set<String> = [],
        narratedRunID: String? = nil,
        runDurations: [String: Double]? = nil,
        onNarratedStretch: ((String, [OpenClawChatMessage]) -> Void)? = nil) -> [Self]
    {
        guard !searchActive, rows.contains(where: { row in
            switch row {
            case let .message(message): message.recordsWork || message.isNestedToolActivity
            case .completedWork: true
            #if os(iOS)
            case .pluginViews: false
            #endif
            case .systemNotice, .historyDivider, .delegatedActivity: false
            }
        }) else { return rows }
        let runDurations = runDurations ?? Self.runDurations(in: rows, activeRunIDs: activeRunIDs)
        var turns: [[Self]] = []
        for row in rows {
            if turns.isEmpty || row.startsWorkTurn {
                turns.append([])
            }
            turns[turns.count - 1].append(row)
        }
        let (continuations, predecessors) = Self.continuationIndexes(in: turns)
        let ownership = Self.completedWorkOwnership(
            in: turns, continuations: continuations, predecessors: predecessors)
        let finalIndexes = ownership.finalIndexes
        var terminalReplies = turns.enumerated().map { index, turn in
            finalIndexes[index].flatMap { turn[$0].workMessage }
        }
        for index in turns.indices.reversed() {
            if terminalReplies[index] == nil, let next = continuations[index] {
                terminalReplies[index] = terminalReplies[next]
            }
        }
        var liveTurns = Set<Int>()
        for (index, turn) in turns.enumerated() {
            if (runWorking && index == turns.count - 1) || turn.contains(where: {
                $0.workMessage?.workRunID.map { activeRunIDs.contains($0) } == true
            }) {
                var cursor = index
                liveTurns.insert(cursor)
                while let previous = predecessors[cursor] {
                    liveTurns.insert(previous)
                    cursor = previous
                }
            }
        }

        return turns.enumerated().flatMap { index, turn -> [Self] in
            // A handoff's closing line describes the whole request, not one run's work. Fold only
            // turns with a model author; the provider does not decide, so unlabelled text stays
            // where it was said for every model (web hasWorkAuthor, chat-turn-presentation.ts).
            guard !liveTurns.contains(index), terminalReplies[index] != nil,
                  !turn.contains(where: { $0.workMessage?.hasConfirmedHandoff == true }),
                  Self.hasWorkAuthor(turn)
            else {
                #if os(iOS)
                if liveTurns.contains(index) {
                    // Streaming reply text ends the working indicator's tool stretch, not earlier activity groups.
                    let parts = turn.flatMap { row -> [Self] in
                        guard case let .message(message) = row, let runID = message.workRunID,
                              activeRunIDs.contains(runID) else { return [row] }
                        return message.workPresentationParts.map(Self.message)
                    }
                    // Claude CLI history rows carry no run ID. Inside the turn the narrated run's input
                    // opened (or steered into), they are that run's steps, not a separate stretch.
                    let input = turn.first?.workMessage
                    let untaggedRunID = narratedRunID.flatMap { runID in
                        input?.workRunID == runID || input?.steerTargetRunID == runID ? runID : nil
                    }
                    return Self.coalescingActivityRuns(
                        parts,
                        finished: false,
                        liveToolRunIDs: liveToolRunIDs,
                        narratedRunID: index == turns.count - 1 ? narratedRunID : nil,
                        untaggedRunID: untaggedRunID,
                        onNarratedStretch: onNarratedStretch)
                }
                // Text saved beside tool calls keeps its own row; the calls group with the work after it
                // (web coalesceToolActivityMessages, chat-tool-activity-coalesce.ts).
                return Self.coalescingActivityRuns(turn.flatMap { row -> [Self] in
                    guard case let .message(message) = row, !row.startsTurn,
                          message.content.contains(where: { $0.isToolCall || $0.isToolResult })
                    else { return [row] }
                    return message.workPresentationParts.map(Self.message)
                })
                #else
                return Self.coalescingActivityRuns(turn, finished: !liveTurns.contains(index))
                #endif
            }
            let continuationID = continuations[index].flatMap { turns[$0].first?.id }
            if ownership.fenced[index] {
                return Self.foldingNestedWork(
                    in: turn,
                    finalIndex: finalIndexes[index],
                    runID: ownership.runIDs[index],
                    continuationID: continuationID,
                    runDurations: runDurations)
            }
            return Self.coalescingActivityRuns(Self.foldingWork(
                in: turn,
                finalIndex: finalIndexes[index],
                continuationID: continuationID,
                runDurations: runDurations))
        }
    }

    /// Tool-only rows that nothing visible separates become one disclosure; a lone call stays
    /// its own row. Narration, answers, failures that ended a run and input boundaries bound a
    /// run (web coalesceActivityRuns and isActivityGroup, chat-turn-presentation.ts:494-582).
    static func coalescingActivityRuns(
        _ rows: [Self],
        finished: Bool = true,
        liveToolRunIDs: Set<String> = [],
        narratedRunID: String? = nil,
        untaggedRunID: String? = nil,
        onNarratedStretch: ((String, [OpenClawChatMessage]) -> Void)? = nil) -> [Self]
    {
        var result: [Self] = []
        var run: [OpenClawChatMessage] = []
        func runID(_ message: OpenClawChatMessage) -> String? {
            message.workRunID ?? untaggedRunID
        }
        #if os(iOS)
        var parentCalls = Set<String>()
        var groupingLaunches = false
        // Once finished, a nested call groups by its run: the dispatcher that made it has no row of its own.
        func isActivity(_ message: OpenClawChatMessage) -> Bool {
            message.isActivityRow || (message.isNestedToolActivity &&
                (runID(message).map(liveToolRunIDs.contains) == true ||
                    (message.workRunID != nil && (finished || message.content
                            .contains { $0.parentToolCallId.map(parentCalls.contains) == true }))))
        }
        #else
        func isActivity(_ message: OpenClawChatMessage) -> Bool {
            message
                .isActivityRow || (message.isNestedToolActivity && runID(message).map(liveToolRunIDs.contains) == true)
        }
        #endif
        func flush(atTail: Bool = false) {
            defer {
                run.removeAll(keepingCapacity: true)
                #if os(iOS)
                parentCalls.removeAll(keepingCapacity: true)
                groupingLaunches = false
                #endif
            }
            // Hidden yield context rides along without counting as an operation.
            let operations = run.reduce(0) { $0 + ChatToolActivity.items(message: $1).count }
            // The working claw owns the unfinished stretch; inspection still uses the complete transcript.
            if atTail, let narratedRunID, liveToolRunIDs.contains(narratedRunID),
               run.last.flatMap(runID) == narratedRunID
            {
                onNarratedStretch?(narratedRunID, run)
                return
            }
            guard operations > 1, let first = run.first else {
                result.append(contentsOf: run.map(Self.message))
                return
            }
            result.append(.completedWork(CompletedWork(
                anchorID: first.presentationID,
                messages: run,
                durationMilliseconds: nil,
                isActivityRun: true)))
        }
        for row in rows {
            #if os(iOS)
            if case let .message(message) = row, !row.startsTurn, message.isActivityRow,
               message.recordsSessionLaunch
            {
                let launches = ChatToolActivity.items(message: message).filter(\.isVisible)
                if !launches.isEmpty, launches.allSatisfy({ item in
                    item.sessionLaunch.map { $0.kind == .subagent && ($0.phase == .succeeded || $0.phase == .running) }
                        ?? false
                }) {
                    if !groupingLaunches || run.last.flatMap(runID) != runID(message) { flush() }
                    groupingLaunches = true
                    run.append(message)
                    continue
                }
            }
            if groupingLaunches { flush() }
            // Some CLI histories retain a thinking signature without any reasoning to display.
            // No visible reasoning separates the surrounding operations in a live run either.
            if !row.startsTurn, case let .message(message) = row, message.role == "assistant",
               finished || runID(message).map(liveToolRunIDs.contains) == true,
               !message.endsRunInFailure, !message.content.isEmpty,
               message.content.allSatisfy({ $0.type?.lowercased() == "thinking" && ($0.thinking ?? "").isEmpty })
            {
                continue
            }
            #endif
            // A row that starts a turn keeps its own place so turn ownership stays visible; a
            // launch or a permission refusal stays its own row and bounds the logs around it, live or finished.
            if case let .message(message) = row, isActivity(message), !row.startsTurn, !message.standsAlone {
                #if os(iOS)
                if let previous = run.last, runID(previous) != runID(message), !message.resumesProjectedTurn {
                    flush()
                }
                parentCalls.formUnion(message.content.filter(\.isToolCall).compactMap(\.id))
                #endif
                run.append(message)
                continue
            }
            flush()
            result.append(row)
        }
        #if os(iOS)
        flush(atTail: !groupingLaunches)
        #else
        flush(atTail: true)
        #endif
        return result
    }

    /// One "Worked" disclosure above the answers of a completed turn's output segment
    /// (web collapseCompletedTurnWork, chat-turn-presentation.ts:332-488). `finalIndex` is nil
    /// when a later steer turn continues this one and owns its answer.
    private static func foldingWork(
        in turn: [Self],
        finalIndex: Int?,
        continuationID: UUID?,
        runDurations: [String: Double]) -> [Self]
    {
        var start = finalIndex ?? turn.count - 1
        guard turn[start].isWorkOutput else { return turn }
        var end = start
        while start > 0, turn[start - 1].isWorkOutput {
            start -= 1
        }
        // Output after the answer belongs to it only when its run has a visible reply;
        // an independent reply-less run keeps its own activity (web :366-394).
        let replyRuns = Set(turn.compactMap { row -> String? in
            guard let message = row.workMessage, message.hasWorkReplyContent else { return nil }
            return message.workRunID
        })
        while end + 1 < turn.count, turn[end + 1].isWorkOutput {
            if let runID = turn[end + 1].workMessage?.workRunID, !replyRuns.contains(runID) { break }
            end += 1
        }
        // A later run's answer must not demote an earlier run's reply to work; a run that
        // ended in failure has no reply (web :395-414).
        let replyRunID = finalIndex.flatMap { turn[$0].workMessage?.workRunID }
        var earlierReplies = Set<Int>()
        if let finalIndex, let replyRunID {
            var answeredRuns: Set<String> = [replyRunID]
            for cursor in stride(from: finalIndex - 1, through: start, by: -1) {
                guard let message = turn[cursor].workMessage, let runID = message.workRunID,
                      !answeredRuns.contains(runID) else { continue }
                if message.endsRunInFailure {
                    answeredRuns.insert(runID)
                } else if message.isFinalReply {
                    answeredRuns.insert(runID)
                    earlierReplies.insert(cursor)
                }
            }
        }
        let failed = Self.failedAttemptCursors(in: turn)
        // Each visible answer bounds its own work. Keep later runs' tools below earlier answers.
        var projected = Array(turn[..<start])
        var lowerBound = start
        for reply in earlierReplies.sorted() {
            projected += Self.foldOutput(
                in: turn,
                range: lowerBound...reply,
                finalIndex: reply,
                continuationID: nil,
                failed: failed,
                runDurations: runDurations)
            lowerBound = reply + 1
        }
        projected += Self.foldOutput(
            in: turn,
            range: lowerBound...end,
            finalIndex: finalIndex,
            continuationID: continuationID,
            failed: failed,
            runDurations: runDurations)
        return projected + Array(turn[(end + 1)...])
    }

    private static func failedAttemptCursors(in turn: [Self]) -> Set<Int> {
        // A capped placeholder is an unresolved attempt boundary: keep its tools beside it
        // until a recovered outcome can decide (web outcomeOf maps it to a failure).
        func boundaryFailed(_ message: OpenClawChatMessage) -> Bool? {
            if message.endsRunInFailure || message.isOversizedPlaceholder { return true }
            return message.isFinalReply ? false : nil
        }
        var failed = Set<Int>()
        var unresolved = Set<Int>()
        var later: [String?: Bool] = [:]
        var followingRunID: String?
        var firstBoundary: [String: Int] = [:]
        for cursor in turn.indices {
            if let message = turn[cursor].workMessage, let runID = message.workRunID,
               firstBoundary[runID] == nil, boundaryFailed(message) != nil
            {
                firstBoundary[runID] = cursor
            }
        }
        for cursor in turn.indices.reversed() {
            guard let message = turn[cursor].workMessage else { continue }
            let runID = message.workRunID
            let ownOutcome = boundaryFailed(message)
            if let ownOutcome {
                later[runID] = ownOutcome
            }
            if ownOutcome != nil || runID != nil { followingRunID = runID }
            let settledEarlier = runID.flatMap { firstBoundary[$0] }.map { $0 < cursor } ?? false
            let untagged = settledEarlier ? nil : later[String?.none]
            switch ownOutcome ?? later[runID ?? followingRunID] ?? untagged {
            case true?: failed.insert(cursor)
            case nil: unresolved.insert(cursor)
            case false?: break
            }
        }
        var earlier: [String?: Bool] = [:]
        var previous: Bool?
        for cursor in turn.indices {
            guard let message = turn[cursor].workMessage else { continue }
            let runID = message.workRunID
            if let ownOutcome = boundaryFailed(message) {
                earlier[runID] = ownOutcome
                previous = ownOutcome
            } else if unresolved.contains(cursor),
                      (runID == nil ? previous : earlier[runID] ?? earlier[String?.none]) == true
            {
                failed.insert(cursor)
            }
        }
        return failed
    }

    private static func foldOutput(
        in turn: [Self],
        range: ClosedRange<Int>,
        finalIndex: Int?,
        continuationID: UUID?,
        failed: Set<Int>,
        runDurations: [String: Double]) -> [Self]
    {
        var segments: [[(row: Self, cursor: Int, isWork: Bool)]] = [[]]
        for cursor in range {
            guard let source = turn[cursor].workMessage else {
                segments[segments.count - 1].append((turn[cursor], cursor, false))
                continue
            }
            if source.isEmptyAssistantRow {
                continue
            }
            // Only a later answer can put a failed result inside completed work (web :420-428).
            let canFold = !failed.contains(cursor) &&
                ((finalIndex.map { cursor < $0 } ?? true) ||
                    (!source.hasUnresolvedWork && !source.endsRunInFailure))
            // Launches, permission refusals and approval reviews stay beside the answers: a reader must see what
            // started, is blocked or was reviewed.
            if canFold, cursor != finalIndex, source.foldsAsWork,
               !source.standsAlone
            {
                segments[segments.count - 1].append((turn[cursor], cursor, true))
                continue
            }
            // Answers keep their text; tools recorded inside an answer's envelope still fold.
            for part in source.workPresentationParts {
                let standsAlone = part.standsAlone
                segments[segments.count - 1].append(
                    (Self.message(part), cursor, canFold && part.isCollapsibleWork && !standsAlone))
                if standsAlone, !part.recordsSessionLaunch { segments.append([]) }
            }
        }
        // Text alone is not work: a fold needs tool activity in its output segment (calls,
        // results or reasoning, folded or kept on an unresolved row), so a turn of plain
        // replies (a greeting, an opening message) never folds.
        func folds(_ segment: [(row: Self, cursor: Int, isWork: Bool)]) -> Bool {
            segment.contains(where: \.isWork) && segment.contains { $0.row.workMessage?.recordsWork == true }
        }
        let foldCount = segments.count(where: folds)
        guard foldCount > 0 else { return Array(turn[range]) }
        return segments.indices.flatMap { index -> [Self] in
            let segment = segments[index]
            let work = segment.compactMap { $0.isWork ? $0.row.workMessage : nil }
            guard folds(segment), let last = work.last else { return segment.map(\.row) }
            let answers = segment.filter { !$0.isWork }
            // History prepends change the first work row, but not the visible boundary
            // that follows it (including a continuing steer turn).
            let anchor = answers.first?.row.id ?? segments[(index + 1)...].lazy.flatMap(\.self).first?.row.id ??
                continuationID ?? last.presentationID
            // One interval can describe a single fold, never several separate ones.
            let owner: String? = finalIndex.flatMap { final in
                guard foldCount == 1, let runID = turn[final].workMessage?.workRunID,
                      segments.joined().allSatisfy({
                          $0.isWork || $0.cursor >= final || $0.row.workMessage?.workRunID == runID
                      }),
                      work.allSatisfy({ $0.belongsToWorkRun(runID, allowUnknown: true) })
                else { return nil }
                return runID
            }
            return [.completedWork(CompletedWork(
                anchorID: anchor,
                messages: work,
                durationMilliseconds: owner.flatMap { runDurations[$0] }))] + answers.map(\.row)
        }
    }

    /// Elapsed run time: the user input's timestamp to the latest `recordTimestampMs` among the
    /// run's other rows. Live runs have only a partial interval (web chat-turn-presentation.ts:198-249).
    static func runDurations(in rows: [Self], activeRunIDs: Set<String> = []) -> [String: Double] {
        var starts: [String: Double] = [:]
        var ends: [String: Double] = [:]
        for row in rows {
            let messages: [OpenClawChatMessage] = switch row {
            case let .message(message): [message]
            case let .completedWork(work): work.messages
            #if os(iOS)
            case .pluginViews: []
            #endif
            case .systemNotice, .historyDivider, .delegatedActivity: []
            }
            for message in messages where !message.isForwardedTurnBoundary {
                guard let runID = message.workRunID else { continue }
                if message.role.lowercased() == "user" {
                    if starts[runID] == nil, let timestamp = message.timestamp, timestamp.isFinite, timestamp >= 0 {
                        starts[runID] = timestamp
                    }
                } else if let recordedAt = message.sourceMetadata?.recordTimestampMs, recordedAt.isFinite {
                    ends[runID] = max(ends[runID] ?? -.infinity, recordedAt)
                }
            }
        }
        var durations: [String: Double] = [:]
        for (runID, startedAt) in starts where !activeRunIDs.contains(runID) {
            if let endedAt = ends[runID], endedAt >= startedAt {
                durations[runID] = endedAt - startedAt
            }
        }
        return durations
    }

    /// Nested activity can share its owner's work without moving across visible foreign rows.
    private static func foldingNestedWork(
        in turn: [Self],
        finalIndex: Int?,
        runID: String?,
        continuationID: UUID?,
        runDurations: [String: Double]) -> [Self]
    {
        var start = finalIndex ?? turn.count - 1
        guard turn[start].isWorkOutput else { return turn }
        while start > 0, turn[start - 1].isWorkOutput {
            start -= 1
        }
        let answeredOutput = turn.prefix(finalIndex.map { $0 + 1 } ?? turn.count)
        let replyRuns = Set(answeredOutput.compactMap { row -> String? in
            guard let message = row.workMessage, !message.isNestedToolActivity,
                  message.hasWorkReplyContent else { return nil }
            return message.workRunID
        })
        let end = Self.completedWorkEnd(
            in: turn, after: finalIndex ?? turn.count - 1, runID: runID, replyRuns: replyRuns)
        let answerRunID = finalIndex.flatMap { turn[$0].workMessage?.workRunID }
        let failed = Self.failedAttemptCursors(in: turn)
        typealias Part = (row: Self, isWork: Bool)
        var segments: [[Part]] = [[]]
        func bound(_ row: Self) {
            segments += [[(row, false)], []]
        }
        for cursor in start...end {
            let row = turn[cursor]
            guard let source = row.workMessage else {
                segments[segments.count - 1].append((row, false))
                continue
            }
            guard source.belongsToWorkRun(runID, allowUnknown: !source.isNestedToolActivity) else {
                bound(row)
                continue
            }
            let standsAlone = source.standsAlone
            if source.isEmptyAssistantRow { continue }
            if failed.contains(cursor) {
                bound(row)
                continue
            }
            if !standsAlone, let finalIndex, cursor < finalIndex, let answerRunID, source.workRunID == answerRunID,
               source.hasWorkReplyContent, source.foldsAsWork
            {
                segments[segments.count - 1].append((row, true))
                continue
            }
            let canFold = (finalIndex.map { cursor < $0 } ?? true) ||
                (!source.hasUnresolvedWork && !source.endsRunInFailure)
            for message in source.workPresentationParts {
                if standsAlone, message.standsAlone, !message.recordsSessionLaunch {
                    bound(.message(message))
                } else {
                    segments[segments.count - 1].append(
                        (.message(message), canFold && message.isCollapsibleWork && !message.standsAlone))
                }
            }
            if cursor == finalIndex { segments.append([]) }
        }
        func hasActivity(_ segment: [Part]) -> Bool {
            segment.contains { $0.isWork && $0.row.workMessage?.recordsWork == true }
        }
        // One interval can describe a single fold, never several separate ones.
        let duration = segments.lazy.filter(hasActivity).prefix(2).count == 1 && finalIndex != nil ?
            runID.flatMap { runDurations[$0] } : nil
        let projected = segments.indices.flatMap { index -> [Self] in
            let segment = segments[index]
            guard hasActivity(segment), let first = segment.firstIndex(where: \.isWork) else {
                return segment.map(\.row)
            }
            let messages = segment.compactMap { $0.isWork ? $0.row.workMessage : nil }
            guard let last = messages.last else { return segment.map(\.row) }
            let visible = segment[first...].filter { !$0.isWork }.map(\.row)
            // History prepends change the first work row, but not the visible
            // boundary that follows it (including a continuing steer turn).
            let anchor = visible.first?.id ?? segments[(index + 1)...].lazy.flatMap(\.self).first?.row.id ??
                continuationID ?? last.presentationID
            return segment[..<first].map(\.row) + [.completedWork(CompletedWork(
                anchorID: anchor,
                messages: messages,
                durationMilliseconds: duration))] + visible
        }
        return Array(turn[..<start]) + projected + Array(turn[(end + 1)...])
    }

    private static func completedWorkOwnership(
        in turns: [[Self]],
        continuations: [Int: Int],
        predecessors: [Int: Int]) -> (fenced: [Bool], runIDs: [String?], finalIndexes: [Int?])
    {
        var fenced = turns.map { turn in
            turn.contains { row in
                if case let .completedWork(work) = row {
                    return work.messages.contains(where: \.isNestedToolActivity)
                }
                return row.workMessage?.isNestedToolActivity == true
            }
        }
        // Only nested activity and its explicit steer chain need the stricter owner.
        // Other turns (including every non-iOS turn) retain the ordinary projection.
        for index in turns.indices.reversed() {
            if let next = continuations[index], fenced[next] { fenced[index] = true }
        }
        for index in turns.indices {
            if let previous = predecessors[index], fenced[previous] { fenced[index] = true }
        }
        var earlierRuns = Set<String>()
        var finalIndexes: [Int?] = []
        let runIDs = turns.enumerated().map { index, turn -> String? in
            let input = turn.first?.workMessage
            let ordinaryReplies = turn.compactMap(\.workMessage).filter {
                $0.role.lowercased() == "assistant" && !$0.isForwardedTurnBoundary && $0.hasWorkReplyContent
            }
            // Bounded history can omit the backing input. Local reply evidence resolves ownership, not a link.
            let steerTarget: String? = input?.steerTargetRunID.flatMap { target in
                guard input?.role.lowercased() == "user" else { return nil }
                return predecessors[index] != nil || ordinaryReplies.contains { $0.workRunID == target } ? target : nil
            }
            let inputRunID = turn.first.flatMap { row -> String? in
                guard row.startsTurn, let input = row.workMessage, !input.isNestedToolActivity else { return nil }
                // A steer request key identifies the input, not the run consuming it.
                if let explicitRunID = input.transcriptRunID, !explicitRunID.isEmpty { return explicitRunID }
                return input.workRunID.map { steerTarget ?? $0 }
            }
            // Explicit reuse or steering may continue an earlier run; an untagged input cannot claim its late reply.
            let acceptsReply = { (reply: OpenClawChatMessage) in
                guard let replyRunID = reply.workRunID else { return true }
                return replyRunID == inputRunID || replyRunID == steerTarget || !earlierRuns.contains(replyRunID)
            }
            let replies = ordinaryReplies.filter(acceptsReply)
            let replyRuns = Set(replies.compactMap(\.workRunID))
            defer {
                if input?.role.lowercased() == "user" {
                    let reliableInputRunID = inputRunID.flatMap { runID in
                        input?.steerTargetRunID == nil || input?.transcriptRunID == runID || steerTarget == runID ?
                            runID : nil
                    }
                    // Do not remember a last-final guess after conflicting replies, or an unsupported request key.
                    if let resolved = reliableInputRunID ?? (replyRuns.count == 1 ? replyRuns.first : nil) {
                        earlierRuns.insert(resolved)
                    }
                }
            }
            guard fenced[index] else {
                finalIndexes.append(continuations[index] == nil ?
                    turn.lastIndex(where: { $0.workMessage?.isFinalReply == true }) : nil)
                return nil
            }
            let runID = inputRunID ?? replies.last(where: \.isCompletedFoldReply)?.workRunID ??
                (replyRuns.count == 1 ? replyRuns.first : nil)
            finalIndexes.append(continuations[index] == nil ? turn.lastIndex(where: { row in
                guard let reply = row.workMessage, reply.isCompletedFoldReply, reply.isFinalReply else { return false }
                return acceptsReply(reply) && reply.belongsToWorkRun(runID, allowUnknown: true)
            }) : nil)
            return runID
        }
        return (fenced, runIDs, finalIndexes)
    }

    private static func completedWorkEnd(
        in turn: [Self], after index: Int, runID: String?, replyRuns: Set<String>) -> Int
    {
        var end = index
        var cursor = index + 1
        while cursor < turn.count, turn[cursor].isWorkOutput {
            guard let next = turn[cursor].workMessage else { break }
            if next.isNestedToolActivity {
                guard next.belongsToWorkRun(runID, allowUnknown: false),
                      cursor == end + 1 || !next.hasUnresolvedWork else { break }
                end = cursor
            } else if cursor == end + 1, next.belongsToWorkRun(runID, allowUnknown: true),
                      next.workRunID.map({ replyRuns.contains($0) }) ?? true
            {
                end = cursor
            } else {
                // Commit this visible foreign-reply span only if it bridges to resolved local nested output.
                guard next.isCompletedReply, !next.belongsToWorkRun(runID, allowUnknown: true),
                      !next.content.contains(where: \.isWorkContent) else { break }
            }
            cursor += 1
        }
        return end
    }

    private static func continuationIndexes(in turns: [[Self]]) -> (next: [Int: Int], previous: [Int: Int]) {
        var runTurns: [String: Int] = [:]
        var next: [Int: Int] = [:]
        var previous: [Int: Int] = [:]
        var tails: [Int: Int] = [:]
        for (index, turn) in turns.enumerated() {
            guard case let .message(user) = turn.first, user.role.lowercased() == "user" else { continue }
            if let runID = user.workRunID, runTurns[runID] == nil { runTurns[runID] = index }
            guard let target = user.steerTargetRunID,
                  var predecessor = runTurns[target], predecessor < index
            else { continue }
            // A steer targeting an ancestor extends the current end of its chain.
            // Cache the traversed tails so repeated steers remain linear to project.
            var ancestors: [Int] = []
            while let tail = tails[predecessor] {
                ancestors.append(predecessor)
                predecessor = tail
            }
            next[predecessor] = index
            previous[index] = predecessor
            tails[predecessor] = index
            for ancestor in ancestors {
                tails[ancestor] = index
            }
        }
        return (next, previous)
    }

    /// A turn folds only when some model-authored assistant row exists. Host rows, streamed
    /// commentary and subagent completions are not authors; the provider does not decide
    /// whether work folds, only the content does.
    static func hasWorkAuthor(_ turn: [Self]) -> Bool {
        var foundAuthor = false
        for row in turn {
            let messages: [OpenClawChatMessage] = switch row {
            case let .message(message): [message]
            case let .completedWork(work): work.messages
            #if os(iOS)
            case .pluginViews: []
            #endif
            case .systemNotice, .historyDivider, .delegatedActivity: []
            }
            for message in messages where message.role.lowercased() == "assistant" &&
                message.provider?.lowercased() != "openclaw" && message.streamSegmentID == nil &&
                !message.content.contains(where: { $0.type == "subagent_completion" })
            {
                foundAuthor = true
            }
        }
        return foundAuthor
    }

    var workMessage: OpenClawChatMessage? {
        if case let .message(message) = self { return message }
        return nil
    }

    private var isWorkOutput: Bool {
        guard let message = self.workMessage else { return false }
        return !message.isForwardedTurnBoundary &&
            (["assistant", "tool", "toolresult", "tool_result"].contains(message.role.lowercased()) ||
                message.isNestedToolActivity)
    }
}

extension OpenClawChatMessage {
    fileprivate func belongsToWorkRun(_ runID: String?, allowUnknown: Bool) -> Bool {
        // Legacy ordinary history may omit ownership; two known owners must always match.
        guard let sourceRunID = self.workRunID, let runID else { return allowUnknown }
        return sourceRunID == runID
    }

    /// The model stopped to call tools, so the run goes on: this row is a step, not where a reply ends.
    var stoppedForToolUse: Bool {
        ["tooluse", "tool_use", "tool_calls"].contains(self.stopReason?.lowercased() ?? "")
    }

    var isForwardedTurnBoundary: Bool {
        self.provenance?.kind == "inter_session" && self.provenance?.sourceTool == "sessions_send"
    }

    /// The run that produced this row, resolved like the Gateway projection
    /// (packages/gateway-client/src/session-projection-message-identity.ts:69-96): recorded run ID,
    /// then for assistants the stream's run, then the persisted send key without its `:user`
    /// suffix. CLI assistant keys carry the originating run after `cli-assistant:`.
    var workRunID: String? {
        if let runID = Self.projectionRunID(self.transcriptRunID) { return runID }
        let persisted = Self.projectionRunID(self.idempotencyKey)
        guard self.role.lowercased() == "assistant" else { return persisted }
        if let runID = Self.projectionRunID(self.streamFallback?.runId) { return runID }
        guard let persisted, persisted.hasPrefix("cli-assistant:") else { return persisted }
        return ChatPayloadDecoding.trimmedNonEmptyString(String(persisted.dropFirst("cli-assistant:".count)))
    }

    private static func projectionRunID(_ value: String?) -> String? {
        guard let value = ChatPayloadDecoding.trimmedNonEmptyString(value) else { return nil }
        return value.hasSuffix(":user") ? ChatPayloadDecoding.trimmedNonEmptyString(String(value.dropLast(5))) : value
    }

    var hasRecommendation: Bool {
        self.role.lowercased() == "assistant" && self.content.contains { $0.pluginRecommendation != nil }
    }

    private var hasWorkMedia: Bool {
        self.hasRecommendation || self.content.contains { $0.isInlineAttachment || $0.preview?.isInlinePreview == true }
    }

    var hasWorkReplyContent: Bool {
        self
            .hasWorkMedia ||
            (self.role.lowercased() == "assistant" && ChatMessageVisibleText.hasVisibleText(in: self))
    }

    var workPhase: String? {
        if self.streamSegmentID != nil { return "commentary" }
        if self.phase == "final_answer" { return "final_answer" }
        struct Signature: Decodable {
            let v: Int?
            let phase: String?
        }
        var explicit = Set<String>()
        for block in self.content {
            guard let text = block.textSignature,
                  ChatMessageVisibleText.isVisibleContentType(block.type, role: "assistant"),
                  let signature = try? JSONDecoder().decode(Signature.self, from: Data(text.utf8)),
                  signature.v == 1,
                  let phase = signature.phase,
                  ["commentary", "final_answer"].contains(phase)
            else { continue }
            if phase == "final_answer", ChatPayloadDecoding.trimmedNonEmptyString(block.text) != nil {
                return phase
            }
            explicit.insert(phase)
        }
        if self.phase == "commentary" { return "commentary" }
        return explicit.count == 1 ? explicit.first : nil
    }

    public var isCompletedReply: Bool {
        self.presentationCompletedReply != false &&
            self.role.lowercased() == "assistant" && !self.isForwardedTurnBoundary &&
            self.hasWorkReplyContent && self.workPhase != "commentary" && !self.hasUnresolvedWork
    }

    /// A failed or interrupted attempt never closes a Worked fold, but it can still own a
    /// same-run action card (ChatMCPConnectAction.attach uses `isCompletedReply`).
    fileprivate var isCompletedFoldReply: Bool {
        self.isCompletedReply && !self.endsRunInFailure
    }

    fileprivate var isEmptyAssistantRow: Bool {
        self.role.lowercased() == "assistant" && !self.isInterruptedReply && !self.hasWorkReplyContent &&
            !self.content.contains(where: \.isWorkContent)
    }

    fileprivate var isCollapsibleWork: Bool {
        !self.hasWorkReplyContent && !self.isForwardedTurnBoundary && !self.isRealtimeVoiceTranscript &&
            (["tool", "toolresult", "tool_result"].contains(self.role.lowercased()) || self.isNestedToolActivity ||
                (self.role.lowercased() == "assistant" && self.content.contains(where: \.isWorkContent)))
    }

    /// Tool output, reasoning, and explicit commentary are work; media and spoken renditions stay
    /// visible. Unlabelled assistant text is a reply, not work, whatever provider recorded it
    /// (web isCollapsibleWorkGroup, chat-turn-presentation.ts:131-147).
    fileprivate var foldsAsWork: Bool {
        guard !self.isForwardedTurnBoundary, !self.isRealtimeVoiceTranscript, !self.hasWorkMedia else { return false }
        let role = self.role.lowercased()
        if ["tool", "toolresult", "tool_result"].contains(role) { return true }
        guard role == "assistant" else { return false }
        let phase = self.workPhase
        guard phase != "final_answer" else { return false }
        return !self.hasWorkReplyContent || phase == "commentary"
    }

    /// A tool call or result, or reasoning with display text: what makes a fold worth showing.
    fileprivate var recordsWork: Bool {
        #if os(iOS)
        if self.presentationHidesWork { return false }
        #endif
        return ["tool", "toolresult", "tool_result"].contains(self.role.lowercased()) ||
            self.content.contains(where: \.isToolCall) ||
            self.content.contains(where: \.isToolResult) ||
            self.content.contains { block in
                let type = block.type?.lowercased() ?? ""
                guard type == "thinking" || type == "redacted_thinking" else { return false }
                if type == "redacted_thinking" { return true }
                return !(block.thinking ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            }
    }

    /// A row that shows only tool operations: no narration, media, final answer, or the
    /// failure that ended its run (web isActivityGroup, chat-turn-presentation.ts:497-524).
    var isActivityRow: Bool {
        guard !self.isForwardedTurnBoundary else { return false }
        let role = self.role.lowercased()
        if ["tool", "toolresult", "tool_result"].contains(role) { return !self.hasWorkMedia }
        // A plain reply has no tool operation. Don't parse all its text to establish that.
        return role == "assistant" && self.content.contains { $0.isToolCall || $0.isToolResult } &&
            !self.hasWorkReplyContent && self.workPhase != "final_answer" && !self.endsRunInFailure
    }

    /// Where a reply ends: visible assistant output that is not commentary. Without a phase, a stop
    /// for tool use is commentary. An interrupted or errored reply does not close the turn, so its
    /// work stays inline (web isFinalReplyGroup, chat-assistant-reply.ts:93-125).
    fileprivate var isFinalReply: Bool {
        guard self.role.lowercased() == "assistant", !self.isForwardedTurnBoundary, !self.isRealtimeVoiceTranscript,
              !self.isOversizedPlaceholder, self.hasWorkReplyContent, !self.endsRunInFailure else { return false }
        let phase = self.workPhase
        return phase != "commentary" && (phase != nil || !self.stoppedForToolUse)
    }

    /// A saved `aborted` stop reason alone is ambiguous: ACP and embedded runs store timeouts that way too.
    var isInterruptedReply: Bool {
        self.role.lowercased() == "assistant" && self.isOwnerAborted
    }

    /// The row that ended its run in failure: an error, or an interruption by its owner, a cancel,
    /// or a timeout (web groupEndsRunInFailure and assistantMessageIsInterrupted,
    /// chat-assistant-reply.ts:35-44,111-116).
    fileprivate var endsRunInFailure: Bool {
        self.isOwnerAborted ||
            ["error", "aborted", "cancelled", "canceled", "timeout", "timed_out"]
            .contains(self.stopReason?.lowercased() ?? "")
    }

    fileprivate var hasUnresolvedWork: Bool {
        if self.isError == true || self.stopReason == "error" || self.stopReason == "aborted" { return true }
        if ["tool", "toolresult", "tool_result"].contains(self.role.lowercased()),
           ChatToolActivity.resultIsError(self.isError, text: ChatMessageVisibleText.visibleText(in: self))
        { return true }
        let results = self.content.filter(\.isToolResult)
        if results.contains(where: { ChatToolActivity.resultIsError($0.isError, text: $0.text) }) { return true }
        return self.content.contains { block in
            block.isToolCall &&
                !results.contains { $0.id != nil && $0.id == block.id }
        }
    }
}

extension OpenClawChatMessage {
    /// A spoken realtime-voice rendition: its own footer identity, never collapsible work.
    var isRealtimeVoiceTranscript: Bool {
        self.provenance?.kind == "realtime_voice" || self.model == "realtime-voice"
    }
}
