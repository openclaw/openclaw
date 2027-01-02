import SwiftUI

/// The phone's task progress switch, like the web chat's `chatShowTaskProgress`: kept on this device only. Off hides
/// the task progress pill; the saved plan and other clients are unchanged.
public enum OpenClawChatTaskProgress {
    public static let showKey = "openclaw.chat.showTaskProgress"
}

/// From the transcript down: status, approval, queued sends, typing, mentions, call and draft notices,
/// then the activity pills immediately above the composer.
struct ChatActivityDock: View {
    let viewModel: OpenClawChatViewModel
    let accessory: AnyView?
    let column: ChatColumnLayout
    /// The chat view's local "Dismiss plan" record, shared with the old card where it still shows.
    @Binding var dismissedProgressCards: Set<String>
    @Binding var sheet: ChatActivitySheet?
    @Binding var projectSheet: ChatProjectSheet?
    let composerIsReplaced: Bool
    let talkControl: OpenClawChatTalkControl?
    let onEdit: () -> Void
    #if os(iOS)
    @Environment(\.openClawChatComposerPanels) private var panels
    @Environment(\.openClawOpenChildChat) private var openChildChat
    @State private var pendingChild: (key: String, name: String)?
    @State private var failedGoal: ChatGoalPillTarget?
    @AppStorage(OpenClawChatTaskProgress.showKey) private var showsTaskProgress = true
    @AppStorage(OpenClawPullRequestPillFilter.defaultsKey)
    private var pullRequestPills = OpenClawPullRequestPillFilter.all
    /// The last state each PR pill showed, so a pill stays shown or hidden while its details reload.
    @State private var knownPullRequestStates: [String: ChatPullRequestState] = [:]
    #endif
    /// The approval card draws nothing without an approval, so its height says whether one waits.
    @State private var approvalShown = false

    /// Drops the PRs hidden in this chat and the ones Settings › Coding filters out. A pill without a state uses
    /// the last state it showed, so it doesn't flicker while its details reload.
    nonisolated static func visiblePills(
        _ pills: [ChatActivityPill],
        hidden: Set<String>,
        filter: OpenClawPullRequestPillFilter,
        knownStates: [String: ChatPullRequestState] = [:]) -> [ChatActivityPill]
    {
        pills.filter { pill in
            guard case let .pullRequest(id) = pill.kind else { return true }
            return filter.shows(pill.pullRequestState ?? knownStates[id]) && !hidden.contains(id.lowercased())
        }
    }

    /// The states the PR pills carry right now, by pill ID.
    nonisolated static func pullRequestStates(_ pills: [ChatActivityPill]) -> [String: ChatPullRequestState] {
        var states: [String: ChatPullRequestState] = [:]
        for pill in pills {
            if case let .pullRequest(id) = pill.kind, let state = pill.pullRequestState { states[id] = state }
        }
        return states
    }

    static var usesSwarmPills: Bool {
        #if os(iOS)
        UIDevice.current.userInterfaceIdiom == .phone
        #else
        false
        #endif
    }

    /// The Mac keeps its progress card; the phone shows the pills instead.
    static func replacesProgressCard(showsComposer: Bool) -> Bool {
        #if os(iOS)
        showsComposer
        #else
        false
        #endif
    }

    var body: some View {
        #if os(iOS)
        let signature = self.viewModel.progressCard.map { String(describing: $0) }
        let hideProgress: () -> Void = { if let signature { self.dismissedProgressCards.insert(signature) } }
        let notDismissed = signature.map { !self.dismissedProgressCards.contains($0) } ?? false
        let showsProgress = self.showsTaskProgress && notDismissed
        let childRequest = self.viewModel.healthOK ? self.viewModel.activityChildrenRequest : nil
        let input = self.viewModel.activityInput(approvalPending: self.approvalShown, showsProgress: showsProgress)
        let scope = self.viewModel.prVisibilityScope
        let hidden = ChatPRVisibility.shared.hidden(in: scope)
        let swarms = Self.usesSwarmPills ? self.viewModel.activeSwarmGroups : []
        let allPills = swarms.map(\.pill) + ChatActivityRules.pills(input)
        let pills = Self.visiblePills(
            allPills,
            hidden: hidden,
            filter: self.pullRequestPills,
            knownStates: self.knownPullRequestStates)
        let (status, draftPill) = self.viewModel.composerStatuses
        let hasPills = draftPill != nil || !pills.isEmpty || self.viewModel.replyTarget != nil
        let sharesRow = hasPills && draftPill == nil && self.panels?.panel != .effort
        let queueBelow = !self.viewModel.messageQueue.held.isEmpty
        let beforePills = ChatStatusStripMetrics.cardGap - ChatActivityPillMetrics.dockTop - ChatActivityPillMetrics
            .hitOutset
        let lastGap = hasPills ? beforePills : ChatStatusStripMetrics.composerGap
        let approvalGap = queueBelow ? ChatStatusStripMetrics.cardGap : lastGap
        ChatStatusStripView(
            viewModel: self.viewModel,
            spaceBelow: self.approvalShown ? ChatStatusStripMetrics.cardGap : approvalGap,
            showsCompactStatus: !sharesRow)
            .chatColumn(margin: self.column.composerMargin)
            .modifier(ChatComposerReplacementStrip(viewModel: self.viewModel))
            .modifier(ChatModelSignInStrip(viewModel: self.viewModel))
            .modifier(ChatPlacementStrip(viewModel: self.viewModel))
            .onChange(of: self.viewModel.sessionKey) { _, _ in
                self.viewModel.statusStrip.chatDidChange()
                self.knownPullRequestStates = [:]
            }
            // Your turn waiting for the session creator is the chat's state, so it shows in the strip.
            .onChange(of: self.viewModel.currentParticipantApproval?.approvalId, initial: true) { _, approval in
                if approval != nil {
                    self.viewModel.statusStrip.post(OpenClawChatViewModel.participantApprovalStatus())
                } else {
                    self.viewModel.statusStrip.clear(OpenClawChatViewModel.participantApprovalStripID)
                }
            }
            .onChange(of: Self.pullRequestStates(allPills), initial: true) { _, states in
                self.knownPullRequestStates.merge(states) { _, new in new }
            }
            .alert(Text(verbatim: self.viewModel.goalChangeFailure), isPresented: Binding(
                get: { self.failedGoal?.matchesGoal(in: self.viewModel) == true },
                set: { if !$0 { self.failedGoal = nil } })) {}
            .task(id: self.viewModel.messages.count) { self.openScreenshotReply() }
            .task(id: childRequest) {
                if let childRequest { await self.viewModel.loadActivityChildren(childRequest) }
            }
        self.accessory?
            .chatColumn(margin: self.column.composerMargin)
            .modifier(ChatComposerPanelsYield())
            .onGeometryChange(for: Bool.self) { $0.size.height > 0 } action: { self.approvalShown = $0 }
            .padding(.bottom, self.approvalShown ? approvalGap : 0)
            .sheet(item: self.$sheet, onDismiss: self.openSelectedChild) { sheet in
                ChatActivitySheetView(
                    viewModel: self.viewModel,
                    sheet: sheet,
                    onOpenChild: { key, name in
                        self.pendingChild = (key, name)
                        self.sheet = nil
                    },
                    onHideProgress: hideProgress)
                    .openClawSheetHeaderEdge()
                    // The chat can't present a PR sheet over this one, so links in it open outside the app.
                    .environment(\.openClawChatPullRequestLink, nil)
            }
            .onChange(of: self.viewModel.sessionKey) { _, _ in self.sheet = nil }
            .task(id: pills.first { !$0.isPassive && $0.kind.isSuggestion }?.kind) {
                // Screenshots open the owner's first suggestion without a tap.
                guard ProcessInfo.processInfo.arguments.contains("--openclaw-open-suggestion-sheet"),
                      self.sheet == nil,
                      case let .suggestion(id)? = pills.first(where: { !$0.isPassive && $0.kind.isSuggestion })?.kind
                else { return }
                self.sheet = .suggestion(id)
            }
        ChatQueuedMessagesStrip(
            viewModel: self.viewModel,
            bottomGap: hasPills ? beforePills : ChatQueuedMessagesMetrics.bottomGap,
            onEdit: self.onEdit)
            .chatColumn(self.column)
        ChatTypingRow(viewModel: self.viewModel).chatColumn(self.column)
        ChatMentionPickerList(viewModel: self.viewModel).chatColumn(self.column)
        if self.composerIsReplaced || self.viewModel.usesSuggestionComposer,
           self.talkControl?.isEnabled == true, let showCall = self.talkControl?.showCall
        {
            Button(action: showCall) {
                Label("Return to call", systemImage: "phone.fill")
                    .font(OpenClawChatTypography.body)
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("chat-show-talk")
            .chatColumn(self.column)
        }
        if !self.composerIsReplaced, let notice = self.viewModel.inlineComposerNotice {
            ChatComposerRestoredNotice(text: notice)
                .chatColumn(margin: self.column.composerMargin)
                .padding(.top, OpenClawChatView.Layout.stackSpacing)
                .padding(.bottom, lastGap)
        }
        if hasPills {
            ChatActivityPillRow(
                viewModel: self.viewModel,
                failedGoal: self.$failedGoal,
                pills: pills,
                status: draftPill ?? (sharesRow && status?.isWide == false ? status : nil),
                sheetIsOpen: self.sheet != nil,
                pullRequests: self.viewModel.linkedPullRequests,
                visibilityScope: scope,
                progressMenu: { self.progressMenu(hide: hideProgress) },
                onOpen: { kind in
                    switch kind {
                    case .subagents, .swarm:
                        Self.dismissKeyboardForSubagents()
                        if case let .swarm(id) = kind { self.sheet = .swarm(id) } else { self.sheet = .subagents }
                    case .goal: self.sheet = .goal
                    case .progress: self.sheet = .progress
                    case let .pullRequest(id):
                        // Settings › Coding can send pull requests to the GitHub app or the browser instead.
                        let url = self.viewModel.linkedPullRequests.first { $0.id == id }
                            .flatMap { URL(string: $0.url) }
                        if let url, ChatPullRequestOpener.openOutside(url) { break }
                        self.sheet = .pullRequest(id, showsList: self.viewModel.linkedPullRequests.count > 1)
                    case let .suggestion(id): self.sheet = .suggestion(id)
                    }
                })
                .chatColumn(margin: self.column.composerMargin)
                .padding(.top, ChatActivityPillMetrics.dockTop)
                .padding(.bottom, ChatActivityPillMetrics.dockBottom)
                .anchorPreference(key: ChatSlashPanelAnchor.self, value: .bounds) { .init(pills: $0) }
        }
        if self.viewModel.isNewChatDraft {
            ChatProjectPicker(viewModel: self.viewModel, sheet: self.$projectSheet)
                .id(self.viewModel.sessionKey)
                .chatColumn(self.column)
                .padding(.top, ChatActivityPillMetrics.dockTop)
                .padding(.bottom, ChatActivityPillMetrics.dockBottom)
                .opacity(self.panels?.panel == .effort ? 0 : 1)
                .allowsHitTesting(self.panels?.panel != .effort)
                .anchorPreference(key: ChatSlashPanelAnchor.self, value: .bounds) { .init(pills: hasPills ? nil : $0) }
        }
        #else
        self.accessory?.chatColumn(self.column).modifier(ChatComposerPanelsYield())
        #endif
    }

    #if os(iOS)
    /// Screenshots start replying to a loaded message: `--openclaw-reply-to <transcript message ID>`.
    private func openScreenshotReply() {
        let arguments = ProcessInfo.processInfo.arguments
        guard self.viewModel.replyTarget == nil, let flag = arguments.firstIndex(of: "--openclaw-reply-to"),
              flag + 1 < arguments.count,
              let message = self.viewModel.messages.first(where: { $0.transcriptMessageID == arguments[flag + 1] })
        else { return }
        self.viewModel.setReplyTarget(message, assistantName: nil)
    }

    @ViewBuilder
    private func progressMenu(hide: @escaping () -> Void) -> some View {
        Button(action: hide) { Label("Hide", systemImage: "eye.slash") }
        if self.viewModel.progressCardRefreshAvailable {
            let session = self.viewModel.currentSessionSnapshot()
            Button {
                guard self.viewModel.isCurrentSession(session),
                      self.viewModel.progressCardRefreshAvailable else { return }
                self.viewModel.requestProgressCardRefresh()
            } label: { Label("Refresh", systemImage: "arrow.clockwise") }
                .disabled(self.viewModel.progressCardRefreshPending)
        }
        Button { self.showsTaskProgress = false } label: {
            Label("Don’t Show Again", systemImage: "nosign")
        }
    }

    static func dismissKeyboardForSubagents() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }

    private func openSelectedChild() {
        guard let child = self.pendingChild else { return }
        self.pendingChild = nil
        if let openChildChat {
            openChildChat(child.key, child.name)
        } else {
            self.viewModel.switchSession(to: child.key)
        }
    }
    #endif
}
