import Foundation
import OpenClawKit

enum ChatTranscriptRow: Hashable, Identifiable {
    enum SystemNoticeKind: Hashable {
        case restartRecovery
        case gatewayRestarted
        case disclosure(label: String)
        case generic
    }

    struct SystemNotice: Hashable {
        let id: UUID
        let kind: SystemNoticeKind
        let body: String
        let timestamp: Double?

        var label: String {
            switch self.kind {
            case .restartRecovery:
                String(localized: "System · restart recovery")
            case .gatewayRestarted:
                String(localized: "System · gateway restarted")
            case let .disclosure(label):
                label
            case .generic:
                String(localized: "System")
            }
        }

        var systemImage: String {
            "cpu"
        }

        var collapsesBody: Bool {
            if case .disclosure = self.kind { return true }
            return false
        }
    }

    enum HistoryDividerKind: Hashable {
        case compaction
        case idleCompaction(IdleSizes?)
        case reset
        case projectMove(String)
        case modelFallback(ChatModelFallback)
    }

    struct IdleSizes: Hashable {
        let before: Double
        let after: Double

        init?(before: Double?, after: Double?) {
            guard let before, let after else { return nil }
            self.before = before
            self.after = after
        }
    }

    struct HistoryDivider: Hashable {
        let id: UUID
        let kind: HistoryDividerKind
        let savedTokens: Double?
        let timestamp: Double?

        var label: String {
            switch self.kind {
            case .compaction:
                String(localized: "Compacted history")
            case .idleCompaction:
                String(localized: "Idle compacted")
            case .reset:
                String(localized: "Session reset")
            case let .modelFallback(notice):
                notice.label(choices: [])
            case let .projectMove(project):
                String(format: String(localized: "Moved to the %@ project"), project)
            }
        }

        var metric: String? {
            if case let .modelFallback(notice) = self.kind { return notice.reasonLabel }
            if case let .idleCompaction(sizes) = self.kind {
                return sizes.map {
                    String(
                        format: String(localized: "%1$@ → %2$@ tokens"),
                        ChatCompactTokenCountFormatter.string($0.before),
                        ChatCompactTokenCountFormatter.string($0.after))
                }
            }
            guard self.kind == .compaction, let savedTokens else { return nil }
            return String(
                format: String(localized: "saved %@ tokens"),
                ChatCompactTokenCountFormatter.string(savedTokens))
        }

        var description: String? {
            switch self.kind {
            case .compaction, .idleCompaction, .projectMove, .modelFallback:
                nil
            case .reset:
                String(localized: "The earlier conversation was cleared.")
            }
        }

        var systemImage: String {
            switch self.kind {
            case .compaction, .idleCompaction:
                "rectangle.compress.vertical"
            case .reset:
                "arrow.counterclockwise"
            case .projectMove:
                "folder"
            case let .modelFallback(notice):
                notice.phase == .restored ? "arrow.uturn.backward" : "arrow.triangle.swap"
            }
        }

        var keepsCase: Bool {
            if case .projectMove = self.kind { return true }
            return false
        }
    }

    #if os(iOS)
    case pluginViews(PluginViews)
    case sentMessages(SentMessages)
    #endif
    case message(OpenClawChatMessage)
    case systemNotice(SystemNotice)
    case historyDivider(HistoryDivider)
    case completedWork(CompletedWork)
    case delegatedActivity(ChatDelegatedActivity)

    var id: UUID {
        switch self {
        #if os(iOS)
        case let .pluginViews(views): views.id
        case let .sentMessages(sent): sent.id
        #endif
        case let .message(message): message.presentationID
        case let .systemNotice(notice): notice.id
        case let .historyDivider(divider): divider.id
        case let .completedWork(work): work.id
        case let .delegatedActivity(activity): activity.id
        }
    }

    var timestamp: Double? {
        switch self {
        #if os(iOS)
        case let .pluginViews(views): views.timestamp
        case let .sentMessages(sent): sent.timestamp
        #endif
        case let .message(message): message.timestamp
        case let .systemNotice(notice): notice.timestamp
        case let .historyDivider(divider): divider.timestamp
        case .completedWork: nil
        case let .delegatedActivity(activity): activity.timestamp
        }
    }

    var startsTurn: Bool {
        switch self {
        case let .message(message):
            // A continuation keeps the turn it resumes, even where it also carries `turnBoundary`
            // (web chat-turn-boundary.ts:88-102).
            message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "user" ||
                (message.turnBoundary == true && !message.resumesProjectedTurn) || message.isForwardedTurnBoundary
        case .systemNotice:
            true
        #if os(iOS)
        case .pluginViews, .sentMessages: false
        #endif
        case .historyDivider, .completedWork, .delegatedActivity:
            false
        }
    }

    init?(_ message: OpenClawChatMessage) {
        let role = message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let notice = message.modelFallback {
            self = .historyDivider(HistoryDivider(
                id: message.id,
                kind: .modelFallback(notice),
                savedTokens: nil,
                timestamp: message.timestamp))
            return
        }
        if role == "system", let marker = message.historyMarker {
            switch marker.kind {
            case "compaction":
                #if os(iOS)
                if marker.idle == true {
                    self = .historyDivider(HistoryDivider(
                        id: message.id,
                        kind: .idleCompaction(IdleSizes(before: marker.tokensBefore, after: marker.tokensAfter)),
                        savedTokens: nil,
                        timestamp: message.timestamp))
                    return
                }
                #endif
                let savedTokens = Self.savedTokens(for: marker)
                self = .historyDivider(HistoryDivider(
                    id: message.id,
                    kind: .compaction,
                    savedTokens: savedTokens,
                    timestamp: message.timestamp))
            case "reset":
                self = .historyDivider(HistoryDivider(
                    id: message.id,
                    kind: .reset,
                    savedTokens: nil,
                    timestamp: message.timestamp))
            default:
                return nil
            }
            return
        }

        if role == "custom", message.customType == "openclaw.project-move",
           let project = message.details?.dictionaryValue?["projectName"]?.value as? String
        {
            self = .historyDivider(HistoryDivider(
                id: message.id,
                kind: .projectMove(project),
                savedTokens: nil,
                timestamp: message.timestamp))
            return
        }

        #if os(iOS)
        if ChatTaskNotice.waiting(in: message) == false, message.subagentCompletions == nil { return nil }
        #endif

        if role == "user", message.provenance?.kind == "internal_system" {
            let kind: SystemNoticeKind
            let body: String
            switch message.provenance?.sourceTool {
            case "main_session_restart_recovery":
                kind = .restartRecovery
                body =
                    String(
                        localized: """
                        Turn interrupted by a gateway restart — asked the agent to resume and finish the response.
                        """)
            case "restart-sentinel":
                kind = .gatewayRestarted
                body = Self.strippingSystemPrefix(from: ChatMessageVisibleText.visibleText(in: message))
            case "cli_harness_context":
                #if os(iOS)
                return nil
                #else
                kind = .disclosure(label: String(localized: "System · injected context"))
                body = Self.strippingSystemPrefix(from: ChatMessageVisibleText.visibleText(in: message))
                #endif
            case "claude_cli_task_notification":
                kind = .disclosure(label: String(localized: "System · background task"))
                body = Self.strippingSystemPrefix(from: ChatMessageVisibleText.visibleText(in: message))
            default:
                kind = .generic
                body = Self.strippingSystemPrefix(from: ChatMessageVisibleText.visibleText(in: message))
            }
            guard !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            self = .systemNotice(SystemNotice(
                id: message.id,
                kind: kind,
                body: body,
                timestamp: message.timestamp))
            return
        }

        self = .message(message)
    }

    static func build(from messages: [OpenClawChatMessage]) -> [Self] {
        #if os(iOS)
        var rows: [Self] = []
        rows.reserveCapacity(messages.count)
        var seen = Set<PluginViews.Invocation>()
        var seenSends = Set<String>()
        var showsIdleCompaction = true
        for message in messages {
            if message.role == "user" {
                if message.steerTargetRunID == nil, message.sourceMetadata?.lateMedia != true {
                    showsIdleCompaction = true
                }
            } else if showsIdleCompaction, let divider = HistoryDivider(idleCompactionIn: message) {
                showsIdleCompaction = false
                rows.append(.historyDivider(divider))
            }
            guard let row = Self(message) else { continue }
            rows.append(row)
            if let views = PluginViews(message, seen: &seen) {
                rows.append(.pluginViews(views))
            }
            if let sent = SentMessages(message, seen: &seenSends) {
                rows.append(.sentMessages(sent))
            }
        }
        return rows
        #else
        messages.compactMap(Self.init)
        #endif
    }

    private static func savedTokens(for marker: OpenClawChatHistoryMarker) -> Double? {
        guard let before = marker.tokensBefore,
              before.isFinite,
              let after = marker.tokensAfter,
              after.isFinite,
              before > after
        else {
            return nil
        }
        return floor(before - after)
    }

    private static func strippingSystemPrefix(from text: String) -> String {
        let prefix = "[System] "
        return text.hasPrefix(prefix) ? String(text.dropFirst(prefix.count)) : text
    }
}

#if os(iOS)
extension ChatTranscriptRow.HistoryDivider {
    fileprivate init?(idleCompactionIn message: OpenClawChatMessage) {
        guard message.role == "assistant", let handoff = message.sourceMetadata?.contextHandoff,
              handoff.idle == true else { return nil }
        let sizes = ChatTranscriptRow.IdleSizes(
            before: handoff.promptTokensBefore,
            after: message.usage?.contextUsage.map { Double($0.promptTokens) })
        var bytes = message.id.uuid
        bytes.3 ^= 0x80
        self.init(
            id: UUID(uuid: bytes),
            kind: .idleCompaction(sizes),
            savedTokens: nil,
            timestamp: message.timestamp)
    }
}
#endif

extension ChatTranscriptRow {
    static func mergeToolResults(in messages: [OpenClawChatMessage]) -> [OpenClawChatMessage] {
        guard messages.contains(where: { $0.toolCallId != nil && $0.isToolResult }) else { return messages }
        var result: [OpenClawChatMessage] = []
        result.reserveCapacity(messages.count)
        var callIndexes: [String: Int] = [:]

        for message in messages {
            // Narration can separate calls from results, but an input or history
            // boundary ends their lookup scope even when a run ID is reused.
            if !callIndexes.isEmpty, message.historyMarker != nil || Self(message)?.startsTurn == true {
                callIndexes.removeAll(keepingCapacity: true)
            }
            guard let toolCallId = message.toolCallId, message.isToolResult,
                  let index = callIndexes[toolCallId],
                  (message.workRunID != nil && message.workRunID == result[index].workRunID) ||
                  (index == result.count - 1 &&
                      (message.workRunID == nil || result[index].workRunID == nil))
            else {
                if !message.isForwardedTurnBoundary {
                    for block in message.content where block.isToolCall {
                        if let id = block.id { callIndexes[id] = result.count }
                    }
                    if let id = message.toolCallId { callIndexes[id] = result.count }
                }
                result.append(message)
                continue
            }

            let toolText = ChatMessageVisibleText.displayText(in: message, includeThinking: false)
            // Preserve empty results too: receiving a result owns the outcome,
            // independently of whether it contains display text.
            result[index].content.append(
                OpenClawChatMessageContent(
                    type: "tool_result",
                    text: toolText,
                    id: toolCallId,
                    name: message.toolName,
                    details: message.details,
                    isError: message.isError))

            if let terminal = message.activity {
                result[index].activity = (result[index].activity ?? [])
                    .filter { $0.toolCallId != toolCallId } + terminal
            }
        }

        return result
    }
}

extension ChatTranscriptRow {
    /// Tool search records each call twice: the dispatcher's own call (with its result) and a nested
    /// row whose call names it as `parentToolCallId`. Both are one invocation with one outcome, so the
    /// nested row presents it and the envelope leaves the transcript (web chat-message.tools.test.tsx:532-534).
    /// Other containers (a code-mode `exec`) keep their row: their own outcome can differ from a child's.
    static func retiringDispatchEnvelopes(in messages: [OpenClawChatMessage]) -> [OpenClawChatMessage] {
        let parents = Set(messages.lazy.filter(\.isNestedToolActivity).flatMap(\.content)
            .compactMap(\.parentToolCallId))
        guard !parents.isEmpty else { return messages }
        var inputs: [String: (runID: String?, args: AnyCodable?)] = [:]
        return messages.compactMap { message in
            if message.role.lowercased() == "user" { inputs.removeAll() }
            if message.isNestedToolActivity {
                var restored = message
                for index in message.content.indices where message.content[index].hasOmittedInput {
                    guard let call = message.content[index].parentToolCallId.flatMap({ inputs[$0] }),
                          call.runID == nil || message.workRunID == nil || call.runID == message.workRunID
                    else { continue }
                    restored.content[index].arguments = call.args
                }
                return restored
            }
            if message.isToolResult {
                let retired = message.toolCallId.map(parents.contains) == true &&
                    ChatToolActivity.isDispatcher(message.toolName)
                return retired ? nil : message
            }
            guard message.role.lowercased() == "assistant" else { return message }
            let retired = Set(message.content.compactMap { block -> String? in
                guard block.isToolCall, ChatToolActivity.isDispatcher(block.name),
                      let id = block.id, parents.contains(id) else { return nil }
                inputs[id] = (
                    message.workRunID,
                    ToolDisplayRegistry.operationCall(name: block.name, args: block.arguments).args)
                return id
            })
            guard !retired.isEmpty else { return message }
            var kept = message
            kept.content = message.content.filter { block in
                !(block.isToolCall || block.isToolResult) || block.id.map(retired.contains) != true
            }
            kept.activity = message.activity?.filter { $0.toolCallId.map(retired.contains) != true }
            // A message that carried only envelopes would otherwise split the activity around it.
            return kept.content.isEmpty ? nil : kept
        }
    }
}

extension OpenClawChatMessageContent {
    fileprivate var hasOmittedInput: Bool {
        self.isToolCall && self.arguments?.stringValue == "[Nested tool input omitted: exceeds display limit]"
    }
}

extension OpenClawChatMessage {
    /// A row woken by its own exec, a restart, or a subagent: it resumes this session's work.
    var resumesProjectedTurn: Bool {
        ["exec", "restart", "subagent"].contains(self.sourceMetadata?.continuation?.source ?? "")
    }
}
