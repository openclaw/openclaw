import Foundation
import OpenClawKit

enum ChatCompletedWorkSummary {
    /// Completed work names only its elapsed time (web chat-work-group-summary.tsx:56-62); an
    /// activity run names what it did.
    static func label(work: ChatTranscriptRow.CompletedWork, liveTools: [OpenClawChatPendingToolCall] = []) -> String {
        if work.isActivityRun { return self.activityHeadline(work.messages, liveTools: liveTools) }
        return self.workedFor(work.durationMilliseconds) ?? String(localized: "Worked")
    }

    /// "Worked for 1m 31s", or nil when the run has no positive duration. The reply footer shares it.
    static func workedFor(_ milliseconds: Double?) -> String? {
        milliseconds.flatMap(ChatWorkingDurationFormatter.completed(milliseconds:))
            .map { String(format: String(localized: "Worked for %@"), $0) }
    }

    static func activityHeadline(
        _ messages: [OpenClawChatMessage],
        liveTools: [OpenClawChatPendingToolCall] = []) -> String
    {
        var seen = Set<[String]>()
        var items: [ChatToolActivityItem] = []
        for message in messages {
            let live = liveTools.filter { $0.runID == message.workRunID }
            for item in ChatToolActivity.items(message: message, liveTools: live)
                where seen.insert([message.workRunID ?? "", item.id]).inserted
            {
                items.append(item)
            }
        }
        // Calls without a visible row of their own still name the group when it holds nothing else.
        let visible = items.filter(\.isVisible)
        return self.headline(visible.isEmpty ? items : visible)
    }

    static func isCommandGroup(_ items: [ChatToolActivityItem]) -> Bool {
        !items.isEmpty && items.allSatisfy { Kind($0) == .commands }
    }

    static func headline(_ items: [ChatToolActivityItem]) -> String {
        #if os(iOS)
        self.headline(items, countingOperations: true)
        #else
        self.headline(items, countingOperations: false)
        #endif
    }

    static func headline(_ items: [ChatToolActivityItem], countingOperations: Bool) -> String {
        let grouped = Dictionary(grouping: items, by: Kind.init)
        func isRunning(_ item: ChatToolActivityItem) -> Bool {
            item.displayState == .running
        }
        func isCompleted(_ item: ChatToolActivityItem) -> Bool {
            item.displayState == .finished ||
                (countingOperations && item.displayState == .failed) ||
                (![.blocked, .skipped].contains(item.displayState) && item.exitCode != nil)
        }
        func phase(_ actions: [ChatToolActivityItem]) -> Phase {
            actions.contains(where: isRunning) ? .running : actions.contains(where: isCompleted) ? .summary : .pending
        }
        let reads = grouped[.reads] ?? []
        let changes = grouped[.changes] ?? []
        let hasFileWork = !reads.isEmpty || !changes.isEmpty
        // Combine the same kind of work only when both verbs describe the recorded state.
        let combineFiles = !reads.isEmpty && !changes.isEmpty && phase(reads) == phase(changes) &&
            !(countingOperations && phase(reads) != .running)
        let meaningfulWork = grouped.contains { $0.key != .other && !$0.value.isEmpty }
        let phrases = Kind.allCases.compactMap { kind -> String? in
            guard let actions = grouped[kind], !actions.isEmpty, !(combineFiles && kind == .changes) else { return nil }
            // Completed discovery supports file work; active, uncertain and write operations keep their labels.
            if actions.allSatisfy({ isCompleted($0) && !isRunning($0) }) {
                if kind == .other, meaningfulWork { return nil }
                let discovery = kind == .searches || (kind == .memory && !actions.contains(where: \.updatesMemory))
                if hasFileWork, discovery { return nil }
            }
            let actionPhase = phase(actions)
            if countingOperations, actionPhase == .summary, let summary = kind.countedSummary(actions.count) {
                return summary
            }
            // A settled stretch with no result still says how many calls it made, without claiming they ran.
            if countingOperations, actionPhase == .pending, let count = kind.countedCalls(actions.count) {
                return count
            }
            switch kind {
            case .memory:
                let updates = actions.filter(\.updatesMemory)
                let memoryReads = actions.filter { !$0.updatesMemory }
                if updates.contains(where: isRunning) { return String(localized: "Updating memory") }
                if memoryReads.contains(where: isRunning) { return String(localized: "Reading memory") }
                if updates.contains(where: isCompleted) {
                    return memoryReads.contains(where: isCompleted)
                        ? String(localized: "Read and updated memory") : String(localized: "Updated memory")
                }
                return memoryReads.contains(where: isCompleted)
                    ? String(localized: "Read memory") : String(localized: "Memory operations")
            case .subagents:
                return actions.contains(where: isCompleted)
                    ? String(localized: "Launched subagents") : String(localized: "Subagent launches")
            case .reads where combineFiles:
                return Kind.readChangesLabel(actionPhase)
            default:
                return kind.label(actionPhase)
            }
        }
        let label = phrases.enumerated().map { index, phrase in
            index == 0 ? phrase : phrase.prefix(1).lowercased() + phrase.dropFirst()
        }.joined(separator: ", ")
        if countingOperations { return label }
        var outcomes: [String] = []
        if items.contains(where: { $0.displayState == .blocked }) { outcomes.append(String(localized: "Blocked")) }
        // A call with no result yet is unpaired, not an unknown outcome.
        if items.contains(where: { $0.displayState == .unavailable && $0.resultText != nil }) {
            outcomes.append(String(localized: "Outcome unknown"))
        }
        return ([label] + outcomes).filter { !$0.isEmpty }.joined(separator: " · ")
    }

    private enum Phase { case running, summary, pending }

    /// Order is the order a headline lists them (web describeToolGroup groups).
    private enum Kind: CaseIterable {
        case reads, changes, commands, searches, fetches, memory, messages, waits, questions, other, subagents

        init(_ item: ChatToolActivityItem) {
            let call = ToolDisplayRegistry.displayCall(name: item.name, args: item.arguments)
            let name = call.name?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
            if ChatToolActivityItem.commandToolNames.contains(name) || item.commandText != nil {
                self = .commands
                return
            }
            switch name {
            case "read", "read_file", "readfile", "notebookread", "notebook_read", "skills_read": self = .reads
            case "edit", "apply_patch", "applypatch", "patch", "edit_file", "multiedit", "multi_edit",
                 "notebookedit", "notebook_edit", "write", "write_file", "create_file": self = .changes
            case "grep", "glob", "find", "ls", "list", "codebase_search", "web_search", "skills_search",
                 "memory_search", "knowledge_grep": self = .searches
            case "web_fetch", "webfetch", "fetch": self = .fetches
            case "memory_get", "knowledge_record", "knowledge_records", "knowledge_lookup", "knowledge_remember",
                 "knowledge_edit_body", "knowledge_save_page", "knowledge_create_claim": self = .memory
            case "sessions_send", "conversations_send": self = .messages
            case "agents_wait": self = .waits
            case "ask_user": self = .questions
            case "sessions_spawn":
                // A launch that ended without starting a worker, or opened its own chat, is an operation.
                let ended = [ChatToolActivityItem.State.failed, .blocked, .skipped].contains(item.displayState)
                self = ended || item.sessionLaunch?.kind == .chat ? .other : .subagents
            default: self = .other
            }
        }

        func countedSummary(_ count: Int) -> String? {
            let forms: (one: String, other: String)? = switch self {
            case .reads: (String(localized: "Read %lld file"), String(localized: "Read %lld files"))
            case .changes: (String(localized: "Changed %lld file"), String(localized: "Changed %lld files"))
            case .commands: (String(localized: "Ran %lld command"), String(localized: "Ran %lld commands"))
            case .searches: (String(localized: "Ran %lld search"), String(localized: "Ran %lld searches"))
            case .fetches: (String(localized: "Fetched %lld page"), String(localized: "Fetched %lld pages"))
            case .messages: (String(localized: "Sent %lld message"), String(localized: "Sent %lld messages"))
            case .waits:
                (String(localized: "Waited for agents %lld time"), String(localized: "Waited for agents %lld times"))
            case .questions: (String(localized: "Asked %lld question"), String(localized: "Asked %lld questions"))
            case .other: (String(localized: "Made %lld tool call"), String(localized: "Made %lld tool calls"))
            case .subagents: (String(localized: "Started %lld subagent"), String(localized: "Started %lld subagents"))
            case .memory: nil
            }
            return forms.map { String(format: count == 1 ? $0.one : $0.other, Int64(count)) }
        }

        func countedCalls(_ count: Int) -> String? {
            let forms: (one: String, other: String)? = switch self {
            case .reads: (String(localized: "%lld file read"), String(localized: "%lld file reads"))
            case .changes: (String(localized: "%lld file change"), String(localized: "%lld file changes"))
            case .commands: (String(localized: "%lld command"), String(localized: "%lld commands"))
            case .searches: (String(localized: "%lld search"), String(localized: "%lld searches"))
            case .fetches: (String(localized: "%lld page fetch"), String(localized: "%lld page fetches"))
            case .messages: (String(localized: "%lld message send"), String(localized: "%lld message sends"))
            case .waits: (String(localized: "%lld wait for agents"), String(localized: "%lld waits for agents"))
            case .questions: (String(localized: "%lld question request"), String(localized: "%lld question requests"))
            case .other: (String(localized: "%lld tool call"), String(localized: "%lld tool calls"))
            case .subagents: (String(localized: "%lld subagent launch"), String(localized: "%lld subagent launches"))
            case .memory: nil
            }
            return forms.map { String(format: count == 1 ? $0.one : $0.other, Int64(count)) }
        }

        static func readChangesLabel(_ phase: Phase) -> String {
            switch phase {
            case .running: String(localized: "Reading and changing files")
            case .summary: String(localized: "Read and changed files")
            case .pending: String(localized: "File reads and changes")
            }
        }

        /// web i18n/locales/en-chat-tool-labels.ts `activity` (memory and subagents are phrased above).
        func label(_ phase: Phase) -> String {
            let (running, summary, pending): (String, String, String) = switch self {
            case .reads: (
                    String(localized: "Reading files"),
                    String(localized: "Read files"),
                    String(localized: "File reads"))
            case .changes:
                (
                    String(localized: "Changing files"),
                    String(localized: "Changed files"),
                    String(localized: "File changes"))
            case .commands:
                (
                    String(localized: "Running commands"),
                    String(localized: "Ran commands"),
                    String(localized: "Commands"))
            case .searches: (
                    String(localized: "Searching"),
                    String(localized: "Searched"),
                    String(localized: "Searches"))
            case .fetches:
                (
                    String(localized: "Fetching pages"),
                    String(localized: "Fetched pages"),
                    String(localized: "Page fetches"))
            case .messages:
                (
                    String(localized: "Sending messages"),
                    String(localized: "Sent messages"),
                    String(localized: "Message sends"))
            case .waits: (
                    String(localized: "Waiting for agents"),
                    String(localized: "Waited for agents"),
                    String(localized: "Wait for agents"))
            case .questions: (
                    String(localized: "Asking questions"),
                    String(localized: "Asked questions"),
                    String(localized: "Question requests"))
            case .other, .memory, .subagents:
                (String(localized: "Using tools"), String(localized: "Used tools"), String(localized: "Tool calls"))
            }
            return switch phase {
            case .running: running
            case .summary: summary
            case .pending: pending
            }
        }
    }
}

extension ChatToolActivityItem {
    /// Knowledge tools that change memory rather than read it (web MEMORY_UPDATE_TOOLS).
    fileprivate var updatesMemory: Bool {
        let call = ToolDisplayRegistry.displayCall(name: self.name, args: self.arguments)
        return ["knowledge_remember", "knowledge_edit_body", "knowledge_save_page", "knowledge_create_claim"]
            .contains(call.name?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? "")
    }
}
