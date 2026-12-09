#if os(iOS)
import OpenClawProtocol
import SwiftUI
import UIKit

/// The sheet behind each activity pill. Same family as the model and "+" sheets: a system sheet with a
/// grabber, an inset grouped list under an inline title, and Close on the leading side.
struct ChatActivitySheetView: View {
    let viewModel: OpenClawChatViewModel
    let sheet: ChatActivitySheet
    let onOpenChild: (String, String) -> Void
    let onHideProgress: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var path: [String]
    @State private var expanded: Bool?
    @State private var fittedHeight: CGFloat?

    init(
        viewModel: OpenClawChatViewModel,
        sheet: ChatActivitySheet,
        onOpenChild: @escaping (String, String) -> Void,
        onHideProgress: @escaping () -> Void)
    {
        self.viewModel = viewModel
        self.sheet = sheet
        self.onOpenChild = onOpenChild
        self.onHideProgress = onHideProgress
        if case let .pullRequest(id, true) = sheet {
            self._path = State(initialValue: [id])
        } else {
            self._path = State(initialValue: [])
        }
    }

    var body: some View {
        if self.sheet == .goal {
            ChatActivityGoalPage(viewModel: self.viewModel)
        } else if case let .suggestion(id) = self.sheet {
            if #available(iOS 26.0, *) {
                ChatSuggestionSheet(viewModel: self.viewModel, suggestionID: id)
            }
        } else {
            self.listSheet
        }
    }

    private var listSheet: some View {
        NavigationStack(path: self.$path) {
            self.root
                .listStyle(.insetGrouped)
                .listSectionSpacing(.compact)
                .contentMargins(.top, self.listTopMargin, for: .scrollContent)
                .onScrollGeometryChange(for: CGFloat.self) {
                    $0.contentSize.height + $0.contentInsets.top + $0.contentInsets.bottom
                } action: { _, height in
                    // The plan's rows settle after the first pass. Its floating actions cover whatever the resting
                    // height leaves out, so that sheet keeps fitting its content until the reader expands it.
                    if self.sheet == .progress, self.path.isEmpty, self.expanded != true, height > 0 {
                        self.fittedHeight = height
                    }
                }
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    OpenClawSheetCloseItem(identifier: "chat-activity-sheet-close") { self.dismiss() }
                }
        }
        .tint(.primary)
        .accessibilityIdentifier("chat-activity-sheet")
        .presentationDetents([self.restingDetent, .large], selection: Binding(
            get: { (self.expanded ?? (self.sheet == .subagents)) ? .large : self.restingDetent },
            set: { self.expanded = $0 == .large }))
        .presentationContentInteraction(self.isPullRequest ? .scrolls : .automatic)
        .presentationDragIndicator(.visible)
        // Below full height iOS draws a sheet as glass, which lets the composer's red button tint it.
        .presentationBackground(Color(uiColor: .systemGroupedBackground))
    }

    /// Before iOS 26 the Subagents tabs sit in a bar above the list, which already spaces the first row.
    private var listTopMargin: CGFloat {
        if #unavailable(iOS 26), self.sheet == .subagents { return 0 }
        return ChatModelPickerSheet.listTopMargin
    }

    private var isPullRequest: Bool {
        if case .pullRequest = self.sheet { return true }
        return false
    }

    private var restingDetent: PresentationDetent {
        if self.sheet == .subagents || self.isPullRequest { return .medium }
        let fitted = (self.fittedHeight ?? 0) - ChatActivitySheetMetrics.emptySpaceAfterLastGroup
        return .height(max(ChatActivitySheetMetrics.minimumHeight, fitted))
    }

    @ViewBuilder
    private var root: some View {
        switch self.sheet {
        case .goal, .suggestion:
            EmptyView() // The Goal and a suggestion own their presentations.
        case .progress:
            ChatActivityProgressPage(
                viewModel: self.viewModel,
                onHide: {
                    self.onHideProgress()
                    self.dismiss()
                },
                onTurnOff: { self.dismiss() })
        case .subagents:
            ChatActivitySubagentsPage(onOpen: self.onOpenChild, viewModel: self.viewModel)
        case .pullRequest(_, true):
            List(self.viewModel.linkedPullRequests, id: \.url) { pr in
                ChatPRListRow(
                    pr: pr,
                    status: self.pullRequestStatus,
                    date: self.viewModel.pullRequestWatch.reader.entries[pr.url]?.overview.date,
                    showsAuthor: true)
                {
                    self.path.append(pr.id)
                }
                .listRowInsets(EdgeInsets())
                .accessibilityIdentifier("chat-pr-list-\(pr.id)")
            }
            .navigationTitle(Text("Pull requests"))
            .toolbarBackground(.hidden, for: .navigationBar)
            .navigationDestination(for: String.self) { id in
                self.pullRequestPage(id)
                    .contentMargins(.top, self.listTopMargin, for: .scrollContent)
                    .containerBackground(Color(uiColor: .systemGroupedBackground), for: .navigation)
            }
        case let .pullRequest(id, false):
            self.pullRequestPage(id)
        }
    }

    private var pullRequestStatus: String {
        self.viewModel.sessionPullRequests
            .flatMap { $0.key == self.viewModel.sessionKey ? $0.snapshot.status : nil } ?? ""
    }

    private func pullRequestPage(_ id: String) -> some View {
        ChatActivityPullRequestPage(viewModel: self.viewModel, pullRequestID: id)
            .navigationBarTitleDisplayMode(.inline)
            .modifier(ChatPRSheetActions(viewModel: self.viewModel, id: id, dismiss: self.dismiss))
    }
}

enum ChatActivitySheetMetrics {
    static let minimumHeight: CGFloat = 280
    /// What an inset grouped list runs on past its last group, as the "+" sheet measured it (iOS 27.2):
    /// without it the sheet rests with an empty band above the home indicator.
    static let emptySpaceAfterLastGroup: CGFloat = 43.8
}

// MARK: - Goal

private struct ChatActivityGoalPage: View {
    let viewModel: OpenClawChatViewModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @State private var controls = (update: false, clear: false)
    @State private var confirmsDelete = false
    @State private var editingGoal: OpenClawChatSessionGoal?
    @State private var draft = ""
    @State private var error: String?
    @State private var retrying = false
    @State private var expanded = false
    @State private var headerHeight: CGFloat = 76
    @State private var objectiveHeight: CGFloat = 52
    @State private var noteHeight: CGFloat = 0
    @State private var bottomHeight: CGFloat = 64
    @State private var progressHeight: CGFloat = 44

    private var current: OpenClawChatSessionGoal? {
        self.viewModel.currentSessionEntry()?.goal
    }

    private var editing: Bool {
        self.editingGoal != nil
    }

    private var objective: String {
        self.draft.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var pending: Bool {
        self.viewModel.goalActivity.pending
    }

    private var disabled: Bool {
        !self.viewModel.canManageGoal || self.pending
    }

    var body: some View {
        let goal = self.editingGoal ?? self.current.flatMap { $0.isPresentable ? $0 : nil }
        let operation = self.viewModel.goalActivity.operation.flatMap { $0.goalID == goal?.id ? $0 : nil }
        let retry = operation != nil && (!self.pending || self.retrying)
        let note = goal?.lastStatusNote?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let budget = goal.flatMap(ChatGoalBudget.init)
        let resting = PresentationDetent.height(ceil(self.headerHeight + min(self.objectiveHeight, 198) +
                (note.isEmpty ? 0 : min(self.noteHeight, 96) + 12) + (budget == nil ? 0 : self.progressHeight) +
                (goal == nil ? 0 : self.bottomHeight) + 8))
        VStack(alignment: .leading, spacing: 0) {
            self.header(goal: goal, budget: budget, retry: retry)
                .padding(.top, 20)
                .padding(.bottom, 12)
                // The native Save circle is shorter than the Edit capsule; keep the fitted reading row.
                .frame(minHeight: self.editing ? self.headerHeight : nil)
                .fixedSize(horizontal: false, vertical: true)
                .layoutPriority(2)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { self.headerHeight = $0 }
            if let goal {
                ChatGoalScrollRegion(height: self.$objectiveHeight, limit: self.expanded ? .infinity : 198) {
                    Group {
                        if self.editing {
                            ChatGoalDraftField(draft: self.$draft, pending: self.pending)
                                .accessibilityLabel(Text("Goal text"))
                        } else {
                            Text(verbatim: goal.objective ?? "")
                                .textSelection(.enabled)
                                .accessibilityIdentifier("chat-activity-goal-objective")
                        }
                    }
                    .font(OpenClawChatTypography.settingsBody)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 18)
                    .padding(.vertical, 15)
                }
                .background(
                    Color(uiColor: self.colorScheme == .dark
                        ? .tertiarySystemGroupedBackground : .secondarySystemGroupedBackground),
                    in: RoundedRectangle(cornerRadius: 26))
                .clipShape(.rect(cornerRadius: 26))
                if let budget {
                    self.progress(budget, for: goal)
                        .fixedSize(horizontal: false, vertical: true)
                        .layoutPriority(2)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { self.progressHeight = $0 }
                }
                if !note.isEmpty {
                    ChatGoalScrollRegion(height: self.$noteHeight, limit: self.expanded ? 198 : 96) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("Latest note").fontWeight(.semibold)
                            Text(verbatim: note).textSelection(.enabled)
                        }
                        .font(OpenClawChatTypography.settingsFootnote)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 18)
                    }
                    .padding(.top, 12)
                }
                if !self.editing { Spacer(minLength: 0) }
                self.bottom(goal: goal, operation: operation, retry: retry)
                    .fixedSize(horizontal: false, vertical: true)
                    .layoutPriority(2)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { self.bottomHeight = $0 }
                if self.editing { Spacer(minLength: 0) }
            } else {
                ChatActivityEmptyRow(text: String(localized: "No goal"))
                    .padding(.horizontal, 18)
                Spacer(minLength: 0)
            }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
        .tint(.primary)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-activity-sheet")
        // Keep a compact editor compact when the keyboard appears. An already expanded sheet stays expanded.
        .presentationDetents(self.editing && !self.expanded ? [resting] : [resting, .large], selection: Binding(
            get: { self.expanded ? .large : resting },
            set: { self.expanded = $0 == .large }))
        .presentationContentInteraction(.scrolls)
        .presentationDragIndicator(.visible)
        .presentationBackground(Color(uiColor: .systemGray6))
        .task(id: self.viewModel.healthOK ? self.viewModel.sessionMetadataGeneration : nil) {
            guard self.viewModel.healthOK,
                  let transport = self.viewModel.transport as? any OpenClawChatGoalTransport else { return }
            self.controls = await transport.goalControls()
        }
    }

    private func header(goal: OpenClawChatSessionGoal?, budget: ChatGoalBudget?, retry: Bool) -> some View {
        ZStack {
            VStack(spacing: 1) {
                Text("Goal").font(OpenClawChatTypography.body(size: 17, weight: .semibold, relativeTo: .headline))
                if let goal {
                    let status = self.viewModel.goalOperationLabel(for: goal) ?? Self.statusName(goal.status)
                    Group {
                        if budget == nil, let created = goal.createdAt {
                            ChatActivityElapsed(since: created, until: goal.statusChangedAt, prefix: status)
                        } else {
                            Text(verbatim: status)
                        }
                    }
                    .font(OpenClawChatTypography.caption)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("chat-goal-status")
                }
            }
            .multilineTextAlignment(.center)
            .padding(.horizontal, 70)
            HStack {
                Button {
                    if self.editing {
                        self.endEdit()
                    } else {
                        self.dismiss()
                    }
                } label: {
                    Image(systemName: "xmark").font(.body.weight(.semibold))
                }
                .modifier(ChatActivityButtonStyle(circle: true))
                .accessibilityLabel(self.editing ? Text("Cancel") : Text("Close"))
                .accessibilityIdentifier("chat-activity-sheet-close")
                Spacer(minLength: 0)
                if let goal, self.editing {
                    Button { self.perform(.edit(self.objective), goal: goal) } label: {
                        Image(systemName: "checkmark").font(.body.weight(.semibold))
                            .opacity(self.pending ? 0 : 1)
                            .overlay { if self.pending { ProgressView().controlSize(.small) } }
                    }
                    .modifier(ChatActivityButtonStyle(circle: true, prominent: true))
                    .disabled(self.disabled || self.changed(goal) || self.objective.isEmpty ||
                        self.objective == goal.objective || self.objective.utf16.count > 16000)
                    .accessibilityLabel(Text("Save"))
                } else if let goal, self.controls.update, !retry, goal.status != .complete {
                    Button {
                        self.error = nil
                        self.draft = goal.objective ?? ""
                        self.editingGoal = goal
                    } label: { Text("Edit").font(OpenClawChatTypography.body(
                        size: 17,
                        weight: .medium,
                        relativeTo: .body)) }
                        .modifier(ChatActivityButtonStyle())
                        .disabled(self.disabled)
                        .accessibilityLabel(Text("Edit goal"))
                }
            }
        }
    }

    private func progress(_ budget: ChatGoalBudget, for goal: OpenClawChatSessionGoal) -> some View {
        VStack(spacing: 9) {
            ProgressView(value: budget.fraction)
                .tint(goal.status == .paused ? .secondary : OpenClawChatTheme.assistantText)
                .accessibilityHidden(true)
            HStack(alignment: .firstTextBaseline) {
                Text(verbatim: budget.label)
                Spacer(minLength: 8)
                if let created = goal.createdAt {
                    ChatActivityElapsed(since: created, until: goal.statusChangedAt)
                }
            }
            .font(OpenClawChatTypography.settingsFootnote)
            .foregroundStyle(.secondary)
            .monospacedDigit()
        }
        .padding(.horizontal, 18)
        .padding(.top, 14)
        .opacity(self.editing ? 0.35 : 1)
    }

    private func bottom(
        goal: OpenClawChatSessionGoal,
        operation: OpenClawChatGoalMutation?,
        retry: Bool) -> some View
    {
        let resumeBusy = goal.status != .active && (self.viewModel.hasBlockingRunActivity || self.viewModel.isSending)
        let showsControls = self.controls.update || self.controls.clear
        return VStack(alignment: .leading, spacing: 0) {
            if showsControls {
                HStack {
                    if self.controls.clear, !retry {
                        Button { self.confirmsDelete = true } label: {
                            Image(systemName: "trash").foregroundStyle(Color(uiColor: .systemRed))
                                .opacity(self.pending && operation?.action == .clear ? 0 : 1)
                                .overlay { if self.pending,
                                              operation?.action == .clear { ProgressView().controlSize(.small) }
                                }
                        }
                        .modifier(ChatActivityButtonStyle(circle: true))
                        .accessibilityLabel(Text("Delete goal"))
                        .accessibilityIdentifier("chat-goal-delete")
                        .confirmationDialog(
                            Text("Delete this goal?"),
                            isPresented: self.$confirmsDelete,
                            titleVisibility: .visible)
                        {
                            Button(role: .destructive) { self.perform(.clear, goal: goal) } label: {
                                Text("Delete goal")
                            }
                            Button(role: .cancel) {} label: { Text("Cancel") }
                        }
                    }
                    Spacer(minLength: 0)
                    if retry, let operation {
                        Button {
                            self.retrying = true
                            self.perform(operation.action, goal: goal)
                        } label: {
                            Text(operation
                                .action == .resume ? LocalizedStringKey("Retry resume") :
                                LocalizedStringKey("Check outcome"))
                                .font(OpenClawChatTypography.body(size: 17, weight: .medium, relativeTo: .body))
                                .opacity(self.pending ? 0 : 1)
                                .overlay { if self.pending { ProgressView().controlSize(.small) } }
                        }
                        .modifier(ChatActivityButtonStyle())
                    } else if self.controls.update {
                        let active = goal.status == .active
                        let busy = self.pending && (operation?.action == .pause || operation?.action == .resume)
                        Button { self.perform(active ? .pause : .resume, goal: goal) } label: {
                            HStack(spacing: 7) {
                                Image(systemName: active ? "pause.fill" : "play.fill")
                                    .font(.subheadline.weight(.semibold))
                                Text(active ? LocalizedStringKey("Pause") : LocalizedStringKey("Resume"))
                                    .font(OpenClawChatTypography.body(size: 17, weight: .medium, relativeTo: .body))
                            }
                            .opacity(busy ? 0 : 1)
                            .overlay { if busy { ProgressView().controlSize(.small) } }
                        }
                        .modifier(ChatActivityButtonStyle(prominent: !active))
                        .disabled(resumeBusy)
                        .accessibilityLabel(active ? Text("Pause goal") : Text("Resume goal"))
                    }
                }
                .disabled(self.disabled || self.editing)
                .opacity(self.editing ? 0.5 : 1)
                .padding(.top, 20)
            }
            if self.editing || showsControls, let footer = self.footer(
                goal: goal,
                retry: retry,
                resumeBusy: resumeBusy)
            {
                Text(verbatim: footer)
                    .font(OpenClawChatTypography.settingsFootnote)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 18)
                    .padding(.top, 10)
            }
        }
    }

    private func footer(goal: OpenClawChatSessionGoal, retry: Bool, resumeBusy: Bool) -> String? {
        if let error { return error }
        if self.editing {
            if self.changed(goal) { return String(localized: "The goal changed. Cancel to review it.") }
            if !self.viewModel.canManageGoal { return String(localized: "Reconnect to save this goal.") }
            if self.objective.utf16
                .count > 16000 { return String(localized: "Shorten the goal to 16,000 characters or fewer.") }
        } else {
            if !self.viewModel.canManageGoal { return String(localized: "Reconnect to manage this goal.") }
            if retry { return String(localized: "Check whether your change went through.") }
            if resumeBusy { return String(localized: "Wait for this reply to finish before resuming the goal.") }
        }
        return nil
    }

    private static func statusName(_ status: OpenClawChatSessionGoal.Status?) -> String {
        switch status {
        case .active, nil: String(localized: "Active")
        case .paused: String(localized: "Paused")
        case .complete: String(localized: "Achieved")
        case .blocked: String(localized: "Blocked")
        case .usageLimited: String(localized: "Usage limit reached")
        case .budgetLimited: String(localized: "Budget reached")
        }
    }

    private func changed(_ goal: OpenClawChatSessionGoal) -> Bool {
        self.current?.id != goal.id || self.current?.objective != goal.objective || self.current?.status == .complete
    }

    private func endEdit() {
        self.editingGoal = nil
        self.error = nil
    }

    private func perform(_ action: OpenClawChatGoalMutation.Action, goal: OpenClawChatSessionGoal) {
        guard let id = goal.id else { return }
        self.error = nil
        Task {
            defer { self.retrying = false }
            do {
                try await self.viewModel.applyGoalAction(action, to: id)
                if action == .clear { self.dismiss() }
                if case .edit = action { self.endEdit() }
            } catch {
                let uncertain = self.viewModel.goalActivity.operation != nil
                if self.editing {
                    self
                        .error = uncertain ?
                        String(localized: "Couldn’t confirm the edit. Cancel and check its outcome.")
                        : String(localized: "Couldn’t save the goal. Try again.")
                } else {
                    self
                        .error = uncertain ?
                        String(localized: "Couldn’t confirm the change. Check whether it went through.")
                        : String(localized: "Couldn’t change the goal. Review its status and try again.")
                }
            }
        }
    }
}

/// The inline editor becomes first responder once it is attached to the presented sheet's window.
private struct ChatGoalDraftField: UIViewRepresentable {
    @Binding var draft: String
    let pending: Bool

    final class Field: UITextView {
        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard self.window != nil else { return }
            DispatchQueue.main.async { [weak self] in
                guard let self, self.window != nil, self.isEditable else { return }
                self.becomeFirstResponder()
            }
        }
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        let draft: Binding<String>
        init(draft: Binding<String>) {
            self.draft = draft
        }

        func textViewDidChange(_ textView: UITextView) {
            self.draft.wrappedValue = textView.text
            textView.invalidateIntrinsicContentSize()
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(draft: self.$draft)
    }

    func makeUIView(context: Context) -> Field {
        let field = Field()
        field.delegate = context.coordinator
        field.backgroundColor = .clear
        field.font = OpenClawChatTypography.bodyUIFont
        field.adjustsFontForContentSizeCategory = true
        field.textContainerInset = .zero
        field.textContainer.lineFragmentPadding = 0
        field.isScrollEnabled = false // The enclosing prompt viewport also owns scrolling while editing.
        field.text = self.draft
        field.selectedRange = NSRange(location: self.draft.utf16.count, length: 0)
        return field
    }

    func updateUIView(_ field: Field, context _: Context) {
        field.isEditable = !self.pending
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: Field, context _: Context) -> CGSize? {
        guard let width = proposal.width else { return nil }
        return uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
    }
}

/// Only goals with an actual budget show token progress. Unbudgeted usage is not a denominator.
struct ChatGoalBudget {
    let label: String
    let fraction: Double

    init?(_ goal: OpenClawChatSessionGoal) {
        guard let total = goal.tokenBudget, total.isFinite, total > 0 else { return nil }
        let used = goal.tokensUsed ?? 0
        self.fraction = min(max(used / total, 0), 1)
        self.label = String(
            format: String(localized: "%1$@ of %2$@ tokens"),
            ChatActivityFormat.tokens(used),
            ChatActivityFormat.tokens(total))
    }
}

/// Steps that scroll under the floating actions soften instead of running into them.
private struct ChatActivitySoftBottomEdge: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26, *) {
            content.scrollEdgeEffectStyle(.soft, for: .bottom)
        } else {
            content
        }
    }
}

/// The floating glass actions of the Goal and Task progress sheets.
private struct ChatActivityButtonStyle: ViewModifier {
    var circle = false
    var prominent = false

    func body(content: Content) -> some View {
        Group {
            if #available(iOS 26, *) {
                if self.prominent {
                    content.buttonStyle(.glassProminent)
                        .tint(OpenClawChatTheme.prominentFill)
                        .foregroundStyle(OpenClawChatTheme.prominentForeground)
                } else {
                    content.buttonStyle(.glass)
                }
            } else {
                if self.prominent {
                    content.buttonStyle(.borderedProminent)
                        .tint(OpenClawChatTheme.prominentFill)
                        .foregroundStyle(OpenClawChatTheme.prominentForeground)
                } else {
                    content.buttonStyle(.bordered)
                }
            }
        }
        .controlSize(.large)
        .buttonBorderShape(self.circle ? .circle : .capsule)
    }
}

/// Fit prose before capping its viewport; never clip its controls or fade an edge with no hidden text.
private struct ChatGoalScrollRegion<Content: View>: View {
    @Binding var height: CGFloat
    let limit: CGFloat
    @ViewBuilder let content: () -> Content
    @State private var edges: Edge.Set = []

    var body: some View {
        ScrollView {
            self.content()
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { self.height = ceil($0) }
        }
        .scrollIndicators(.hidden)
        .scrollBounceBehavior(.basedOnSize)
        .onScrollGeometryChange(for: Edge.Set.self) { geometry in
            var edges: Edge.Set = []
            if geometry.visibleRect.minY > 1 { edges.insert(.top) }
            if geometry.visibleRect.maxY < geometry.contentSize.height - 1 { edges.insert(.bottom) }
            return edges
        } action: { _, edges in self.edges = edges }
        .mask {
            VStack(spacing: 0) {
                if self.edges.contains(.top) { LinearGradient(
                    colors: [.clear, .black],
                    startPoint: .top,
                    endPoint: .bottom).frame(height: 22) }
                Color.black
                if self.edges.contains(.bottom) { LinearGradient(
                    colors: [.black, .clear],
                    startPoint: .top,
                    endPoint: .bottom).frame(height: 30) }
            }
        }
        .frame(maxHeight: min(self.height, self.limit))
        .layoutPriority(1)
    }
}

/// Elapsed labels show seconds for the first minute, then only whole minutes.
struct ChatGoalElapsedSchedule: TimelineSchedule {
    let start: Date

    func entries(from startDate: Date, mode _: Mode) -> some Sequence<Date> {
        sequence(first: startDate) { date in
            let elapsed = max(0, date.timeIntervalSince(self.start))
            let unit: TimeInterval = elapsed < 60 ? 1 : 60
            return self.start.addingTimeInterval((floor(elapsed / unit) + 1) * unit)
        }
    }
}

/// Stopped goals hold at the time of their last change.
private struct ChatActivityElapsed: View {
    let since: Double
    let until: Double?
    var prefix: String?

    var body: some View {
        if let until {
            self.label(at: until)
        } else {
            TimelineView(ChatGoalElapsedSchedule(start: Date(timeIntervalSince1970: self.since / 1000))) { context in
                self.label(at: context.date.timeIntervalSince1970 * 1000)
            }
        }
    }

    private func label(at time: Double) -> Text {
        let elapsed = ChatActivityFormat.duration(ms: time - self.since)
        return Text(verbatim: self.prefix.map { "\($0) · \(elapsed)" } ?? elapsed).monospacedDigit()
    }
}

// MARK: - Task progress

private struct ChatActivityProgressPage: View {
    let viewModel: OpenClawChatViewModel
    let onHide: () -> Void
    let onTurnOff: () -> Void
    @State private var confirmsClear = false
    @AppStorage(OpenClawChatTaskProgress.showKey) private var showsTaskProgress = true

    var body: some View {
        let card = self.viewModel.progressCard
        let plan = card.map {
            ChatActivityPlan(
                steps: $0.steps ?? [],
                note: $0.markdown,
                runActive: self.viewModel.hasBlockingRunActivity,
                sessionStatus: self.viewModel.currentSessionEntry()?.status,
                refreshPending: self.viewModel.progressCardRefreshPending)
        }
        List {
            if let plan {
                if !plan.steps.isEmpty {
                    Section {
                        self.summary(plan)
                    }
                    Section {
                        ForEach(Array(plan.steps.enumerated()), id: \.offset) { index, step in
                            ChatActivityStepRow(
                                step: step,
                                isCurrent: index == plan.currentIndex && !plan.isComplete,
                                isRunning: plan.runActive)
                        }
                    }
                }
                if let note = plan.note?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty {
                    let parsed = ChatProgressCardMarkdown(note)
                    Section {
                        ForEach(Array(parsed.bars.enumerated()), id: \.offset) { _, bar in
                            VStack(alignment: .leading, spacing: 6) {
                                if let label = bar.label {
                                    Text(verbatim: label)
                                        .font(OpenClawChatTypography.settingsFootnote)
                                        .foregroundStyle(.secondary)
                                }
                                ProgressView(value: bar.value, total: bar.total)
                                    .tint(OpenClawChatTheme.assistantText)
                            }
                            .accessibilityElement(children: .combine)
                        }
                        if !parsed.text.isEmpty {
                            ChatMarkdownRenderer(
                                text: parsed.text,
                                context: .assistant,
                                variant: .compact,
                                textColor: OpenClawChatTheme.assistantText)
                        }
                    }
                }
            } else {
                ChatActivityEmptyRow(text: String(localized: "No plan"))
            }
        }
        .navigationTitle(Text("Task progress"))
        // The Goal sheet's floating actions: the destructive one alone on the leading side, the rest trailing.
        .modifier(ChatSafeAreaBar(edge: .bottom) {
            if let plan { self.actions(plan) }
        })
        .modifier(ChatActivitySoftBottomEdge())
        .toolbar {
            // The web chat's task progress menu: turning it off is this device's choice, undone in Settings › Chat.
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button {
                        self.showsTaskProgress = false
                        self.onTurnOff()
                    } label: { Label("Don’t show task progress again", systemImage: "eye.slash") }
                } label: { Label("More actions", systemImage: "ellipsis").labelStyle(.iconOnly) }
                    .tint(.primary)
                    .accessibilityIdentifier("chat-activity-progress-menu")
            }
        }
    }

    private func actions(_ plan: ChatActivityPlan) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                if self.viewModel.progressCardStoreAvailable == true {
                    Button { self.confirmsClear = true } label: {
                        Image(systemName: "trash").foregroundStyle(Color(uiColor: .systemRed))
                    }
                    .modifier(ChatActivityButtonStyle(circle: true))
                    .accessibilityLabel(Text("Clear saved plan for everyone"))
                    .accessibilityIdentifier("chat-activity-progress-clear")
                    .confirmationDialog(
                        Text("Clear the saved plan for everyone in this chat?"),
                        isPresented: self.$confirmsClear,
                        titleVisibility: .visible)
                    {
                        Button(role: .destructive) {
                            self.viewModel.clearSavedProgressCard()
                        } label: {
                            Text("Clear saved plan")
                        }
                        Button(role: .cancel) {} label: { Text("Cancel") }
                    }
                }
                Spacer(minLength: 0)
                if self.viewModel.progressCardRefreshAvailable {
                    Button {
                        self.viewModel.requestProgressCardRefresh()
                    } label: {
                        // Busy keeps the button's size: a spinner takes the label's place.
                        self.actionLabel("Refresh", symbol: "arrow.clockwise")
                            .opacity(plan.refreshPending ? 0 : 1)
                            .overlay { if plan.refreshPending {
                                OpenClawRingSpinner(lineWidth: 1.75).frame(width: 16, height: 16)
                            } }
                    }
                    .modifier(ChatActivityButtonStyle())
                    .disabled(plan.refreshPending)
                    .accessibilityLabel(Text("Refresh plan"))
                    .accessibilityIdentifier("chat-activity-progress-refresh")
                }
                Button(action: self.onHide) {
                    self.actionLabel("Hide", symbol: "eye.slash")
                }
                .modifier(ChatActivityButtonStyle())
                .accessibilityLabel(Text("Hide plan"))
                .accessibilityIdentifier("chat-activity-progress-dismiss")
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 4)
        .padding(.bottom, 8)
    }

    private func actionLabel(_ title: LocalizedStringKey, symbol: String) -> some View {
        HStack(spacing: 7) {
            Image(systemName: symbol).font(.subheadline.weight(.semibold))
            Text(title).font(OpenClawChatTypography.body(size: 17, weight: .medium, relativeTo: .body))
        }
    }

    /// The checklist already counts the steps, so the bar carries no count. A spinner shows only while the agent
    /// works on the plan; an idle or finished plan shows no mark, and a reply that ended badly keeps its words.
    private func summary(_ plan: ChatActivityPlan) -> some View {
        let total = plan.steps.count
        let completed = plan.completed
        let outcome = ChatActivityRules.progress(plan).badge
        let working = plan.outcome == .running || plan.outcome == .updating
        let ended = [.timedOut, .failed, .stopped].contains(plan.outcome) ? outcome : nil
        var spoken = String(format: String(localized: "%lld of %lld completed"), completed, total)
        if let outcome, plan.outcome != .waiting { spoken += ", " + outcome.label }
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                ProgressView(value: Double(completed), total: Double(max(total, 1)))
                    .tint(OpenClawChatTheme.assistantText)
                if working, let outcome {
                    ChatActivityStatusMark(badge: outcome, size: 16)
                        .accessibilityIdentifier("chat-activity-progress-working")
                }
            }
            if let ended {
                HStack(spacing: 6) {
                    ChatActivityStatusMark(badge: ended, size: 14)
                    Text(verbatim: ended.label)
                }
                .font(OpenClawChatTypography.settingsFootnote)
                .foregroundStyle(ChatActivityStatusMark.ink(ended.tone))
            }
        }
        .padding(.vertical, 6)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: spoken))
        .accessibilityIdentifier("chat-activity-progress-summary")
    }
}

private struct ChatActivityStepRow: View {
    let step: ProgressCardStep
    let isCurrent: Bool
    let isRunning: Bool

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            self.mark
                .frame(width: 22)
            Text(verbatim: self.step.step)
                .font(OpenClawChatTypography.settingsBody)
                .fontWeight(self.isCurrent ? .semibold : .regular)
                .foregroundStyle(self.step.status == .completed ? .secondary : .primary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: "\(self.step.step), \(self.stateName)"))
    }

    @ViewBuilder
    private var mark: some View {
        switch self.step.status {
        case .completed:
            Image(systemName: "checkmark.circle.fill").foregroundStyle(.secondary)
        case .inProgress where self.isRunning:
            OpenClawRingSpinner(lineWidth: 1.75)
                .foregroundStyle(OpenClawChatTheme.assistantText)
                .frame(width: 16, height: 16)
                .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 2 }
        case .inProgress:
            Image(systemName: "circle.circle").foregroundStyle(.primary)
        default:
            Image(systemName: "circle").foregroundStyle(.tertiary)
        }
    }

    private var stateName: String {
        switch self.step.status {
        case .completed: String(localized: "Completed")
        case .inProgress where self.isCurrent: String(localized: "Current step")
        case .inProgress: String(localized: "In progress")
        default: String(localized: "Pending")
        }
    }
}

// MARK: - Subagents

private struct ChatActivitySubagentsPage: View {
    let onOpen: (String, String) -> Void
    private enum Tab { case running, finished }

    let viewModel: OpenClawChatViewModel
    @State private var tab: Tab?
    @State private var listWidth: CGFloat = 0

    var body: some View {
        let activity = self.viewModel.activityChildren
        let children = activity.roster
        let working = children.filter(\.isWorking)
        let finished = children.filter { !$0.isWorking }
        let defaultTab: Tab = working.isEmpty ? .finished : .running
        let selected = self.tab ?? defaultTab
        let rows = selected == .running ? working : finished
        List {
            if !rows.isEmpty {
                Section {
                    ForEach(rows) { child in
                        ChatActivityChildRow(
                            child: child,
                            modelChoice: self.viewModel.modelChoice(
                                modelID: child.model,
                                provider: child.modelProvider),
                            showsSeparator: child.id != rows.last?.id,
                            viewModel: self.viewModel,
                            row: activity.rows[child.key],
                            onOpen: self.onOpen)
                    }
                }
            } else if children.isEmpty, activity.load == .pending {
                ChatActivityLoadingRow().listRowBackground(Color.clear)
            } else if activity.load != .failed || !children.isEmpty {
                Text(selected == .running ? LocalizedStringKey("No subagents running") :
                    LocalizedStringKey("No finished subagents"))
                    .font(OpenClawChatTypography.settingsBody)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            }
            if activity.load == .failed {
                ChatActivityFailedRow(text: String(localized: "Couldn’t load every subagent.")) {
                    self.viewModel.activityChildren.load = .pending
                    self.viewModel.activityChildren.revision += 1
                }
            }
        }
        .contentMargins(.horizontal, 16, for: .scrollContent)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { self.listWidth = $0 }
        .modifier(ChatActivityTabsBar(listWidth: self.listWidth) {
            Picker(selection: Binding(get: { selected }, set: { self.tab = $0 })) {
                Text(verbatim: String(format: String(localized: "Running %lld"), working.count)).tag(Tab.running)
                Text(verbatim: String(format: String(localized: "Finished %lld"), finished.count)).tag(Tab.finished)
            } label: {
                Text("Subagents")
            }
            .pickerStyle(.segmented)
            .controlSize(.large)
        })
        // Pick once the full roster arrives. A child finishing must not switch tabs under the reader.
        .onChange(of: activity.load != .pending, initial: true) { _, settled in
            if settled, self.tab == nil { self.tab = defaultTab }
        }
        .navigationTitle(Text("Subagents"))
    }
}

/// iOS 26 draws a segmented control's glass only when it is a toolbar item, the way Photos shows Years, Months
/// and All. The bottom bar is the toolbar row where it can span the list; the top row shares Close and the title.
private struct ChatActivityTabsBar<Tabs: View>: ViewModifier {
    let listWidth: CGFloat
    @ViewBuilder let tabs: () -> Tabs

    func body(content: Content) -> some View {
        if #available(iOS 26, *) {
            content.toolbar {
                ToolbarItem(placement: .bottomBar) {
                    // A toolbar item hugs its content; the list's inset width gives two equal, full-width halves.
                    self.tabs().frame(width: self.listWidth > 32 ? self.listWidth - 32 : nil)
                }
                // The control is glass already; the bar's shared capsule would draw a second rim around it.
                .sharedBackgroundVisibility(.hidden)
            }
            // Rows fade under the control instead of stopping at a hard line, as in Photos.
            .scrollEdgeEffectStyle(.soft, for: .bottom)
        } else {
            content.safeAreaInset(edge: .top, spacing: 0) {
                self.tabs().padding(.horizontal, 16).padding(.vertical, 12)
            }
        }
    }
}

private struct ChatActivityChildRow: View {
    let child: ChatActivityChild
    let modelChoice: OpenClawChatModelChoice?
    let showsSeparator: Bool
    let viewModel: OpenClawChatViewModel
    let row: OpenClawChatSessionEntry?
    let onOpen: (String, String) -> Void
    @Environment(\.colorScheme) private var colorScheme
    /// One point under the line's text, like the composer's model control beside its name.
    @ScaledMetric(relativeTo: .footnote) private var markSize: CGFloat = 12
    @ScaledMetric(relativeTo: .footnote) private var markGap: CGFloat = 4
    @State private var action: OpenClawChildStopAction?
    @State private var pending = false
    @State private var stopError: String?

    var body: some View {
        let target = self.viewModel.healthOK ? self.row.flatMap(OpenClawChildStopTarget.init) : nil
        let stop = self.action?.target == target ? self.action : nil
        Button { self.onOpen(self.child.key, self.child.name) } label: {
            HStack(spacing: 12) {
                OpenClawSubagentAvatar(key: self.child.key)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: self.child.name).font(OpenClawChatTypography.settingsBody)
                        .foregroundStyle(.primary).lineLimit(2)
                    self.rowMetadata
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.forward").font(.footnote.weight(.semibold))
                    .foregroundStyle(.tertiary).accessibilityHidden(true)
            }
            .padding(.vertical, 12)
            .padding(.horizontal, 16)
            .overlay(alignment: .bottom) {
                if self.showsSeparator { Divider().padding(.leading, 16 + 32 + 12) }
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityValue(Text(verbatim: (self.child.model == nil ? nil : self.child.modelProvider).map {
            ChatPayloadDecoding.trimmedNonEmptyString(self.modelChoice?.providerName) ?? ChatModelPickerStore
                .providerDisplayName($0)
        } ?? ""))
        .accessibilityIdentifier("chat-activity-child-\(self.child.key)")
        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
            if let stop {
                let red = Color(uiColor: .systemRed)
                Button(role: .destructive) { self.stop(stop) } label: {
                    if let symbol = UIImage(systemName: "stop.fill") {
                        let ink = red.mix(with: self.colorScheme == .dark ? .white : .black, by: 0.2, in: .device)
                        Image(uiImage: symbol.withTintColor(UIColor(ink), renderingMode: .alwaysOriginal))
                    }
                }
                .accessibilityLabel(Text("Stop"))
                .disabled(self.pending).tint(red.opacity(0.23))
            }
        }
        .contextMenu {
            if let stop {
                Button(role: .destructive) { self.stop(stop) } label: { Label("Stop", systemImage: "stop.fill") }
                    .disabled(self.pending)
            }
        }
        .task(id: target) {
            self.action = nil
            self.pending = false
            guard let target,
                  let transport = self.viewModel.transport as? any OpenClawChildStopTransport else { return }
            let action = await transport.prepareChildStop(target)
            if !Task.isCancelled { self.action = action }
        }
        .alert(Text("Couldn’t confirm the stop"), isPresented: Binding(
            get: { self.stopError != nil }, set: { if !$0 { self.stopError = nil } }))
        { Button(role: .cancel) {} label: { Text("Close") } } message: { Text(verbatim: self.stopError ?? "") }
            .listRowInsets(EdgeInsets())
            .listRowSeparator(.hidden)
    }

    private func stop(_ stop: OpenClawChildStopAction) {
        guard !self.pending, let row, OpenClawChildStopTarget(row) == stop.target else { return }
        self.pending = true
        Task {
            do {
                self.stopError = try await self.viewModel.stopActivityChild(stop, current: row).warning
            } catch {
                self.stopError = String(localized: "Check the chat before trying again.")
            }
            self.pending = false
        }
    }

    /// The model's provider mark, as the composer's model control shows it. Nil without a shipped mark.
    private var markAsset: String? {
        guard let provider = self.child.modelProvider,
              let mark = ChatProviderMarks.markProviderID(provider: provider, modelID: self.child.model ?? "")
        else { return nil }
        return ChatProviderMarks.assetName(for: mark)
    }

    @ViewBuilder
    private var rowMetadata: some View {
        let isFinished = self.child.state.isFinished
        if let timestamp = isFinished ? self.child.endedAt : self.child.startedAt {
            TimelineView(.periodic(from: .now, by: isFinished ? 60 : 1)) { context in
                self.metadata(time: self.timeLabel(since: timestamp, at: context.date))
            }
        } else {
            self.metadata(time: nil)
        }
    }

    private func timeLabel(since timestamp: Double, at date: Date) -> String {
        let elapsed = date.timeIntervalSince1970 * 1000 - timestamp
        if !self.child.state.isFinished {
            return ChatWorkingDurationFormatter.compact(milliseconds: elapsed)
        }
        let age = Duration.seconds(max(0, elapsed / 1000)).formatted(.units(
            allowed: [.days, .hours, .minutes, .seconds], width: .narrow, maximumUnitCount: 1))
        return String(format: String(localized: "%@ ago"), age)
    }

    private func metadata(time: String?) -> some View {
        let model = self.modelChoice?.name ?? self.child.model
        let facts = [model, time].compactMap(\.self).joined(separator: " · ")
        let showsStatus = self.child.state != .done && self.child.state != .working
        let mark = model == nil ? nil : self.markAsset
        return HStack(spacing: 0) {
            if showsStatus {
                let status = Text(verbatim: ChatActivityChildFacts.stateName(self.child.state))
                (self.child.state == .failed ? status.foregroundStyle(Color(uiColor: .systemRed)) : status)
                    + Text(verbatim: facts.isEmpty ? "" : " · ")
            }
            if let mark {
                Image(mark)
                    .renderingMode(.template)
                    .resizable()
                    .scaledToFit()
                    .frame(width: self.markSize, height: self.markSize)
                    .padding(.trailing, self.markGap)
                    .accessibilityHidden(true)
            }
            Text(verbatim: facts).lineLimit(1).truncationMode(.tail).layoutPriority(-1)
        }
        .lineLimit(1)
        .font(OpenClawChatTypography.settingsFootnote)
        .foregroundStyle(.secondary)
        .monospacedDigit()
    }
}

extension OpenClawChatViewModel {
    /// Only exceptions get a secondary line in the child chat's header.
    public func subagentChatStatus(for key: String) -> String? {
        guard let row = self.sessions.first(where: { $0.key == key }),
              let child = ChatActivityChild.roster([row]).first,
              child.state != .working, child.state != .waiting, child.state != .done else { return nil }
        return [ChatActivityChildFacts.stateName(child.state), ChatActivityChildFacts.duration(child)]
            .compactMap(\.self).joined(separator: " · ")
    }
}

enum ChatActivityChildFacts {
    static func stateName(_ state: ChatActivityChild.State) -> String {
        switch state {
        case .working: String(localized: "Working")
        case .queued: String(localized: "Queued")
        case .waiting: String(localized: "Waiting")
        case .done: String(localized: "Done")
        case .failed: String(localized: "Failed")
        case .stopped: String(localized: "Stopped")
        case .timedOut: String(localized: "Timed out")
        }
    }

    static func duration(_ child: ChatActivityChild, now: Date = Date()) -> String? {
        if let runtime = child.runtimeMs, child.state != .working { return ChatActivityFormat.duration(ms: runtime) }
        guard let started = child.startedAt else { return nil }
        let end = child.endedAt ?? (child.state == .working ? now.timeIntervalSince1970 * 1000 : nil)
        return end.map { ChatActivityFormat.duration(ms: $0 - started) }
    }
}

// MARK: - States

private struct ChatActivityLoadingRow: View {
    var body: some View {
        ProgressView()
            .frame(maxWidth: .infinity, minHeight: 44)
            .accessibilityIdentifier("chat-activity-loading")
    }
}

private struct ChatActivityEmptyRow: View {
    let text: String

    var body: some View {
        Text(verbatim: self.text)
            .font(OpenClawChatTypography.settingsBody)
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
    }
}

/// A failure keeps its place in the list and offers the retry right there.
private struct ChatActivityFailedRow: View {
    let text: String
    let retry: () -> Void

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(verbatim: self.text)
                .font(OpenClawChatTypography.settingsBody)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            Button(action: self.retry) {
                Text("Try again").fontWeight(.semibold)
            }
            .buttonStyle(.borderless)
            .font(OpenClawChatTypography.settingsBody)
            .accessibilityIdentifier("chat-activity-try-again")
        }
        .frame(minHeight: 44)
    }
}
#endif
