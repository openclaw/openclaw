import Foundation
import OpenClawProtocol

/// A direct child of the chat (a subagent), as the activity row and its sheet show it.
struct ChatActivityChild: Equatable, Identifiable {
    enum State: Equatable {
        case working
        case queued
        case waiting
        case done
        case failed
        case stopped
        case timedOut

        var isFinished: Bool {
            switch self {
            case .done, .failed, .stopped, .timedOut: true
            case .working, .queued, .waiting: false
            }
        }
    }

    let key: String
    let name: String
    let state: State
    let startedAt: Double?
    let endedAt: Double?
    let runtimeMs: Double?
    let order: Int
    var model: String?
    var modelProvider: String?
    var runsCommand = false

    var id: String {
        self.key
    }

    var isWorking: Bool {
        !self.state.isFinished
    }

    /// A session turn ending does not finish a child that yielded or still owns descendants.
    static func state(of row: OpenClawChatSessionEntry) -> State {
        switch row.status {
        case "failed", "error": return .failed
        case "killed", "aborted", "stopped", "cancelled": return .stopped
        case "timeout", "timed_out": return .timedOut
        case "queued": return row.hasActiveRun == true ? .working : .queued
        default: break
        }
        if row.subagentRunState == "paused" { return row.hasActiveRun == true ? .working : .waiting }
        if row.status == "waiting" || row.status == "paused" ||
            (row.hasActiveRun != true && row.yieldWaitReasons?.isEmpty == false) { return .waiting }
        switch row.status {
        case "done", "completed":
            if row.hasActiveRun == true || row.subagentRunState == "active" { return .working }
            if row.hasActiveSubagentRun == true { return .waiting }
            // Older rows have no registry state. An unrecognized registry state is not completion.
            return row.subagentRunState == nil || row.subagentRunState == "historical" ? .done : .working
        default: return .working
        }
    }

    static func name(for row: OpenClawChatSessionEntry) -> String {
        let key = row.key
        let route = key.split(separator: ":", maxSplits: 2)
        let shortKey = route.count == 3 && route[0].lowercased() == "agent" ? String(route[2]) : key
        for field in [row.label, row.displayName, row.derivedTitle, row.subject, row.autoLabel] {
            if let title = ChatPayloadDecoding.trimmedNonEmptyString(field),
               title.caseInsensitiveCompare(key) != .orderedSame,
               title.caseInsensitiveCompare(shortKey) != .orderedSame,
               title != row.sessionId, UUID(uuidString: title) == nil { return title }
        }
        if let token = shortKey.split(separator: ":").last, let id = UUID(uuidString: String(token)) {
            return String(format: String(localized: "Subagent · %@"), String(id.uuidString.prefix(8)))
        }
        return String(localized: "Unnamed subagent")
    }

    /// Rows already known to be the chat's children (a `spawnedBy` page), in launch order. A swarm's members
    /// stay out: the swarm progress view above the composer already shows them.
    static func roster<Rows: Collection>(
        _ rows: Rows,
        workingOnly: Bool = false) -> [Self] where Rows.Element == OpenClawChatSessionEntry
    {
        let launchOrder = rows.indices.compactMap { index -> (
            key: (Double, Double, String),
            index: Rows.Index,
            state: State)? in
            let row = rows[index]
            guard row.archived != true, row.swarmGroupId == nil else { return nil }
            let state = self.state(of: row)
            guard !workingOnly || !state.isFinished else { return nil }
            let created = row.createdAt ?? row.startedAt ?? .greatestFiniteMagnitude
            return ((created, row.startedAt ?? 0, row.key), index, state)
        }.sorted { $0.key < $1.key }
        return launchOrder.enumerated().map { index, entry in
            let row = rows[entry.index]
            let activeModel = ChatPayloadDecoding.trimmedNonEmptyString(row.activeModel)
            return Self(
                key: row.key,
                name: self.name(for: row),
                state: entry.state,
                startedAt: row.startedAt,
                endedAt: row.endedAt,
                runtimeMs: row.runtimeMs,
                order: index,
                model: activeModel ?? row.model,
                modelProvider: activeModel == nil ? row.modelProvider : row.activeModelProvider,
                runsCommand: (row.backgroundProcessCount ?? 0) > 0)
        }
    }
}

/// Membership belongs to the current chat, not to the last page of the session picker.
struct ChatActivityChildren: Equatable {
    enum Load { case pending, complete, failed }
    enum Source: Equatable {
        case partial
        case complete
        case event(starting: String?)
    }

    var load: Load = .pending
    var completedRequest: OpenClawChatViewModel.ActivityChildrenRequest?
    var revision = 0
    private(set) var rows: [String: OpenClawChatSessionEntry] = [:]

    var roster: [ChatActivityChild] {
        ChatActivityChild.roster(self.rows.values)
    }

    mutating func observe(
        page: [OpenClawChatSessionEntry],
        parentKey: String,
        advertised: [String],
        source: Source = .partial)
    {
        let keys = Set(advertised)
        for row in page where row.key != parentKey {
            let belongs = (row.parentSessionKey ?? row.spawnedBy).map { $0 == parentKey }
                ?? (keys.contains(row.key) || self.rows[row.key] != nil)
            if belongs || self.rows[row.key] != nil {
                var row = row
                if source == .partial, row.derivedTitle == nil, let held = self.rows[row.key],
                   let id = row.sessionId, id == held.sessionId,
                   row.label == held.label, row.displayName == held.displayName, row.subject == held.subject
                {
                    row.derivedTitle = held.derivedTitle
                }
                self.accept(row, belongs: belongs, source: source)
            }
        }
        // Absence from a bounded page is not a deletion.
    }

    mutating func receive(_ list: OpenClawChatChildSessionsResult) {
        if list.isComplete {
            let keys = Set(list.rows.map(\.key))
            self.rows = self.rows.filter { keys.contains($0.key) }
        }
        for row in list.rows {
            self.accept(row, belongs: true, source: list.isComplete ? .complete : .partial)
        }
        self.load = list.isComplete ? .complete : .failed
    }

    mutating func remove(_ key: String) {
        self.rows.removeValue(forKey: key)
    }

    private mutating func accept(_ row: OpenClawChatSessionEntry, belongs: Bool, source: Source) {
        var row = row
        var knownChild = false
        if let held = self.rows[row.key], row.sessionId == nil || held.sessionId == row.sessionId {
            if let previous = held.updatedAt, let incoming = row.updatedAt, previous > incoming { return }
            if belongs, !row.isArchived, row.swarmGroupId == nil {
                knownChild = source != .complete && held.sessionId != nil
                guard let merged = Self.reconcile(row, with: held, source: source) else { return }
                row = merged
            }
        }
        let isSubagent = knownChild || row.subagentRunState != nil || row.classification == "subagent" ||
            ChatSessionSidebarModel.isSidebarRun(row.key)
        self.rows[row.key] = belongs && isSubagent && !row.isArchived && row.swarmGroupId == nil ? row : nil
    }

    private static func reconcile(
        _ row: OpenClawChatSessionEntry,
        with held: OpenClawChatSessionEntry,
        source: Source) -> OpenClawChatSessionEntry?
    {
        if let start = held.startedAt {
            if let end = row.endedAt, end < start { return nil }
            if let incoming = row.startedAt, incoming < start, row.endedAt == nil { return nil }
        }
        var row = row
        row.sessionId = row.sessionId ?? held.sessionId
        row.createdAt = row.createdAt ?? held.createdAt
        let previous = ChatActivityChild.state(of: held)
        let incoming = ChatActivityChild.state(of: row)
        if previous.isFinished {
            return Self.afterCompletion(row, state: incoming, previous: held, source: source)
        }
        if held.status == "queued", held.startedAt == nil, let previousEnd = held.endedAt {
            if incoming.isFinished, let end = row.endedAt, end <= previousEnd { return nil }
            if !incoming.isFinished, (row.startedAt ?? 0) <= previousEnd {
                guard row.status == "queued" else { return nil }
                row.startedAt = nil
                row.endedAt = previousEnd
                row.runtimeMs = nil
                row.lastRunId = nil
            }
        }
        if incoming.isFinished, let last = row.lastRunId, let ids = held.activeRunIds,
           !ids.isEmpty, !ids.contains(last),
           held.startedAt == nil || row.startedAt == nil || row.startedAt == held.startedAt { return nil }
        row.startedAt = row.startedAt ?? held.startedAt
        if source == .partial, row.status == "queued", held.status == "queued", row.startedAt == held.startedAt {
            row.activeRunIds = row.activeRunIds ?? held.activeRunIds
        }
        if source != .complete, row.subagentRunState == nil {
            if held.subagentRunState == "paused" || row.hasActiveSubagentRun == nil {
                row.subagentRunState = held.subagentRunState
            }
            if row.startedAt == held.startedAt, row.hasActiveSubagentRun == nil {
                row.hasActiveSubagentRun = held.hasActiveSubagentRun
                if incoming == .done, previous == .waiting || previous == .queued {
                    row.yieldWaitReasons = row.yieldWaitReasons ?? held.yieldWaitReasons
                    if row.endedAt == nil, row.lastRunId == nil { row.status = held.status }
                }
            }
        }
        if row.lastRunId == nil, let ids = held.activeRunIds, ids.count == 1,
           ChatActivityChild.state(of: row).isFinished { row.lastRunId = ids.first }
        return row
    }

    private static func afterCompletion(
        _ row: OpenClawChatSessionEntry,
        state: ChatActivityChild.State,
        previous: OpenClawChatSessionEntry,
        source: Source) -> OpenClawChatSessionEntry?
    {
        var row = row
        if state.isFinished {
            row.startedAt = row.startedAt ?? previous.startedAt
            if row.startedAt == previous.startedAt {
                row.lastRunId = row.lastRunId ?? previous.lastRunId
                row.endedAt = row.endedAt ?? previous.endedAt
            }
            return row
        }
        let activeIDs = row.activeRunIds ?? []
        if let last = previous.lastRunId, activeIDs.contains(last) { return nil }
        let boundary = previous.endedAt ?? previous.startedAt ?? previous.updatedAt
        if (row.startedAt ?? 0) <= (boundary ?? .greatestFiniteMagnitude) {
            if activeIDs.isEmpty {
                guard source == .complete, row.status == "queued", row.hasActiveRun == true else { return nil }
            } else if previous.lastRunId == nil {
                guard case let .event(starting: id?) = source, activeIDs.contains(id) else { return nil }
            }
            row.startedAt = nil
        }
        row.endedAt = row.status == "queued" && row.startedAt == nil ? previous.endedAt : nil
        row.runtimeMs = nil
        row.lastRunId = nil
        return row
    }
}

/// The plan the progress card holds, read the same way by the pill and its sheet.
struct ChatActivityPlan {
    let steps: [ProgressCardStep]
    let note: String?
    let runActive: Bool
    var helperActive = false
    let sessionStatus: String?
    let refreshPending: Bool

    var completed: Int {
        self.steps.count(where: { $0.status == .completed })
    }

    var isComplete: Bool {
        !self.steps.isEmpty && self.completed == self.steps.count
    }

    /// The step in front of the person: the first in progress, else the first pending, else the last completed
    /// (ui/src/components/session-progress-card.ts).
    var currentIndex: Int? {
        self.steps.firstIndex { $0.status == .inProgress }
            ?? self.steps.firstIndex { $0.status == .pending }
            ?? (self.steps.isEmpty ? nil : self.steps.count - 1)
    }

    enum Outcome: Equatable {
        case updating
        case running
        case complete
        case timedOut
        case failed
        case stopped
        case paused
        case waiting
    }

    var outcome: Outcome {
        if self.refreshPending { return .updating }
        if self.runActive { return .running }
        if self.isComplete { return .complete }
        switch self.sessionStatus {
        case "timeout", "timed_out": return .timedOut
        case "failed", "error": return .failed
        case "killed", "aborted", "stopped", "cancelled": return .stopped
        default:
            guard self.steps.contains(where: { $0.status == .inProgress }) else { return .waiting }
            return self.helperActive ? .running : .paused
        }
    }
}

/// One pill above the composer. The row and its tests read only this.
struct ChatActivityPill: Equatable, Identifiable {
    enum Kind: Hashable {
        case subagents
        case swarm(String)
        case goal
        case progress
        case pullRequest(String)
        /// Someone's suggestion waits for the owner.
        case suggestion(String)

        var isSuggestion: Bool {
            if case .suggestion = self { return true }
            return false
        }
    }

    /// Neutral ink everywhere; color only marks a problem that needs the person.
    enum Tone: Equatable {
        case neutral
        case muted
        case attention
        case problem
    }

    struct Badge: Equatable {
        enum Mark: Equatable {
            case symbol(String)
            case spinner
        }

        let mark: Mark
        let tone: Tone
        let label: String
    }

    let kind: Kind
    /// SF Symbol for the pill's leading mark; the subagents pill leads with its children's avatars instead.
    let symbol: String?
    let label: String
    let count: String?
    let badge: Badge?
    let labelTone: Tone
    let accessibilityLabel: String
    /// The subagents pill: the first three working children's keys, for their avatars.
    var avatarKeys: [String] = []
    /// The label sweeps while the work it names is running, as the web's `shine`.
    var shimmers = false
    var pullRequestState: ChatPullRequestState?
    var checkMark: ChatActivityCheckRow.Kind?
    /// A person's avatar in place of the leading glyph.
    var person: OpenClawSessionPerson?

    /// Notices read as status: no button, nothing to open.
    var isPassive = false

    var id: Kind {
        self.kind
    }
}

struct ChatActivityInput {
    var approvalPending = false
    var children: [ChatActivityChild] = []
    var goal: OpenClawChatSessionGoal?
    var goalOperationLabel: String?
    var plan: ChatActivityPlan?
    var pullRequests: OpenClawSessionPullRequestSnapshot?
    var suggestions: [OpenClawSessionSuggestion] = []
    var canResolveSuggestions = false
    /// Your own profile, so the pill names your own suggestion as yours.
    var viewerID: String?
}

enum ChatActivityRules {
    /// Which pills show and in what order: subagents, Goal, task progress, then one per PR
    /// (ui/src/pages/chat/components/chat-activity-pills.tsx). While an approval waits, only the Goal stays.
    static func pills(_ input: ChatActivityInput) -> [ChatActivityPill] {
        var pills: [ChatActivityPill] = []
        if let suggestion = input.suggestions.first {
            pills.append(self.suggestion(
                suggestion,
                opens: input.canResolveSuggestions,
                isYours: input.viewerID != nil && suggestion.author.id == input.viewerID))
        }
        let working = input.children.filter(\.isWorking)
        if !input.approvalPending, !working.isEmpty {
            pills.append(self.subagents(working: working))
        }
        if let goal = input.goal, goal.isPresentable {
            pills.append(self.goal(
                goal,
                operationLabel: input.goalOperationLabel))
        }
        if !input.approvalPending, let plan = input.plan {
            pills.append(self.progress(plan))
        }
        if !input.approvalPending, let snapshot = input.pullRequests {
            pills += self.pullRequestPills(snapshot)
        }
        return pills
    }

    /// "3 working" after the first three working children's avatars, the label sweeping while they run
    /// (the web's subagents pill).
    static func subagents(working: [ChatActivityChild]) -> ChatActivityPill {
        let count = working.count
        let label = String(format: String(localized: "%lld working"), count)
        return ChatActivityPill(
            kind: .subagents,
            symbol: nil,
            label: label,
            count: nil,
            badge: nil,
            labelTone: .neutral,
            accessibilityLabel: count == 1
                ? String(localized: "1 subagent working")
                : String(format: String(localized: "%lld subagents working"), count),
            avatarKeys: working.prefix(3).map(\.key),
            shimmers: true)
    }

    static func goalLabel(_ status: OpenClawChatSessionGoal.Status?) -> String {
        // "Pursuing goal" needs a receipt that ties the Goal to the run in progress; the phone has none yet,
        // and an active Goal alone is not proof that work is happening.
        switch status {
        case .active, nil: String(localized: "Goal active")
        case .paused: String(localized: "Goal paused")
        case .complete: String(localized: "Goal achieved")
        case .blocked: String(localized: "Goal blocked")
        case .usageLimited: String(localized: "Goal usage limit")
        case .budgetLimited: String(localized: "Goal budget reached")
        }
    }

    /// The oldest pending suggestion, with who sent it. It opens the decision only for an owner.
    static func suggestion(
        _ suggestion: OpenClawSessionSuggestion,
        opens: Bool,
        isYours: Bool = false) -> ChatActivityPill
    {
        let label = isYours
            ? String(localized: "Your suggestion")
            : String(format: String(localized: "%@’s suggestion"), suggestion.author.displayName)
        let status = String(localized: "Awaiting approval")
        var pill = ChatActivityPill(
            kind: .suggestion(suggestion.id),
            symbol: nil,
            label: label,
            count: "· " + status,
            badge: nil,
            labelTone: .neutral,
            accessibilityLabel: label + ", " + status)
        pill.person = suggestion.author
        pill.isPassive = !opens
        return pill
    }

    static func goal(
        _ goal: OpenClawChatSessionGoal,
        operationLabel: String? = nil) -> ChatActivityPill
    {
        let label = operationLabel ?? self.goalLabel(goal.status)
        let symbol = switch goal.status {
        case .paused: "pause"
        case .complete: "checkmark"
        case .blocked, .usageLimited, .budgetLimited: "exclamationmark.triangle"
        case .active, nil: "scope"
        }
        let needsAttention = [.blocked, .usageLimited, .budgetLimited].contains(goal.status)
        return ChatActivityPill(
            kind: .goal,
            symbol: symbol,
            label: label,
            count: nil,
            badge: nil,
            labelTone: needsAttention ? .attention : goal.status == .paused ? .muted : .neutral,
            accessibilityLabel: String(format: String(localized: "%@: %@"), label, goal.objective ?? ""))
    }

    static func progress(_ plan: ChatActivityPlan) -> ChatActivityPill {
        let title = String(localized: "Task progress")
        let badge: ChatActivityPill.Badge? = switch plan.outcome {
        case .updating:
            .init(mark: .spinner, tone: .neutral, label: String(localized: "Updating saved progress"))
        case .running:
            .init(mark: .spinner, tone: .neutral, label: String(localized: "Running"))
        case .complete:
            .init(mark: .symbol("checkmark"), tone: .neutral, label: String(localized: "Completed"))
        case .timedOut:
            .init(
                mark: .symbol("exclamationmark.triangle.fill"),
                tone: .attention,
                label: String(localized: "Reply timed out; plan saved"))
        case .failed:
            .init(
                mark: .symbol("xmark"),
                tone: .problem,
                label: String(localized: "Reply failed; plan saved"))
        case .stopped:
            // Stopping is the person's choice, not a failure; it keeps the quiet ink.
            .init(mark: .symbol("stop.fill"), tone: .muted, label: String(localized: "Reply stopped; plan saved"))
        case .paused:
            .init(mark: .symbol("pause"), tone: .muted, label: String(localized: "Paused"))
        case .waiting:
            .init(mark: .symbol("clock"), tone: .muted, label: String(localized: "Pending"))
        }
        guard let index = plan.currentIndex else {
            // A note without steps names the feature, never a cut-off sentence of the note.
            let quiet = plan.outcome == .waiting || plan.outcome == .complete
            return ChatActivityPill(
                kind: .progress,
                symbol: "checklist",
                label: title,
                count: nil,
                badge: quiet ? nil : badge,
                labelTone: .neutral,
                accessibilityLabel: quiet || badge == nil
                    ? title : String(format: String(localized: "%@, %@"), title, badge?.label ?? ""))
        }
        let step = plan.steps[index].step
        let completed = plan.completed
        let total = plan.steps.count
        return ChatActivityPill(
            kind: .progress,
            symbol: "checklist",
            label: step,
            count: "\(completed)/\(total)",
            badge: badge,
            labelTone: .neutral,
            accessibilityLabel: String(
                format: String(localized: "Task progress, %@, %lld of %lld completed, %@"),
                step,
                completed,
                total,
                badge?.label ?? ""))
    }
}

enum ChatActivityFormat {
    /// The web Goal card's clock (src/shared/session-goal-display.ts formatGoalElapsed).
    static func duration(ms: Double) -> String {
        let seconds = max(0, Int(ms / 1000))
        if seconds < 60 { return "\(seconds)s" }
        let minutes = seconds / 60
        if minutes < 60 { return "\(minutes)m" }
        let hours = minutes / 60
        if hours < 24 { return minutes % 60 == 0 ? "\(hours)h" : "\(hours)h \(minutes % 60)m" }
        let days = hours / 24
        let period = days >= 7 ? "\(days / 7)wk \(days % 7)d" : "\(days)d"
        return "\(period) \(hours % 24)h \(minutes % 60)m"
    }

    /// The web's token count: 950, 1.2k, 184k, 1.5m (formatGoalTokenCount).
    static func tokens(_ value: Double) -> String {
        guard value.isFinite, value > 0 else { return "0" }
        func trimmed(_ number: Double) -> String {
            number == number.rounded() ? String(Int(number)) : String(number)
        }
        if value < 1000 { return String(Int(value.rounded())) }
        if value < 1_000_000 {
            let rounded = value >= 10000 ? (value / 1000).rounded() : (value / 100).rounded() / 10
            return rounded >= 1000 ? "1m" : "\(trimmed(rounded))k"
        }
        let rounded = value >= 10_000_000 ? (value / 1_000_000).rounded() : (value / 100_000).rounded() / 10
        return "\(trimmed(rounded))m"
    }

    /// "184k/500k" against a budget, "184k used" without one, nothing before any use (formatGoalUsage).
    static func goalUsage(_ goal: OpenClawChatSessionGoal) -> String? {
        let used = goal.tokensUsed ?? 0
        if let budget = goal.tokenBudget, budget.isFinite { return "\(self.tokens(used))/\(self.tokens(budget))" }
        return used > 0 ? String(format: String(localized: "%@ used"), self.tokens(used)) : nil
    }
}
