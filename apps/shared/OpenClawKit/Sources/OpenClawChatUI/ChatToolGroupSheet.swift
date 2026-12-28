#if os(iOS)
import OpenClawKit
import SwiftUI

enum ChatToolSheetSelection: Identifiable {
    case run(String, [ChatToolActivityItem])
    case work(ChatTranscriptRow.CompletedWork)
    case calls([ChatToolActivityItem], source: UUID, runID: String?)

    var id: String {
        switch self {
        case let .run(id, _): id
        case let .work(work): work.id.uuidString
        case let .calls(items, source, _): "\(source):\(items.first?.id ?? "")"
        }
    }
}

extension ChatTranscriptPresentation {
    func toolItems(in messages: some Sequence<OpenClawChatMessage>, live: [OpenClawChatPendingToolCall])
        -> [ChatToolActivityItem]
    {
        let liveByRun = Dictionary(grouping: live, by: \.runID)
        var seen = Set<String>()
        return messages.flatMap { message in
            let pending = live.isEmpty ? [] : liveByRun[message.workRunID] ?? []
            return ChatToolActivity.items(message: message, liveTools: pending)
                .flatMap { self.repeats.attempts[$0.id] ?? [$0] }
        }.filter { $0.isVisible && seen.insert($0.id).inserted }
    }

    func toolItems(for run: String, live: [OpenClawChatPendingToolCall]) -> [ChatToolActivityItem] {
        let start = self.activeTurnStart.flatMap { $0.run == run ? $0 : nil }
        var joined = self.narratedStretch.flatMap { $0.run == run ? $0.messages : nil } ?? []
        // An open live sheet follows its stretch when history replaces it with a settled disclosure.
        for index in self.rows.indices.dropFirst(start?.row ?? 0) {
            if case let .completedWork(work) = self.rows[index], work.isActivityRun,
               work.messages.contains(where: { $0.workRunID == run })
            { joined.formUnion(work.messages.map(\.id)) }
        }
        return self.toolItems(
            in: self.inspectionRows.indices.dropFirst(start?.inspectionRow ?? 0).lazy.compactMap { index in
                self.inspectionRows[index].workMessage
            }.filter { $0.workRunID == run || joined.contains($0.id) },
            live: live)
    }
}

extension EnvironmentValues {
    @Entry var openClawOpenToolSheet: (([ChatToolActivityItem]) -> Void)?
}

struct ChatToolGroupPresentation: View {
    let selection: ChatToolSheetSelection
    let transcript: ChatTranscriptPresentation
    let viewModel: OpenClawChatViewModel
    let displayOptions: OpenClawChatDisplayOptions
    let openChat: (String) -> Void

    var body: some View {
        let focus: String? = if case let .calls(items, _, _) = self.selection,
                                items.count == 1
        {
            items[0].id
        } else { nil }
        ChatToolGroupSheet(
            selection: self.currentSelection,
            focusedCallID: focus,
            liveTools: self.viewModel.toolActivities,
            displayOptions: self.displayOptions,
            openChat: self.openChat)
            .environment(\.openClawToolRepeats, self.transcript.repeats)
    }

    private var currentSelection: ChatToolSheetSelection {
        let rows = self.transcript.inspectionRows
        let source: UUID
        let run: String?
        let anchorCall: String?
        switch self.selection {
        case let .run(id, previous):
            let items = self.transcript.toolItems(for: id, live: self.viewModel.toolActivities)
            return .run(id, items.isEmpty ? previous : items)
        case let .work(work):
            // Usually the transcript already has the exact updated stretch. Reproject only across a history handoff.
            for row in self.transcript.rows {
                if case let .completedWork(current) = row, current.isActivityRun == work.isActivityRun,
                   current.id == work.id
                {
                    return .work(current)
                }
            }
            guard work.isActivityRun, let first = work.messages.first else { return self.selection }
            source = first.id
            run = first.workRunID
            anchorCall = first.content.first(where: \.isToolCall)?.id
        case let .calls(items, messageID, runID):
            source = messageID
            run = runID
            anchorCall = items.first?.id
        }
        // First locate the tapped message. If history took over a live row, locate its canonical call.
        let index = rows.firstIndex { $0.workMessage?.id == source } ?? rows.firstIndex { row in
            guard let message = row.workMessage, let run, let anchorCall, message.workRunID == run else { return false }
            return message.content.contains { $0.isToolCall && $0.id == anchorCall }
        }
        guard let index else { return self.selection }
        let start = rows[...index].lastIndex(where: \.startsTurn) ?? rows.startIndex
        let end = rows[(index + 1)...].firstIndex { $0.startsTurn || $0.isToolHistoryBoundary } ?? rows.endIndex
        let lower = rows[start...index].lastIndex(where: \.isToolHistoryBoundary) ?? start
        let turn = rows[lower..<end]
        switch self.selection {
        case .run: return self.selection // Resolved by run identity above.
        case let .work(selected):
            let parts = turn.flatMap { row -> [ChatTranscriptRow] in
                row.workMessage?.workPresentationParts.map(ChatTranscriptRow.message) ?? [row]
            }
            // Same owner as the transcript; a later "Worked" disclosure must not widen this open stretch.
            let shown = ChatTranscriptRow.hidingProgressUpdates(in: parts, options: self.displayOptions)
            for row in ChatTranscriptRow.coalescingActivityRuns(shown) {
                if case let .completedWork(work) = row, work.messages.contains(where: {
                    $0.presentationID == selected.anchorID || ($0.workRunID == run && anchorCall != nil &&
                        $0.content.contains { $0.isToolCall && $0.id == anchorCall })
                }) { return .work(work) }
                if case let .message(message) = row, message.isActivityRow,
                   message.id == source || (message.workRunID == run && anchorCall != nil &&
                       message.content.contains { $0.isToolCall && $0.id == anchorCall })
                { return .work(selected.replacingMessages([message])) }
            }
            return self.selection
        case let .calls(selected, _, _):
            let selectedIDs = Set(selected.map(\.id))
            let live = self.viewModel.toolActivities
            let peers = turn.compactMap(\.workMessage)
                .filter { run == nil || $0.workRunID == nil || $0.workRunID == run }
            let calls = self.transcript.toolItems(in: peers, live: live)
                .filter { selected.count == 1 || selectedIDs.contains($0.id) }
            return calls
                .contains(where: { $0.id == selected.first?.id }) ? .calls(calls, source: source, runID: run) : self
                .selection
        }
    }
}

extension ChatTranscriptRow {
    fileprivate var isToolHistoryBoundary: Bool {
        if case .historyDivider = self { return true }
        return false
    }
}

struct ChatToolGroupRow: View {
    let work: ChatTranscriptRow.CompletedWork
    let liveTools: [OpenClawChatPendingToolCall]
    let open: () -> Void
    var body: some View {
        Button(action: self.open) {
            ChatToolRowLabel(symbol: "rectangle.stack", disclosure: .zero) {
                Text(verbatim: ChatCompletedWorkSummary.label(work: self.work, liveTools: self.liveTools))
                    .font(OpenClawChatTypography.callout)
            }
            // Keep the settled label on the working line’s baseline without moving the answer below it.
            .padding(.bottom, ChatTypingIndicatorBubble.inspectionPadding)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("chat-tool-group")
        .transaction { $0.animation = nil }
    }
}

struct ChatToolGroupSheet: View {
    let selection: ChatToolSheetSelection
    let liveTools: [OpenClawChatPendingToolCall]
    let displayOptions: OpenClawChatDisplayOptions
    let openChat: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openClawToolRepeats) private var repeats
    @Environment(OpenClawChatViewModel.self) private var chatModel: OpenClawChatViewModel?
    @State private var detent: PresentationDetent = .medium
    let focusedCallID: String?
    @State private var path: [String]
    @State private var followsLiveTail = true

    init(
        selection: ChatToolSheetSelection,
        focusedCallID: String?,
        liveTools: [OpenClawChatPendingToolCall],
        displayOptions: OpenClawChatDisplayOptions,
        openChat: @escaping (String) -> Void)
    {
        self.selection = selection
        self.focusedCallID = focusedCallID
        self.liveTools = liveTools
        self.displayOptions = displayOptions
        self.openChat = openChat
        self._path = State(initialValue: focusedCallID.map { [$0] } ?? [])
    }

    private enum Step: Identifiable {
        case tool(String, ToolSheetStep)
        case note(String, String)

        var id: String {
            switch self {
            case let .tool(id, _), let .note(id, _): id
            }
        }
    }

    private var steps: [Step] {
        func tool(_ item: ChatToolActivityItem, id: String) -> Step {
            let chat = item.addressedSessionKey.flatMap { self.chatModel?.addressedChatName(for: $0) }
            let child = item.sessionLaunch?.childKey.flatMap { self.chatModel?.activityChildren.rows[$0] }
                .flatMap { ChatActivityChild.roster([$0]).first }
            let startedAt = item.isPending ? self.liveTools.first { $0.id == item.id && !$0.isComplete }?
                .startedAt : nil
            return .tool(id, ToolSheetStep(item: item, chatName: chat, child: child, startedAt: startedAt))
        }
        guard case let .work(work) = self.selection else {
            let items: [ChatToolActivityItem] = switch self.selection {
            case let .run(_, items), let .calls(items, _, _): items
            case .work: []
            }
            return items.map { tool($0, id: $0.id) }
        }
        var result: [Step] = []
        var seen = Set<String>()
        for message in work.messages {
            if !work.isActivityRun, message.role.lowercased() == "assistant" {
                let note = ChatMessageVisibleText.visibleText(in: message)
                if !note.isEmpty { result.append(.note(message.presentationID.uuidString, note)) }
                if self.displayOptions.contains(.reasoning) {
                    for (index, block) in message.content.enumerated() where block.type?.lowercased() == "thinking" {
                        if let thinking = block.thinking, !thinking.isEmpty {
                            result.append(.note("\(message.presentationID):\(index)", thinking))
                        }
                    }
                }
            }
            guard self.displayOptions.contains(.toolActivity) else { continue }
            let items = ChatToolActivity.items(message: message, liveTools: self.liveTools)
                .flatMap { self.repeats.attempts[$0.id] ?? [$0] }
            for item in items {
                let id = "\(message.workRunID ?? ""):\(item.id)"
                guard seen.insert(id).inserted else { continue }
                result.append(tool(item, id: id))
            }
        }
        return result
    }

    var body: some View {
        let steps = self.steps
        Group {
            if steps.count == 1, let focusedCallID, case let .tool(id, tool) = steps[0], id == focusedCallID {
                NavigationStack {
                    ChatToolStepDetail(step: tool, openChat: self.openChat)
                        .toolbar { OpenClawSheetCloseItem(identifier: "chat-tool-sheet-close") { self.dismiss() } }
                }
            } else {
                NavigationStack(path: self.$path) {
                    ScrollViewReader { proxy in
                        ScrollView {
                            LazyVStack(alignment: .leading, spacing: 0) {
                                ForEach(Array(steps.enumerated()), id: \.element.id) { index, step in
                                    self.row(step, first: index == 0, last: index == steps.count - 1).id(step.id)
                                }
                            }
                            .padding(.horizontal, 20)
                            .padding(.vertical, 8)
                        }
                        .onScrollPhaseChange { previous, current, context in
                            if current == .interacting { self.followsLiveTail = false }
                            if current == .idle, previous == .interacting || previous == .decelerating {
                                self.followsLiveTail = context.geometry.visibleRect.maxY >= context.geometry.contentSize
                                    .height - 12
                            }
                        }
                        .onScrollGeometryChange(for: CGFloat.self) { geometry in
                            // A short timeline starts under the toolbar; only follow once its end overflows.
                            let viewport = geometry.containerSize.height - geometry.contentInsets.top - geometry
                                .contentInsets.bottom
                            return geometry.contentSize.height > viewport ? geometry.contentSize.height : 0
                        } action: { _, overflowingHeight in
                            if overflowingHeight > 0, case .run = self.selection,
                               self.path.isEmpty, self.followsLiveTail, let tail = steps.last?.id
                            {
                                proxy.scrollTo(tail, anchor: .bottom)
                            }
                        }
                        .onChange(of: self.path, initial: true) { previous, current in
                            if !current.isEmpty { self.followsLiveTail = false }
                            if current.isEmpty, let focus = previous.last ?? self.focusedCallID {
                                proxy.scrollTo(focus)
                            }
                        }
                    }
                    .toolSheetHeader(String(localized: "Activity")) { Text(verbatim: self.summary(count: steps.count)) }
                    .toolbar { OpenClawSheetCloseItem(identifier: "chat-tool-sheet-close") { self.dismiss() } }
                    .navigationDestination(for: String.self) { id in
                        if let step = steps.first(where: { $0.id == id }), case let .tool(_, tool) = step {
                            ChatToolStepDetail(step: tool, openChat: self.openChat)
                                .containerBackground(Color(uiColor: .systemGroupedBackground), for: .navigation)
                        }
                    }
                }
            }
        }
        .openClawSheetHeaderEdge()
        .tint(.primary)
        .presentationDetents([.medium, .large], selection: self.$detent)
        .presentationDragIndicator(.visible)
        .presentationBackground(Color(uiColor: .systemGroupedBackground))
        .accessibilityIdentifier("chat-tool-sheet")
    }

    private func summary(count: Int) -> String {
        let countLabel = count == 1 ? String(localized: "1 step") :
            String(format: String(localized: "%lld steps"), Int64(count))
        guard case let .work(work) = self.selection,
              let duration = work.durationMilliseconds.flatMap(ChatWorkingDurationFormatter.completed(milliseconds:))
        else { return countLabel }
        return "\(countLabel) · \(duration)"
    }

    @ViewBuilder
    private func row(_ step: Step, first: Bool, last: Bool) -> some View {
        switch step {
        case let .tool(id, tool):
            Group {
                if let key = tool.childKey {
                    Button { self.openChat(key) } label: { self.toolRow(tool, first: first, last: last) }
                        .accessibilityHint("Opens the child’s chat")
                        .contextMenu {
                            Button { self.path.append(id) } label: { Label("Details", systemImage: "info.circle") }
                        }
                        .accessibilityAction(named: Text("Details")) { self.path.append(id) }
                } else {
                    NavigationLink(value: id) { self.toolRow(tool, first: first, last: last) }
                }
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("chat-tool-step-\(tool.item.id)")
        case let .note(_, text):
            HStack(alignment: .center, spacing: 12) {
                self.marker(first: first, last: last) { Image(systemName: "text.bubble").font(.system(size: 17)) }
                Text(verbatim: text)
                    .font(OpenClawChatTypography.footnote)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .padding(.vertical, 12)
            }
        }
    }

    private func toolRow(_ step: ToolSheetStep, first: Bool, last: Bool) -> some View {
        HStack(spacing: 12) {
            self.marker(first: first, last: last) {
                if step.item.sessionLaunch != nil {
                    Image(decorative: "bot", bundle: .module)
                        .renderingMode(.template)
                        .resizable()
                        .scaledToFit()
                        .frame(width: 20, height: 20)
                } else {
                    Image(systemName: step.symbol).font(.system(size: 17))
                }
            }
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: step.rowTitle)
                    .font(OpenClawChatTypography.settingsBody)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .modifier(ChatTextShimmer(active: step.item.isPending, highlight: .primary))
                ToolSheetStatus(step: step, isRow: true)
                    .font(OpenClawChatTypography.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            .padding(.vertical, 8)
            Spacer(minLength: 0)
        }
        .frame(minHeight: 54)
        .contentShape(Rectangle())
    }

    private func marker(first: Bool, last: Bool, @ViewBuilder icon: () -> some View) -> some View {
        ZStack {
            GeometryReader { geometry in
                let mid = geometry.size.height / 2
                Path { line in
                    if !first {
                        line.move(to: CGPoint(x: 12, y: 0))
                        line.addLine(to: CGPoint(x: 12, y: max(0, mid - 14)))
                    }
                    if !last {
                        line.move(to: CGPoint(x: 12, y: mid + 14))
                        line.addLine(to: CGPoint(x: 12, y: geometry.size.height))
                    }
                }
                .stroke(.quaternary, lineWidth: 1)
            }
            icon().foregroundStyle(.secondary)
        }
        .frame(width: 24)
        .accessibilityHidden(true)
    }
}

struct ToolSheetStep {
    let item: ChatToolActivityItem
    let chatName: String?
    let child: ChatActivityChild?
    let startedAt: Double?

    private var call: (name: String?, args: AnyCodable?) {
        ToolDisplayRegistry.displayCall(name: self.item.name, args: self.item.arguments)
    }

    private var display: ToolDisplaySummary {
        ToolDisplayRegistry.resolve(name: self.call.name, args: self.call.args)
    }

    var symbol: String {
        ChatToolIcon.symbol(for: self.display.name, icon: self.display.icon)
    }

    var isCommand: Bool {
        ChatToolActivityItem.commandToolNames.contains(self.call.name?.lowercased() ?? "")
    }

    var title: String {
        self.item.commandPreview ?? self.item.sessionLaunch?.label ?? self.item.stepTitle(chatName: self.chatName)
    }

    var rowTitle: String {
        self.item.sessionLaunch?.label ?? self.item.stepTitle(chatName: self.chatName)
    }

    var toolName: String {
        self.isCommand ? String(localized: "Command") : self.display.title
    }

    var subtitle: String? {
        if self.item.commandText != nil || self.item.sessionLaunch != nil { return nil }
        if self.item.addressedSessionKey != nil {
            return self.item.namesChatInTitle ? nil : self.chatName ?? self.item.callLabel
        }
        // The title already says the action. Bridge selectors belong in Input, not the timeline.
        let display = self.display
        if display.name.lowercased() == "toolsearch", display.detail?.hasPrefix("select:") == true { return nil }
        return display.detail
    }

    var childKey: String? {
        guard let launch = self.item.sessionLaunch, launch.phase == .succeeded else { return nil }
        return launch.childKey
    }

    private var recordedDetails: [String: AnyCodable]? {
        (self.item.details ?? self.item.outcomeDetails)?.dictionaryValue
    }

    var status: String {
        if let launch = self.item.sessionLaunch {
            let kind = launch.kind == .subagent ? String(localized: "Subagent") : String(localized: "Child chat")
            return "\(kind) · \(self.child.map { ChatActivityChildFacts.stateName($0.state) } ?? launch.verb)"
        }
        if let review = self.unapprovedReview {
            let title = String(localized: review.title)
            return review.outcome.map { "\(title) · \(String(localized: $0))" } ?? title
        }
        let details = self.recordedDetails
        let timedOut = details?["timedOut"]?.boolValue == true || details?["status"]?.stringValue == "timeout"
        if details?["code"]?.stringValue == "SYSTEM_RUN_DENIED" {
            return timedOut ? String(localized: "Approval expired") : String(localized: "Denied")
        }
        if timedOut { return String(localized: "Timed out") }
        let runsCommand = self.isCommand ||
            ["gateway_exec", "node_exec", "sandbox_exec"].contains(self.call.name?.lowercased() ?? "")
        if runsCommand, !self.item.isPending, details?["status"]?.stringValue == "running" {
            return String(localized: "In background")
        }
        if self.item.isError, let code = self.item.exitCode, code != 0 {
            return String(format: String(localized: "Exit %lld"), Int64(code))
        }
        return switch self.item.displayState {
        case .running: String(localized: "Running")
        case .finished: String(localized: "Done")
        default: String(localized: self.item.statusTitle)
        }
    }

    private var unapprovedReview: ChatToolReview.Status? {
        self.item.reviewStatus.flatMap { $0 == .approved ? nil : $0 }
    }

    var isLive: Bool {
        self.startedAt != nil || self.child?.state == .working
    }

    var isFailure: Bool {
        guard let child = self.child else { return self.item.isError }
        return child.state == .failed || child.state == .timedOut
    }

    func duration(now: Date) -> String? {
        if let child = self.child { return ChatActivityChildFacts.duration(child, now: now) }
        let milliseconds = self.startedAt.map { now.timeIntervalSince1970 * 1000 - $0 }
            ?? self.recordedDetails?["durationMs"]?.doubleValue
        return milliseconds.flatMap(ChatWorkingDurationFormatter.completed(milliseconds:))
    }

    var input: String? {
        if self.isCommand, let command = self.call.args?.dictionaryValue?["command"]?.stringValue { return command }
        guard let args = self.call.args else { return nil }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(args)).flatMap { String(data: $0, encoding: .utf8) }
    }

    var output: String? {
        if let result = self.item.resultText ?? self.item.outcomeText, !result.isEmpty { return result }
        guard let details = self.item.details ?? self.item.outcomeDetails else { return self.item.failureReason }
        if !self.item.reviews.isEmpty, var fields = details.dictionaryValue {
            fields.removeValue(forKey: "approvalReviews")
            fields.removeValue(forKey: "approvalReviewOutcome")
            return fields.isEmpty ? nil : Self.json(AnyCodable(fields))
        }
        return Self.json(details)
    }

    private static func json(_ details: AnyCodable) -> String? {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(details)).flatMap { String(data: $0, encoding: .utf8) }
    }
}

private struct ToolSheetStatus: View {
    let step: ToolSheetStep
    var isRow = false

    var body: some View {
        if self.step.isLive {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                self.line(now: context.date).monospacedDigit()
            }
        } else {
            self.line(now: .now)
        }
    }

    private func line(now: Date) -> Text {
        let status = Text(verbatim: self.step.status)
        let duration = Text(verbatim: self.step.duration(now: now).map { " · \($0)" } ?? "")
        let target = Text(verbatim: self.isRow ? self.step.subtitle.map { " · \($0)" } ?? "" : "")
        return (self.isRow && self.step.isFailure
            ? status.foregroundStyle(Color(uiColor: .systemRed)) : status) + duration + target
    }
}

extension View {
    fileprivate func toolSheetHeader(_ title: String, @ViewBuilder subtitle: () -> some View) -> some View {
        let detail = subtitle()
        return self.navigationTitle(Text(verbatim: title))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    VStack(spacing: 1) {
                        Text(verbatim: title)
                            .font(OpenClawChatTypography.display(size: 17, weight: .semibold, relativeTo: .headline))
                        detail.font(OpenClawChatTypography.caption).foregroundStyle(.secondary)
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(.isHeader)
                }
            }
    }
}

private struct ChatToolStepDetail: View {
    let step: ToolSheetStep
    let openChat: (String) -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                if self.step.item.reviewStatus == .approved {
                    Text(ChatToolReview.Status.approved.title).font(OpenClawChatTypography.settingsBody)
                } else if !self.step.isCommand || self.step.input == nil {
                    Text(verbatim: self.step.title).font(OpenClawChatTypography.settingsBody)
                }
                if let purpose = self.step.item.commandPurpose, purpose != self.step.title {
                    Text(verbatim: purpose).font(OpenClawChatTypography.footnote).foregroundStyle(.secondary)
                }
                if let input = self.step.input {
                    self.block(
                        title: self.step.isCommand ? "Command" : "Input",
                        copyLabel: self.step.isCommand ? "Copy command" : "Copy input",
                        text: input)
                }
                ChatToolReviewSections(reviews: self.step.item.reviews)
                if let output = self.step.output {
                    self.block(title: "Output", copyLabel: "Copy output", text: output)
                    if self.step.item.isCatalogTruncated { ChatCatalogCutoffLabel() }
                }
                if let key = self.step.childKey {
                    Button { self.openChat(key) } label: { Text("Open chat").font(OpenClawChatTypography.body) }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
        .toolSheetHeader(self.step.toolName) { ToolSheetStatus(step: self.step) }
    }

    private func block(title: LocalizedStringKey, copyLabel: LocalizedStringKey, text: String) -> some View {
        ChatSection(title) {
            ChatCopyButton(text: text, label: copyLabel, symbolSize: 15).padding(.trailing, -14)
        } content: {
            Text(verbatim: text)
                .font(OpenClawChatTypography.mono(size: 14, relativeTo: .footnote))
                .textSelection(.enabled)
                .chatReadingText()
                .chatSectionSurface()
        }
    }
}
#endif
