import SwiftUI
#if os(macOS)
import AppKit
#endif
#if canImport(UIKit)
import UIKit
#endif

private struct ChatMessageActionText: Identifiable {
    let message: OpenClawChatMessage
    var id: UUID {
        self.message.id
    }

    let text: String
    let canReply: Bool
    let canListen: Bool

    init(_ message: OpenClawChatMessage) {
        let role = message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let text = ChatMessageVisibleText.copyText(in: message)
        let hasText = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        self.message = message
        self.text = text
        self.canListen = role == "assistant" && hasText
        self.canReply = (role == "user" || role == "assistant") && hasText
    }
}

@MainActor
public struct OpenClawChatView: View {
    // The caller owns model lifetime; transport replacement can preserve presentation identity.
    private let viewModel: OpenClawChatViewModel
    private let resolveComposerModel: (@MainActor () -> OpenClawChatViewModel?)?
    @Environment(\.openClawChatDesktopLayout) private var isDesktopLayout
    @State private var contentWidth: CGFloat = 0
    @State private var projectSheet: ChatProjectSheet?
    @State private var draftHeightBeforeSheet: CGFloat?
    @Environment(\.openClawChatUsesFloatingComposer) private var usesFloatingComposer
    @Environment(\.openClawChatFloatingHeader) private var floatingHeader
    @Environment(\.openClawChatComposerAccessory) private var composerAccessory
    @Environment(\.openClawChatDraftIdentity) private var draftIdentity
    @Environment(\.openClawChatShowsDisconnectNotice) private var showsDisconnectNotice
    @Environment(\.openClawToastPresenter) private var toastPresenter
    @Environment(\.openClawChatStatusBarInset) private var statusBarInset
    @Environment(\.openClawChatInteractionsDisabled) private var interactionsDisabled
    @State private var scrollerBottomID = UUID()
    @State private var scrollCommand = ChatScrollCommand()
    @State private var activitySheet: ChatActivitySheet?
    @State private var dismissedProgressCards: Set<String> = []
    @State var scroll = ChatScrollFollowState()
    #if os(iOS)
    @State private var youTubePlayback = ChatYouTubePlayback()
    #endif
    @State private var hasPerformedInitialScroll = false
    @State private var lastTurnStartID: UUID?
    #if os(iOS)
    @Environment(\.openClawEmbeddedBrowserUnavailableReason) private var browserUnavailableReason
    @State private var widgetPages = ChatInlineWidgetPageRegistry()
    @State private var projectedHistory = ChatTranscriptPresentation.History()
    @State private var listHistory = ChatAssistantListCell.History()
    @State private var workingLabelLine = ChatWorkingLabelLine()
    @State private var olderHistory = ChatOlderHistoryReader()
    @State private var expandedContextKey: String?
    #endif
    @State private var isKeyboardVisible = false
    @State private var hoveredMessageID: UUID?
    @State private var expandedUserMessageIDs: Set<UUID> = []
    @State private var searchMessageID: UUID?
    @State private var isSearchPresented = false
    @State private var composerFocusRequest = 0
    @State private var isOnScreen = false
    #if os(macOS)
    @Environment(\.openClawChatWindowCommands) private var windowCommands
    #endif
    @State private var fullMessageRequest: ChatFullMessageReaderRequest?
    @State private var reactionPicker: ChatReactionPickerRequest?
    #if os(iOS)
    @Environment(\.openClawChatArtifactStage) private var artifactStage
    @Environment(\.openClawChatPane) private var chatPane
    @State private var completedMarkdown = ChatCompletedMarkdownCache()
    @State private var selectedText: ChatMessageActionText?
    @State private var focusAfterTextSelection = false
    @State private var selectedWork: ChatToolSheetSelection?
    #else
    @State private var turnRecapResolver = ChatTurnRecapResolver()
    @State private var turnRecap: ChatTurnRecap?
    @State private var turnRecapSessionKey: String?
    #endif
    private let showsSessionSwitcher: Bool
    private let loadsOnAppear: Bool
    private let drawsBackground: Bool
    private let style: Style
    private let markdownVariant: ChatMarkdownVariant
    private let userAccent: Color?
    private let displayOptions: OpenClawChatDisplayOptions
    private let assistantName: String?
    private let assistantRecoveryName: String?
    private let assistantAvatarText: String?
    private let assistantAvatarTint: Color?
    private let assistantAvatarImage: OpenClawPlatformImage?
    private let composerChrome: ComposerChrome
    private let showsComposer: Bool
    private let isComposerEnabled: Bool
    private let allowsOfflineDraft: Bool
    private let isAttachmentInputEnabled: Bool
    private let messagePlaceholder: String?
    private let compactMessagePlaceholder: String?
    private let showsEmptyStateNotice: Bool
    private let showsTurnRecap: Bool
    private let emptyAssistantIntro: String?
    private let emptyAssistantPrompts: [StarterPrompt]
    private let talkControl: OpenClawChatTalkControl?
    private let dictationControl: OpenClawChatDictationControl?
    private let voiceNoteControl: OpenClawChatVoiceNoteControl?
    private let speech: OpenClawChatSpeechController?
    private let mediaPlaybackAllowed: @MainActor @Sendable () -> Bool
    private let firstConnectionNotice: OpenClawChatFirstConnectionNotice?

    private var collapsesCompletedWork: Bool {
        #if os(iOS)
        true
        #else
        self.isDesktopLayout
        #endif
    }

    /// `showsAssistantTrace` remains as a source-compatible convenience that sets both display options.
    public init(
        viewModel: OpenClawChatViewModel,
        resolveComposerModel: (@MainActor () -> OpenClawChatViewModel?)? = nil,
        loadsOnAppear: Bool = true,
        drawsBackground: Bool = true,
        showsSessionSwitcher: Bool = false,
        style: Style = .standard,
        markdownVariant: ChatMarkdownVariant = .standard,
        userAccent: Color? = nil,
        displayOptions: OpenClawChatDisplayOptions? = nil,
        showsAssistantTrace: Bool = false,
        assistantName: String? = nil,
        assistantRecoveryName: String? = nil,
        assistantAvatarText: String? = nil,
        assistantAvatarTint: Color? = nil,
        assistantAvatarImage: OpenClawPlatformImage? = nil,
        composerChrome: ComposerChrome = .full,
        showsComposer: Bool = true,
        isComposerEnabled: Bool = true,
        allowsOfflineDraft: Bool = false,
        isAttachmentInputEnabled: Bool? = nil,
        messagePlaceholder: String? = nil,
        compactMessagePlaceholder: String? = nil,
        showsEmptyStateNotice: Bool = true,
        showsTurnRecap: Bool = true,
        emptyAssistantIntro: String? = nil,
        emptyAssistantPrompts: [StarterPrompt] = [],
        talkControl: OpenClawChatTalkControl? = nil,
        dictationControl: OpenClawChatDictationControl? = nil,
        voiceNoteControl: OpenClawChatVoiceNoteControl? = nil,
        speech: OpenClawChatSpeechController? = nil,
        mediaPlaybackAllowed: @escaping @MainActor @Sendable () -> Bool = { true },
        firstConnectionNotice: OpenClawChatFirstConnectionNotice? = nil)
    {
        self.viewModel = viewModel
        self.resolveComposerModel = resolveComposerModel
        self.loadsOnAppear = loadsOnAppear
        self.drawsBackground = drawsBackground
        self.showsSessionSwitcher = showsSessionSwitcher
        self.style = style
        self.markdownVariant = markdownVariant
        self.userAccent = userAccent
        self.displayOptions = displayOptions ?? .assistantTrace(showsAssistantTrace)
        self.assistantName = assistantName
        self.assistantRecoveryName = assistantRecoveryName
        self.assistantAvatarText = assistantAvatarText
        self.assistantAvatarTint = assistantAvatarTint
        self.assistantAvatarImage = assistantAvatarImage
        self.composerChrome = composerChrome
        self.showsComposer = showsComposer
        self.isComposerEnabled = isComposerEnabled
        self.allowsOfflineDraft = allowsOfflineDraft
        self.isAttachmentInputEnabled = isAttachmentInputEnabled ?? isComposerEnabled
        self.messagePlaceholder = messagePlaceholder
        self.compactMessagePlaceholder = compactMessagePlaceholder
        self.showsEmptyStateNotice = showsEmptyStateNotice
        self.showsTurnRecap = showsTurnRecap
        self.emptyAssistantIntro = emptyAssistantIntro
        self.emptyAssistantPrompts = emptyAssistantPrompts
        self.talkControl = talkControl
        self.dictationControl = dictationControl
        self.voiceNoteControl = voiceNoteControl
        self.speech = speech
        self.mediaPlaybackAllowed = mediaPlaybackAllowed
        self.firstConnectionNotice = firstConnectionNotice
    }

    public var body: some View {
        ZStack {
            if self.drawsBackground, self.style == .standard {
                OpenClawChatTheme.background
                    .ignoresSafeArea()
            }

            // PR links in the transcript and composer follow Settings › Coding; the chat's other sheets don't.
            self.content.chatPullRequestLinks(self.viewModel)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .onAppear {
            self.isOnScreen = true
            self.viewModel.refreshSourceContext()
            // A persistent chat owner loads at creation and reconnect, not on each return from a detail.
            if self.loadsOnAppear { self.viewModel.load() }
        }
        .onChange(of: ObjectIdentifier(self.viewModel)) { _, _ in
            self.viewModel.refreshSourceContext()
        }
        .modifier(ChatPresentationActivity(
            viewModel: self.viewModel,
            isOnScreen: self.isOnScreen,
            speech: self.speech))
        .modifier(ChatTranscriptRoom.Provider())
        #if os(iOS)
        .modifier(ChatMessageMenuPresenter(viewModel: self.viewModel) { message in
            self.reactionPicker = ChatReactionPickerRequest(message: message)
        })
        .modifier(ChatBlockReaderPresenter(
            stage: self.artifactStage,
            viewModel: self.viewModel,
            includesThinking: self.displayOptions.contains(.reasoning)))
        #endif
        #if !os(iOS)
        .onChange(of: self.showsTurnRecap ? self.turnRecapObservation : nil, initial: true) { _, observation in
            if let observation { self.updateTurnRecap(observation) }
        }
        #endif
        .sheet(item: self.$reactionPicker) {
            ChatMessageReactionPicker(viewModel: self.viewModel, message: $0.message)
        }
        .sheet(item: self.$fullMessageRequest) { request in
            ChatFullMessageReader(
                request: request,
                viewModel: self.viewModel,
                markdownVariant: self.markdownVariant)
                .environment(\.openClawChatUserAccent, self.userAccent)
        }
        #if os(iOS)
        .sheet(item: self.$selectedWork) { selection in
            ChatToolGroupPresentation(
                selection: selection,
                transcript: self.transcriptPresentation,
                viewModel: self.viewModel,
                displayOptions: self.displayOptions)
            { key in
                self.selectedWork = nil
                self.viewModel.switchSession(to: key)
            }
        }
        .sheet(item: self.$selectedText, onDismiss: self.focusSelectedExcerpt) { content in
            ChatSelectableTextSheet(text: content.text, onSelect: self.excerptAction(for: content.message))
        }
        #endif
        .environment(self.viewModel)
    }
}

#if os(iOS)
struct ChatTranscriptCell: View {
    let chat: OpenClawChatView
    let cell: ChatAssistantListCell
    let spacing: ChatRowSpacing
    let transcript: ChatTranscriptPresentation
    let inputs: ChatRowPassInputs

    var body: some View {
        self.chat.transcriptListCell(
            self.cell, spacing: self.spacing, transcript: self.transcript, inputs: self.inputs)
    }
}

struct ChatTranscriptCellContent: View {
    let chat: OpenClawChatView
    let cell: ChatAssistantListCell
    let transcript: ChatTranscriptPresentation
    let inputs: ChatRowPassInputs

    var body: some View {
        self.chat.listCellContent(self.cell, transcript: self.transcript, inputs: self.inputs)
    }
}

struct ChatTranscriptMessageRow: View {
    let chat: OpenClawChatView
    let message: OpenClawChatMessage
    let metadata: ChatMessageMetadata?
    let inputs: ChatRowPassInputs
    let showsActions: Bool

    var body: some View {
        self.chat.renderedMessageRow(
            for: self.message, metadata: self.metadata, inputs: self.inputs, showsActions: self.showsActions)
    }
}

struct ChatTranscriptMessageContent: View {
    let chat: OpenClawChatView
    let message: OpenClawChatMessage
    let shown: OpenClawChatMessage
    let metadata: ChatMessageMetadata?
    let inputs: ChatRowPassInputs
    let sourcePreviews: [ChatSourcePreview]
    let showsActions: Bool

    var body: some View {
        self.chat.messageRowContent(
            for: self.message,
            shown: self.shown,
            metadata: self.metadata,
            inputs: self.inputs,
            sourcePreviews: self.sourcePreviews,
            showsActions: self.showsActions)
    }
}
#endif

extension OpenClawChatView {
    public static let headerTopPadding = Layout.outerPaddingVertical

    private var inlineWidgetScope: ChatInlineWidgetScope {
        ChatInlineWidgetScope(
            modelID: ObjectIdentifier(self.viewModel),
            sessionTarget: self.viewModel.currentSessionTarget,
            sessionGeneration: self.viewModel.sessionGeneration)
    }

    private var content: some View {
        let transcript = self.transcriptPresentation
        let column = self.columnLayout
        #if os(macOS)
        let composerBottom: CGFloat = self.isDesktopLayout ? 12 : Layout.outerPaddingVertical
        #else
        let composerBottom = column.margin / 2
        #endif
        return VStack(spacing: 0) {
            self.messageList(transcript: transcript)
                #if os(macOS)
                    .modifier(ChatTranscriptSearch(
                        rows: transcript.rows,
                        sessionKey: self.viewModel.sessionKey,
                        isEnabled: self.isDesktopLayout && self.showsComposer,
                        focusRequest: self.windowCommands?.findRequest ?? 0,
                        selectedMessageID: self.$searchMessageID,
                        isPresented: self.$isSearchPresented,
                        onSelect: self.revealSearchMessage))
                    .onChange(of: self.windowCommands?.composerFocusRequest) { _, _ in
                        self.composerFocusRequest += 1
                    }
                    .onChange(of: self.searchMessageID) { previousID, _ in
                        self.scrollCommand.cancel(targetID: previousID)
                    }
                    .onChange(of: self.isSearchPresented) { wasPresented, isPresented in
                        if wasPresented, !isPresented { self.composerFocusRequest += 1 }
                    }
                #else
                    .preference(key: ChatSlashPanelAnchor.self, value: .init())
                #endif
            if !self.usesFloatingComposer {
                self.composerDock(column: column, bottom: composerBottom)
            }
        }
        .disabled(self.interactionsDisabled)
        #if os(iOS)
        .modifier(ChatSafeAreaBar(edge: .bottom) {
            if self.usesFloatingComposer {
                self.composerDock(column: column, bottom: ChatColumnLayout.keyboardPadding(
                    style: self.style, chrome: self.composerChrome, visible: self.isKeyboardVisible))
                    .disabled(self.interactionsDisabled)
                    .chatPaneBar()
            }
        })
        .overlayPreferenceValue(ChatSlashPanelAnchor.self) { anchors in
            if let panel = anchors.panel {
                GeometryReader { proxy in
                    let editor = proxy[panel.editor]
                    let bottom = anchors.pills.map { proxy[$0].minY } ?? editor.minY
                    panel.composer.slashCommandPanel
                        .frame(width: editor.width, height: max(0, bottom - 8), alignment: .bottom)
                        .offset(x: editor.minX)
                        .disabled(self.interactionsDisabled)
                }
                .modifier(ChatFloatingPanel())
                .transition(.opacity)
            }
        }
        .modifier(ChatSafeAreaBar(edge: .top) {
            self.floatingHeader?.padding(.top, self.statusBarInset).chatPaneBar()
        })
        .padding(.top, self.floatingHeader == nil ? 0 : -self.statusBarInset)
        #endif
        .padding(.top, Layout.outerPaddingVertical)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { self.contentWidth = $0 }
        .environment(\.openClawChatColumn, column)
        // Leaves read these; rows never take them as inputs, so a change redraws only the leaves.
        .environment(\.openClawChatGateway, self.gatewayResources)
        #if os(iOS)
        .environment(self.youTubePlayback)
        #endif
        #if os(iOS)
        .environment(\.chatWidgetPages, self.widgetPages)
        .environment(\.chatArtifactStage, self.artifactStage)
        .onChange(of: self.inlineWidgetScope) { _, _ in self.artifactStage?.close() }
        .onChange(of: self.viewModel.appliedTranscriptCuts) { _, _ in self.artifactStage?.close() }
        .onChange(of: self.browserUnavailableReason) { _, reason in
            guard reason != nil else { return }
            self.artifactStage?.closeWidget()
            self.widgetPages.removeAll()
        }
        .onChange(
            of: self.isOnScreen && self.browserUnavailableReason == nil ? self.inlineWidgetScope : nil,
            initial: true) { _, scope in self.widgetPages.scope = scope }
        .environment(\.chatInlineVideos, self.viewModel.inlineVideos)
        #endif
        .environment(\.openClawChatUserAccent, self.userAccent)
        .environment(\.openClawAssistantIdentity, ChatAssistantIdentity(
            name: self.assistantName,
            recoveryName: self.assistantRecoveryName,
            avatarText: self.assistantAvatarText,
            avatarTint: self.assistantAvatarTint,
            avatarImage: self.assistantAvatarImage))
        .environment(
            \.openClawOpenChatSession,
            ChatOpenSessionAction(owner: ObjectIdentifier(self.viewModel)) { [viewModel = self.viewModel] in
                viewModel.switchSession(to: $0)
            })
    }

    private func composerDock(column: ChatColumnLayout, bottom: CGFloat) -> some View {
        VStack(spacing: 0) {
            // On the phone the activity pills above the composer take the card's place.
            if !self.usesInlineProgressCard, !ChatActivityDock.replacesProgressCard(showsComposer: self.showsComposer) {
                // The composer draws its surface on the column, so the card shares its edges.
                self.progressCard
                    .chatColumn(column)
                    .padding(.top, Layout.stackSpacing)
            }
            #if !os(iOS)
            if self.showsComposer { self.turnRecapRow.chatColumn(column) }
            #endif
            if !ChatActivityDock.usesSwarmPills || !self.showsComposer {
                self.swarmProgress
                    .chatColumn(column)
                    .padding(.vertical, Layout.swarmPaddingVertical)
                    .padding(.top, Layout.stackSpacing)
            }
            if self.showsComposer {
                ChatActivityDock(
                    viewModel: self.viewModel,
                    accessory: self.composerAccessory,
                    column: column,
                    dismissedProgressCards: self.$dismissedProgressCards,
                    sheet: self.$activitySheet,
                    projectSheet: self.$projectSheet,
                    composerIsReplaced: self.composerIsReplaced,
                    talkControl: self.talkControl,
                    onEdit: { self.composerFocusRequest += 1 })
                let inset = OpenClawChatComposer.surfaceInset(style: self.style, chrome: self.composerChrome)
                if self.composerIsReplaced {
                    // Nothing to write into: the status strip above stands in the composer's place.
                    Color.clear
                        .frame(height: 0)
                        .padding(.bottom, bottom + inset)
                } else {
                    self.composer
                        .chatBehaviorProbe(.composer)
                        .chatColumn(margin: column.composerMargin, inset: inset)
                        .padding(.bottom, bottom)
                        #if os(iOS)
                        .background {
                            if self.usesFloatingComposer, self.isKeyboardVisible {
                                ChatKeyboardDismissArea().padding(.top, inset)
                            }
                        }
                        #endif
                        .padding(.top, Layout.stackSpacing)
                }
            }
        }
    }

    /// The phone replaces the composer with the status strip while the chat is archived or its workspace is gone;
    /// the Mac keeps its composer.
    private var composerIsReplaced: Bool {
        #if os(iOS)
        ChatComposerReplacement.replacesComposer(self.viewModel.activeSessionEntry())
        #else
        false
        #endif
    }

    @ViewBuilder
    private var progressCard: some View {
        if let progressCard = self.viewModel.progressCard {
            // Dismissal lasts until the card changes: an update is worth showing again.
            let signature = String(describing: progressCard)
            if !self.dismissedProgressCards.contains(signature) {
                ChatProgressCard(
                    steps: progressCard.steps ?? [],
                    markdown: progressCard.markdown,
                    isInline: self.usesInlineProgressCard,
                    isRefreshing: self.viewModel.progressCardRefreshPending,
                    onRefresh: self.viewModel.progressCardRefreshAvailable
                        ? { self.viewModel.requestProgressCardRefresh() } : nil,
                    onClearSaved: self.viewModel.progressCardStoreAvailable == true
                        ? { self.viewModel.clearSavedProgressCard() } : nil,
                    onDismiss: { self.dismissedProgressCards.insert(signature) })
            }
        }
    }

    private var usesInlineProgressCard: Bool {
        guard !self.showsComposer else { return false }
        if let steps = self.viewModel.progressCard?.steps, !steps.isEmpty {
            return steps.allSatisfy { $0.status == .completed }
        }
        return !self.viewModel.hasBlockingRunActivity
    }

    @ViewBuilder
    private var swarmProgress: some View {
        let groups = self.viewModel.activeSwarmGroups
        if !groups.isEmpty {
            OpenClawChatSwarmProgressView(groups: groups)
        }
    }

    private var composer: some View {
        OpenClawChatComposer(
            viewModel: self.viewModel,
            style: self.style,
            showsSessionSwitcher: self.showsSessionSwitcher,
            userAccent: self.userAccent,
            composerChrome: self.composerChrome,
            // The attachments a send took left the composer at the tap; it stays open for the next message.
            isComposerEnabled: self.isComposerEnabled,
            allowsOfflineDraft: self.allowsOfflineDraft,
            isAttachmentInputEnabled: self.isAttachmentInputEnabled && !self.viewModel.usesSuggestionComposer,
            messagePlaceholder: self.viewModel.usesSuggestionComposer ? String(localized: "Suggest a message") : self
                .messagePlaceholder,
            compactMessagePlaceholder: self.viewModel.usesSuggestionComposer ? String(localized: "Suggestion") : self
                .compactMessagePlaceholder,
            talkControl: self.viewModel.usesSuggestionComposer ? nil : self.talkControl,
            dictationControl: self.dictationControl,
            voiceNoteControl: self.viewModel.usesSuggestionComposer ? nil : self.voiceNoteControl,
            focusRequest: self.composerFocusRequest,
            resolveInputModel: self.resolveComposerModel)
    }

    #if !os(iOS)
    /// The turn has ended, but a helper it started is still running.
    @ViewBuilder
    private var subagentWaitRow: some View {
        if let wait = self.viewModel.subagentWait {
            HStack(spacing: 7) {
                ChatWorkingClawView(parked: true)
                VStack(alignment: .leading, spacing: 1) {
                    Text("Waiting on subagents")
                        .font(OpenClawChatTypography.caption)
                        .foregroundStyle(.secondary)
                    if let child = wait.child {
                        Button {
                            self.viewModel.switchSession(to: child.key)
                        } label: {
                            Text(child.name)
                                .font(OpenClawChatTypography.caption)
                                .underline()
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("chat-subagent-wait-child")
                    }
                }
                Spacer(minLength: 0)
            }
        }
    }

    @ViewBuilder
    private var turnRecapRow: some View {
        if self.showsTurnRecap, !self.showsWorkingIndicator,
           self.turnRecapSessionKey == self.viewModel.sessionKey, let turnRecap
        {
            ChatTurnRecapRow(recap: turnRecap)
                .padding(.vertical, 4)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    #endif

    private func handleTranscriptDistanceChange(_ distanceFromBottom: CGFloat) {
        let isAtLiveEdge = distanceFromBottom <= Layout.liveEdgeThreshold
        guard self.scroll.isAtLiveEdge != isAtLiveEdge else { return }
        self.scroll.isAtLiveEdge = isAtLiveEdge
        #if os(iOS)
        self.scroll.hasNewerContentBelow = !isAtLiveEdge
        #endif
        #if !os(iOS)
        guard self.hasPerformedInitialScroll else { return }
        if isAtLiveEdge, !self.scroll.isUserScrolling, !self.isFollowingTurn, self.searchMessageID == nil {
            self.scroll.followTarget = .latest
            self.scroll.hasNewerContentBelow = false
        }
        #endif
    }

    private func messageListScrollContent(transcript: TranscriptPresentation) -> some View {
        #if !os(iOS)
        let groups = self.runGroups(transcript)
        let latestTurn = ChatAssistantRunGroup.latestTurnStart(in: groups)
        let spacing = self.isDesktopLayout ? 16 : Layout.messageSpacing
        #endif
        return Group {
            #if os(iOS)
            ScrollViewReader { proxy in
                List {
                    Color.clear
                        .frame(height: 0)
                        .listRowInsets(EdgeInsets())
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                    if !self.hidesSideContext {
                        ChatOlderHistoryBoundaryRow(viewModel: self.viewModel, load: self.loadOlderHistory)
                    }
                    if self.hasSideContext, !self.isSearchPresented {
                        Button {
                            self.expandedContextKey = self.hidesSideContext ? self.viewModel.sessionKey : nil
                        } label: {
                            Text(self.hidesSideContext ? "Show context" : "Hide context")
                                .font(OpenClawChatTypography.footnote)
                                .frame(maxWidth: .infinity)
                        }
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                    }
                    Group {
                        self.messageListRows(transcript: transcript)
                            .environment(\.openClawToolRepeats, transcript.repeats)
                        if self.showsComposer {
                            ChatSubagentWaitRow(viewModel: self.viewModel) {
                                self.activitySheet = .subagents
                            }
                        }
                        if self.usesInlineProgressCard { self.progressCard }
                    }
                    .chatColumn(self.columnLayout)
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                    self.endOfListRow(transcript)
                        .chatColumn(self.columnLayout)
                        .listRowInsets(EdgeInsets())
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                }
                .listStyle(.plain)
                .contentMargins(.top, 6, for: .scrollContent)
                .scrollContentBackground(.hidden)
                .environment(\.defaultMinListRowHeight, 0)
                .environment(\.openClawCompletedMarkdownCache, self.completedMarkdown)
                .environment(\.openClawReadingPosition, self.scroll.readingPosition)
                .modifier(ChatWorkingLineExit(
                    self.showsWorkingIndicator,
                    answer: self.hasVisibleStreamingAssistantText))
                .modifier(ChatFullListing(viewModel: self.viewModel, scroll: self.scroll))
                .chatOlderHistoryTrigger(
                    self.olderHistory,
                    viewModel: self.viewModel,
                    scroll: self.scroll,
                    load: self.loadOlderHistory)
                .onAppear {
                    self.scroll.readingPosition.listHistory = self.listHistory
                    self.scroll.readingPosition.seekPrependRow = { id in
                        var transaction = Transaction(animation: nil)
                        transaction.disablesAnimations = true
                        withTransaction(transaction) { proxy.scrollTo(id, anchor: .top) }
                    }
                }
                .onDisappear {
                    self.scroll.readingPosition.endOlderPageLanding()
                    self.scroll.readingPosition.seekPrependRow = nil
                    self.scroll.readingPosition.listHistory = nil
                }
            }
            #else
            ScrollView {
                LazyVStack(spacing: spacing) {
                    self.groupRows(groups[..<latestTurn], transcript: transcript)
                    VStack(spacing: spacing) {
                        self.messageListRows(
                            transcript: transcript,
                            groups: groups[latestTurn...])
                        if self.usesInlineProgressCard { self.progressCard }
                        if !self.showsComposer, !self.viewModel.hasBlockingRunActivity { self.turnRecapRow }
                        self.subagentWaitRow
                    }

                    Color.clear
                        #if os(macOS)
                            .frame(height: Layout.messageListPaddingBottom)
                        #else
                            .frame(height: Layout.messageListPaddingBottom + 1)
                        #endif
                        .id(self.scrollerBottomID)
                }
                .padding(.top, self.isDesktopLayout ? 24 : Layout.messageListPaddingTop)
                .chatColumn(self.columnLayout)
            }
            #endif
        }
    }

    private func messageList(transcript: TranscriptPresentation) -> some View {
        let hasVisibleContent = !transcript.rows.isEmpty || self.hasVisibleTransientContent
        let notice = {
            hasVisibleContent && !self.viewModel.isLoading && self.visibleEmptyAssistantIntro == nil
                ? self.bannerText : nil
        }
        let isWaitingForTranscript = self.showsCleanLoadingPlaceholder(hasVisibleContent: hasVisibleContent)
        return ZStack {
            self.messageListScrollContent(transcript: transcript)
                .chatTranscriptReveal(
                    isWaiting: isWaitingForTranscript,
                    session: self.viewModel.currentSessionTarget,
                    isCached: self.viewModel.isShowingCachedTranscript)
                .accessibilityIdentifier("chat-transcript")
                #if !os(macOS)
                .scrollDismissesKeyboard(.interactively)
                #endif
                #if os(iOS)
                .onScrollGeometryChange(for: EdgeInsets.self) { $0.contentInsets } action: { _, _ in
                    self.scroll.readingPosition.safeAreaChanged()
                }
                #endif
                .modifier(ChatTranscriptNoticeInset(error: notice, banner: self.messageListNoticeBanner))
                // Let native layout follow a growing live bubble without issuing a command per word.
                #if !os(iOS)
                .defaultScrollAnchor(.bottom, for: .initialOffset)
                #endif
                .modifier(ChatScrollFollowAnchorModifier(scroll: self.scroll))
                // Lazy row sizing can cross the threshold repeatedly within one layout. Observe the
                // distance so a coalesced update still reconciles the stored live-edge state.
                #if os(iOS)
                .onScrollGeometryChange(for: ChatWidgetReaderPosition.self) { geometry in
                    ChatWidgetReaderPosition(
                        distanceFromEnd: geometry.contentSize.height - geometry.visibleRect.maxY,
                        viewportHeight: geometry.visibleRect.height)
                } action: { _, position in
                    self.handleTranscriptDistanceChange(position.distanceFromEnd)
                    self.widgetPages.readerMoved(to: position)
                }
                #else
                .onScrollGeometryChange(for: CGFloat.self) { geometry in
                    geometry.contentSize.height - geometry.visibleRect.maxY
                } action: { _, distanceFromBottom in
                    self.handleTranscriptDistanceChange(distanceFromBottom)
                }
                #endif
                .onScrollPhaseChange { _, phase in
                    self.handleTranscriptScrollPhase(phase, hasVisibleContent: hasVisibleContent)
                }
                .chatBehaviorProbeScroll()
                #if os(iOS)
                .background(alignment: .top) {
                    if self.chatPane != nil {
                        ChatPaneAnchor(part: .column).frame(height: 0).chatColumn(self.columnLayout)
                    }
                }
                .modifier(ChatTranscriptTimeReveal(margin: self.columnLayout.margin))
                // Off while typing: the keyboard owns that edge, and a pull there should not leave the draft.
                .modifier(ChatEndPullTracking(isPaused: self.isKeyboardVisible || self.viewModel.isLoading))
                #endif

            if self.viewModel.isLoading, self.composerChrome == .full {
                ProgressView()
                    .controlSize(.large)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }

            if isWaitingForTranscript {
                ChatTranscriptLoadingPlaceholder(columnLayout: self.columnLayout)
                    .transition(ChatTranscriptLoadingPlaceholder.transition)
            }

            self.messageListOverlay(hasVisibleContent: hasVisibleContent)
                #if os(iOS)
                    .chatPaneCentered()
                #endif

            ChatJumpToLatestSlot(
                scroll: self.scroll,
                hasVisibleContent: hasVisibleContent,
                isLoading: self.viewModel.isLoading)
            {
                self.jumpToLatestButton
                    #if os(iOS)
                        .chatPaneCentered()
                    #endif
            }
        }
        .onChange(of: self.viewModel.errorText, initial: self.viewModel.hasChatLoadFailure) { _, text in
            self.postErrorToast(text, transcriptHasContent: hasVisibleContent)
        }
        #if os(iOS)
        .modifier(ChatScrollCommandModifier(
            command: self.$scrollCommand,
            currentSessionTarget: { self.viewModel.currentSessionTarget },
            shouldNavigate: { !self.scroll.readingPosition.isTurnRealized($0) }))
        #else
        .modifier(ChatScrollCommandModifier(
            command: self.$scrollCommand,
            currentSessionTarget: { self.viewModel.currentSessionTarget }))
        #endif
        // Ensure the message list claims vertical space on the first layout pass.
        .frame(maxHeight: .infinity, alignment: .top)
        .layoutPriority(1)
        .modifier(ChatTranscriptRoom.Reader())
        #if os(iOS)
        .gesture(ChatTranscriptDismissTap())
        .background { if !isWaitingForTranscript { Color.clear.modifier(ChatSlidingPage()) } }
        #endif
        .onChange(of: self.viewModel.isLoading, initial: !self.loadsOnAppear) { _, isLoading in
            guard !isLoading, !self.hasPerformedInitialScroll else { return }
            self.restoreInitialScrollPosition()
            self.hasPerformedInitialScroll = true
            self.lastTurnStartID = self.latestVisibleTurnStartID
        }
        .onChange(of: self.viewModel.currentSessionTarget) { _, _ in
            self.resetTranscriptSession()
        }
        .onChange(of: self.mediaPlaybackAllowed()) { _, allowed in
            if !allowed {
                self.speech?.stop()
            }
        }
        .onDisappear {
            self.isOnScreen = false
            #if os(iOS)
            self.widgetPages.scope = nil
            #endif
            self.viewModel.setComposerPresentationActive(false)
            self.speech?.stop()
            self.scrollCommand.cancel()
        }
        #if os(iOS)
        .task(id: self.openedMessage) { await self.revealOpenedMessage() }
        .onChange(of: self.viewModel.isShowingCachedTranscript) { _, cached in
            guard !cached, self.hasPerformedInitialScroll, self.scroll.followTarget == nil,
                  self.searchMessageID == nil else { return }
            self.scroll.pinHistory(from: self.viewModel, refreshing: true)
        }
        .onChange(of: self.viewModel.localSendRevision) { _, _ in
            guard self.hasPerformedInitialScroll, self.searchMessageID == nil else { return }
            let messages = self.viewModel.transcriptMessages
            if let sent = messages.last(where: { $0.role.lowercased() == "user" }),
               self.viewModel.messageQueue.holds(sent.id)
            {
                _ = ChatSendEntrance.takeComposerSend()
                return
            }
            self.scroll.releaseHistory()
            self.scroll.hasNewerContentBelow = false
            self.scroll.readingPosition.turnSent(in: messages, keyboardUp: self.isKeyboardVisible)
        }
        .onChange(of: self.viewModel.messageQueue.held.map(\.id)) { previous, held in
            self.queuedMessageJoinedTranscript(previous: previous, held: held)
        }
        .onChange(of: self.viewModel.hasBlockingRunActivity && !self.hasVisibleStreamingAssistantText, initial: true) {
            self.scroll.readingPosition.workingRowOnly = $1
        }
        .onChange(of: self.viewModel.readerHistoryDeletionRevision) { _, _ in
            if self.scroll.pinnedHistory != nil { self.scroll.pinHistory(from: self.viewModel) }
        }
        .modifier(ChatTimelineChange(viewModel: self.viewModel) { [snapshot = self.scroll.pinnedHistory] _, revision in
            // Sending can release pinned history in the same update. Only navigate using the
            // displayed rows if they still belong to this reader and timeline revision.
            let stillDisplayed = snapshot == self.scroll.pinnedHistory && revision == self.viewModel.timelineRevision
            self.handleTimelineChange(rows: stillDisplayed ? transcript.rows : self.transcriptPresentation.rows)
            self.scroll.readingPosition.timelineDidChange()
        })
        #else
        .onChange(of: self.viewModel.timelineRevision) { _, _ in
            self.handleTimelineChange(rows: self.transcriptPresentation.rows)
        }
        #endif
        #if canImport(UIKit) && !os(macOS)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { _ in
            self.scroll.isKeyboardTransitioning = true
            self.scroll.readingPosition.safeAreaChanged()
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidChangeFrameNotification)) { _ in
            self.scroll.isKeyboardTransitioning = false
            self.scroll.readingPosition.safeAreaChanged()
        }
        .modifier(ChatKeyboardVisibility(isVisible: self.$isKeyboardVisible))
        #endif
    }

    private func resetTranscriptSession() {
        self.fullMessageRequest = nil
        #if os(iOS)
        self.completedMarkdown = ChatCompletedMarkdownCache()
        self.scroll.releaseHistory()
        self.scroll.highlightedReplyOriginal = nil
        self.olderHistory.reset()
        self.scroll.isKeyboardTransitioning = false
        self.scroll.readingPosition.reset()
        #endif
        self.speech?.stop()
        self.scrollCommand.cancel()
        self.hasPerformedInitialScroll = false
        self.scroll.followTarget = .latest
        self.scroll.isAtLiveEdge = true
        self.scroll.isUserScrolling = false
        self.scroll.hasNewerContentBelow = false
        self.lastTurnStartID = nil
    }

    #if os(iOS)
    /// Older page from the reader's top sentinel or the retry row; the reading position stays put.
    private func loadOlderHistory() {
        let viewModel = self.viewModel
        guard viewModel.canLoadOlderHistory, !viewModel.isLoadingOlderHistory else { return }
        Task { @MainActor in await viewModel.loadOlderHistory() }
    }
    #endif

    private func handleTranscriptScrollPhase(_ phase: ScrollPhase, hasVisibleContent: Bool) {
        #if os(iOS)
        if !self.hasPerformedInitialScroll {
            guard phase == .interacting, hasVisibleContent else { return }
            self.hasPerformedInitialScroll = true
        }
        let keyboardTransition = self.scroll.isKeyboardTransitioning
        #else
        guard self.hasPerformedInitialScroll else { return }
        let keyboardTransition = false
        #endif
        if chatReaderScrollReleasesFollow(phase, keyboardTransition: keyboardTransition) {
            #if os(iOS)
            self.scroll.pinHistory(from: self.viewModel)
            if self.viewModel.openedMessage != nil { self.viewModel.openedMessage = nil }
            #endif
            self.scrollCommand.cancel()
            self.scroll.isUserScrolling = true
            self.scroll.followTarget = nil
        } else if phase == .idle, self.scroll.isUserScrolling {
            self.scroll.isUserScrolling = false
            #if os(iOS)
            self.scroll.readingPosition.readerSettled()
            let follows = self.scroll.followTarget == .latest
            self.scroll.hasNewerContentBelow = !follows
            if follows { self.scroll.releaseHistory() }
            #else
            if self.scroll.isAtLiveEdge { self.scroll.followTarget = .latest }
            self.scroll.hasNewerContentBelow = !self.scroll.isAtLiveEdge
            #endif
        } else if phase == .idle {
            #if os(iOS)
            self.scroll.readingPosition.touchEnded()
            #endif
        }
    }

    #if !os(iOS)
    private func runGroups(_ transcript: TranscriptPresentation) -> [ChatAssistantRunGroup] {
        let liveRunIDs = Set(self.viewModel.liveAdvertisedRunIDs).union(self.viewModel.liveLocalRunIDs)
        let tools = self.displayOptions.contains(.toolActivity) ? self.viewModel.toolActivities : []
        return ChatAssistantRunGroup.build(
            transcript.rows,
            tools: tools,
            liveRunID: liveRunIDs.count == 1 ? liveRunIDs.first : nil,
            hasLiveContent: self.showsWorkingIndicator || self.hasVisibleStreamingAssistantText,
            searchActive: self.isSearchPresented)
    }

    #endif

    @ViewBuilder
    private func messageListRows(
        transcript: TranscriptPresentation,
        groups shownGroups: ArraySlice<ChatAssistantRunGroup> = []) -> some View
    {
        let inputs = self.rowPassInputs(transcript)
        if let introText = visibleEmptyAssistantIntro {
            ChatAssistantIntroCard(
                text: introText,
                prompts: self.emptyAssistantPrompts,
                onPrompt: { prompt in
                    let model: OpenClawChatViewModel? = if let resolveComposerModel {
                        resolveComposerModel()
                    } else {
                        self.viewModel
                    }
                    model?.input = prompt.prompt
                    model?.send()
                })
                .frame(maxWidth: .infinity, alignment: .leading)
        }

        #if os(iOS)
        let runs = Set(self.viewModel.liveAdvertisedRunIDs).union(self.viewModel.liveLocalRunIDs)
        let cells = self.listHistory.project(
            rows: transcript.rows,
            model: self.viewModel,
            liveRunID: runs.count == 1 ? runs.first : nil,
            hasLive: self.hasVisibleStreamingAssistantText ||
                (self.viewModel.hasBlockingRunActivity && !self.showsWorkingAtEnd(transcript)),
            search: self.isSearchPresented)
        let spacing = ChatRowSpacing(cells, peers: inputs.peers, forwarded: inputs.forwarded)
        let questions = Dictionary(grouping: self.viewModel.visibleQuestionCards) { $0.answerAnchor(in: cells) }
        let queueContinues = ChatUserSendPresentation.queuedContinuations(in: cells, viewModel: self.viewModel)
        let ungroupedLiveCell = cells.last.flatMap { cell in
            cell.id == .live && cell.group.runID == nil ? cell : nil
        }
        let latestReply = cells.last { $0.part?.boundaryID == nil }?.id
        let previousReply = cells.last { $0.id != .live && $0.part?.boundaryID == nil }?.id
        let shown = if self.viewModel.showsLatestRowsOnly {
            cells.latest(filling: ChatLaunchRows.height)
        } else if self.scroll.fullyListedSession != self.viewModel.currentSessionTarget, !self.isSearchPresented {
            self.scroll.newestRows(of: cells, isHeld: self.viewModel.olderHistoryCanPublish?() == false)
        } else {
            cells[...]
        }
        let split = self.scroll.firstNewestRow(in: shown) ?? shown.startIndex
        let row = { (cell: ChatAssistantListCell) in
            ChatDeferredContent {
                VStack(alignment: .leading, spacing: 0) {
                    ChatTranscriptCell(
                        chat: self, cell: cell, spacing: spacing, transcript: transcript, inputs: inputs)
                        .environment(\.openClawQueueContinues, queueContinues.contains(cell.id))
                        .environment(
                            \.openClawChatBlockReply,
                            .init(
                                row: cell.id,
                                run: ChatReadingRowKey(cell).answerRun,
                                isLatest: cell.id == latestReply,
                                previous: cell.id == .live ? previousReply : nil))
                    if let answers = questions[cell.position] {
                        OpenClawQuestionCards(viewModel: self.viewModel, cards: answers)
                            .padding(.vertical, Layout.messageSpacing / 2)
                    }
                }
                .background { if self.chatPane != nil, inputs.isOwnMessage(cell) { ChatPaneAnchor(part: .ownMessage) } }
            }
        }
        ForEach(shown[..<split]) { row($0) }
        Section {
            ForEach(shown[split...].dropLast(ungroupedLiveCell == nil ? 0 : 1)) { row($0) }
        }
        if let ungroupedLiveCell {
            ChatTranscriptCell(
                chat: self, cell: ungroupedLiveCell, spacing: spacing, transcript: transcript, inputs: inputs)
                .environment(\.openClawChatBlockReply, .init(row: .live, isLatest: true, previous: previousReply))
        }
        let trailing = questions[nil] ?? []
        #else
        self.groupRows(shownGroups, transcript: transcript)
        let trailing = self.viewModel.visibleQuestionCards
        #endif
        OpenClawQuestionCards(viewModel: self.viewModel, cards: trailing)
    }

    private func groupRows(
        _ groups: ArraySlice<ChatAssistantRunGroup>,
        transcript: TranscriptPresentation) -> some View
    {
        let inputs = self.rowPassInputs(transcript)
        return ForEach(groups) { group in
            let parts = ForEach(group.parts) { part in
                self.runPart(
                    part,
                    metadata: transcript.metadata,
                    inputs: inputs,
                    desktopActionGroup: group.desktopActionGroup(for: part))
            }
            if group.runID != nil {
                ChatAssistantRunFrame {
                    parts
                    if group.includesLive { self.liveAssistantContent(transcript) }
                }
            } else {
                parts
                if group.includesLive { self.liveAssistantContent(transcript) }
            }
        }
    }

    #if os(iOS)
    fileprivate func transcriptListCell(
        _ cell: ChatAssistantListCell,
        spacing: ChatRowSpacing,
        transcript: ChatTranscriptPresentation,
        inputs: ChatRowPassInputs) -> some View
    {
        let key = ChatReadingRowKey(cell)
        let working = cell.id == .live && self.showsWorkingIndicator && !self.showsWorkingAtEnd(transcript)
        return Group {
            if cell.group.runID != nil || cell.isTurnLine {
                ChatAssistantRunFrame(
                    joinsAbove: cell.joinsAbove,
                    joinsBelow: cell.joinsBelow)
                {
                    ChatTranscriptCellContent(chat: self, cell: cell, transcript: transcript, inputs: inputs)
                        .background(ChatReadingContentMarker())
                }
            } else {
                ChatTranscriptCellContent(chat: self, cell: cell, transcript: transcript, inputs: inputs)
                    .background(ChatReadingContentMarker())
            }
        }
        .padding(.top, spacing.top(cell))
        .padding(.bottom, spacing.bottom(cell) - (working ? ChatTypingIndicatorBubble.inspectionPadding : 0))
        .background(ChatReadingRowMarker(
            key: key,
            owner: self.scroll.readingPosition,
            isLiveAnswer: cell.id == .live,
            showsOnlyWorking: cell.id == .live && !self.hasVisibleStreamingAssistantText,
            listID: cell.id))
        .environment(\.openClawReadingAnswerRun, key.answerRun)
    }
    #endif

    @ViewBuilder
    func transcriptRow(
        _ row: ChatTranscriptRow,
        metadata: [UUID: ChatMessageMetadata],
        inputs: ChatRowPassInputs,
        desktopActionGroup: ChatAssistantRunGroup?) -> some View
    {
        switch row {
        #if os(iOS)
        case let .message(message) where message.createdAutomations != nil:
            if let jobs = message.createdAutomations { ChatCreatedAutomationsContent(jobs: jobs) }
        #endif
        case let .message(message):
            let row = self.messageRow(
                for: message,
                metadata: message.presentationOwnsFooter ? metadata[message.id] : nil,
                inputs: inputs,
                showsActions: desktopActionGroup == nil || message.presentationID == desktopActionGroup?.answerID)
                .background(
                    RoundedRectangle(cornerRadius: 12)
                        .fill(OpenClawChatTheme.accent.opacity(self.searchMessageID == message.id ? 0.08 : 0)))
                .overlay(
                    RoundedRectangle(cornerRadius: 12)
                        .strokeBorder(
                            OpenClawChatTheme.accent.opacity(self.searchMessageID == message.id ? 0.55 : 0),
                            lineWidth: 1))
            #if os(iOS)
            if message.presentationOwnsFooter, !message.presentationMCPConnectActions.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    row
                    ChatMCPConnectCards(
                        actions: message.presentationMCPConnectActions,
                        transport: self.viewModel.transport)
                }
            } else {
                row
            }
            #else
            row
            #endif
        case let .systemNotice(notice):
            ChatSystemNoticeRow(notice: notice)
                .frame(maxWidth: .infinity)
                #if os(iOS)
                .background { if self.chatPane != nil { ChatPaneAnchor(part: .centeredRow) } }
                #endif
        case let .historyDivider(divider):
            ChatHistoryDividerRow(divider: divider, modelChoices: self.viewModel.modelChoices)
                .frame(maxWidth: .infinity)
                #if os(iOS)
                .background { if self.chatPane != nil { ChatPaneAnchor(part: .centeredRow) } }
                #endif
        #if os(iOS)
        case let .pluginViews(views):
            ForEach(views.items) { item in
                ChatToolRowLabel(asset: "puzzle") {
                    Text(verbatim: item.title)
                        .lineLimit(2)
                    Spacer(minLength: 8)
                    Text(String(localized: "Unavailable"))
                        .font(OpenClawChatTypography.footnote)
                        .layoutPriority(1)
                }
                .accessibilityElement(children: .combine)
                .accessibilityValue(Text(verbatim: item.summary))
            }
        case let .sentMessages(sent):
            VStack(alignment: .leading, spacing: Layout.messageSpacing * 3) {
                ForEach(sent.items) { item in
                    self.sentMessage(item)
                }
            }
        case let .delegatedActivity(activity):
            ChatDelegatedActivityRow(activity: activity, viewModel: self.viewModel)
        #else
        case .delegatedActivity:
            EmptyView()
        #endif
        #if os(iOS)
        case let .completedWork(work) where work.isActivityRun:
            let live = Set(work.messages.compactMap(\.workRunID)).flatMap { inputs.liveToolCalls[$0] ?? [] }
            ChatToolGroupRow(work: work, liveTools: live) { self.selectedWork = .work(work) }
        #endif
        case let .completedWork(work):
            let row = { (message: OpenClawChatMessage) in
                self.messageRow(
                    for: message,
                    metadata: message.presentationOwnsFooter ? metadata[message.id] : nil,
                    inputs: inputs,
                    showsActions: desktopActionGroup == nil)
                    #if os(iOS)
                        .environment(\.openClawChatBlockReply, .init(row: .row(message.id)))
                    #endif
            }
            #if os(iOS)
            ChatCompletedWorkDisclosure(work: work, displayOptions: self.displayOptions, messageContent: row)
            #else
            ChatCompletedWorkDisclosure(work: work, messageContent: row)
            #endif
        }
    }

    @ViewBuilder
    func liveAssistantContent(_ transcript: ChatTranscriptPresentation) -> some View {
        // The transcript decides whether the bubble shows (from live-content shape), in the same
        // pass that adds the durable row replacing it. Deciding inside the bubble's own observation
        // scope removed it a layout pass early and collapsed the transcript for a frame.
        let streaming = self.visibleStreamingAssistantContent
        if streaming != .empty {
            ChatLiveAssistantText(viewModel: self.viewModel) { text in
                let preparedText = ChatStreamingAssistantText(
                    sourceText: text,
                    includesThinking: self.displayOptions.contains(.reasoning))
                if !preparedText.segments.isEmpty {
                    ChatStreamingAssistantBubble(
                        text: preparedText,
                        markdownVariant: self.markdownVariant)
                        .equatable()
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .chatBehaviorProbe(.live)
                }
            }
        }
        // Below the words, where the finished turn's recap appears: above them, its removal
        // shifted the whole reply up as the final row replaced the live bubble.
        ChatRunStatusContent {
            if self.showsWorkingIndicator {
                #if os(iOS)
                if !self.showsWorkingAtEnd(transcript) { self.workingLine(transcript) }
                #else
                ChatTypingIndicatorBubble(
                    runIdentity: self.viewModel.workingIndicatorIdentity,
                    outputTokens: self.viewModel.liveRunOutputTokens,
                    status: self.viewModel.runStartupStatus)
                    .id(self.viewModel.workingIndicatorIdentity)
                #endif
            }
        }
    }

    #if os(iOS)
    @ViewBuilder
    private func workingLine(_ transcript: ChatTranscriptPresentation) -> some View {
        let run = self.viewModel.liveUsageRunID
        let items = self.displayOptions.contains(.toolActivity) ? run.map {
            transcript.toolItems(for: $0, live: self.viewModel.toolActivities)
        } ?? [] : []
        let pending = items.last(where: \.isPending)
        let name = pending?.addressedSessionKey.flatMap(self.viewModel.addressedChatName(for:))
        let turn = self.viewModel.workingIndicatorIdentity
        ChatTypingIndicatorBubble(
            status: self.viewModel.runWorkingLabel,
            isAnswering: self.visibleStreamingAssistantContent == .response &&
                self.viewModel.streamingAssistantRunID == run,
            toolLabel: pending?.stepTitle(chatName: name),
            openTools: run.flatMap { id in items.isEmpty ? nil : { self.selectedWork = .run(id, items) } },
            reachesPastRow: self.showsWorkingAtEnd(transcript),
            line: self.workingLabelLine,
            turn: turn)
            .id(turn)
    }

    /// Under the person's message Working stands where the reply will start. After that it uses the
    /// empty line that ends every chat, so the words stay put when it goes.
    private func showsWorkingAtEnd(_ transcript: ChatTranscriptPresentation) -> Bool {
        self.showsWorkingIndicator &&
            (self.hasVisibleStreamingAssistantText
                ? self.listHistory.cells.last?.id == .live
                : transcript.rows.last?.startsTurn == false)
    }

    private func endOfListRow(_ transcript: ChatTranscriptPresentation) -> some View {
        ZStack(alignment: .leading) {
            Text(verbatim: " ").font(OpenClawChatTypography.transcriptBody).hidden()
            ChatRunStatusContent {
                if self.showsWorkingAtEnd(transcript) {
                    self.workingLine(transcript)
                        .padding(.top, -5)
                        .padding(.bottom, -5 - ChatTypingIndicatorBubble.inspectionPadding)
                        .transition(.opacity)
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: 29, alignment: .leading)
    }
    #endif

    /// One value per view model. Its getters run in the leaf that calls them, so only media,
    /// widget and favicon views observe health and the source context.
    private var gatewayResources: ChatGatewayResources {
        ChatGatewayResources(
            owner: ObjectIdentifier(self.viewModel),
            isResolverReady: { [weak viewModel] in viewModel?.healthOK == true },
            faviconContext: { [weak viewModel] in
                viewModel?.sourcePreviewState.context.flatMap { $0.automaticallyFetchFavicons ? $0 : nil }
            },
            loadFavicon: { [weak viewModel] host in
                await viewModel?.transport.loadSourceFavicon(host: host)
            },
            resolveWidgetResource: { [weak viewModel] path, failedResource in
                await viewModel?.transport.resolveInlineWidgetResource(path: path, replacing: failedResource)
            },
            loadMedia: { [weak viewModel] artifactId, kind, playback in
                guard let viewModel else { return nil }
                return try await viewModel.transport.loadMediaArtifact(
                    sessionKey: viewModel.sessionKey,
                    artifactId: artifactId,
                    kind: kind,
                    playback: playback)
            },
            loadProfileAvatar: { [weak viewModel] id, revision in
                await viewModel?.transport.loadProfileAvatar(id: id, revision: revision)
            },
            loadImageThumbnail: { [weak viewModel] id in
                guard let viewModel else { return nil }
                return try await viewModel.transport.loadImageThumbnail(
                    sessionKey: viewModel.sessionKey,
                    artifactId: id)
            },
            allowsYouTubePlayback: { [weak viewModel] in
                await viewModel?.transport.loadEmbedScriptsPermission() ?? false
            },
            imageScope: { [weak viewModel] in
                guard let viewModel else { return nil }
                return (viewModel.transport as? any OpenClawChatImageTransport)?
                    .imageScope(sessionKey: viewModel.sessionKey)
            },
            displayImage: { [weak viewModel] id, variant, receive in
                guard let viewModel, let transport = viewModel.transport as? any OpenClawChatImageTransport,
                      OpenClawChatMediaKind.image.acceptsManagedArtifactID(id) || OpenClawChatInboundMedia
                          .canonicalSource(id) != nil else { return false }
                let sessionKey = viewModel.sessionKey
                await transport
                    .displayImage(sessionKey: sessionKey, artifactID: id, variant: variant) { [weak viewModel] update in
                        guard viewModel?.sessionKey == sessionKey, !Task.isCancelled else { return }
                        await receive(update)
                    }
                return true
            })
    }

    private func rowPassInputs(_ transcript: TranscriptPresentation) -> ChatRowPassInputs {
        // Hidden tool activity never draws, so live tool updates must not reach the rows.
        #if os(iOS)
        let calls = self.displayOptions.contains(.toolActivity) ? self.viewModel.transcriptTools : []
        #else
        let calls = self.displayOptions.contains(.toolActivity) ? self.viewModel.toolActivities : []
        #endif
        #if os(iOS)
        let contextWindowTokens: Int? = nil
        let forwarded = self.isSearchPresented ? [:] : ChatForwardedRuns.placements(in: transcript.rows)
        #else
        let contextWindowTokens = self.viewModel.contextUsage?.contextWindowTokens
        let forwarded: [UUID: ChatForwardedPlacement] = [:]
        #endif
        return ChatRowPassInputs(
            contextWindowTokens: contextWindowTokens,
            liveToolCalls: ChatRowPassInputs.liveToolCallsByRun(calls),
            peers: ChatPeerAuthorship.placements(in: transcript.rows, model: self.viewModel),
            replyLines: transcript.replyLines,
            forwarded: forwarded,
            actionSources: transcript.actionSources)
    }

    @ViewBuilder
    private func messageRow(
        for msg: OpenClawChatMessage,
        metadata: ChatMessageMetadata?,
        inputs: ChatRowPassInputs,
        showsActions: Bool) -> some View
    {
        #if os(iOS)
        if let messageID = msg.inlinePreviewID {
            let request = ChatFullMessageReaderRequest(viewModel: self.viewModel, messageID: messageID)
            ChatInlineMessageReader(
                preview: msg,
                request: request,
                shownReply: self.viewModel.shownReply(for: msg))
            { message in
                ChatTranscriptMessageRow(
                    chat: self, message: message, metadata: metadata, inputs: inputs, showsActions: showsActions)
            }
            .id(request.id)
        } else {
            ChatTranscriptMessageRow(
                chat: self, message: msg, metadata: metadata, inputs: inputs, showsActions: showsActions)
        }
        #else
        self.renderedMessageRow(for: msg, metadata: metadata, inputs: inputs, showsActions: showsActions)
        #endif
    }

    @ViewBuilder
    fileprivate func renderedMessageRow(
        for msg: OpenClawChatMessage,
        metadata: ChatMessageMetadata?,
        inputs: ChatRowPassInputs,
        showsActions: Bool) -> some View
    {
        let sources = self.viewModel.sourcePreviews(for: msg)
        #if os(iOS)
        let shown = self.shownMessage(msg)
        #else
        let shown = msg
        #endif
        let content = { (inputs: ChatRowPassInputs) in
            #if os(iOS)
            ChatTranscriptMessageContent(
                chat: self,
                message: msg,
                shown: shown,
                metadata: metadata,
                inputs: inputs,
                sourcePreviews: sources,
                showsActions: showsActions)
            #else
            self.messageRowContent(
                for: msg,
                shown: shown,
                metadata: metadata,
                inputs: inputs,
                sourcePreviews: sources,
                showsActions: showsActions)
            #endif
        }
        #if os(iOS)
        if let conflict = ChatWorkspaceConflict(msg) {
            ChatWorkspaceConflictRow(conflict: conflict)
        } else if ChatHistoricalTextRowInputs.accepts(shown) {
            let key = ChatHistoricalTextRowInputs(
                scope: self.inlineWidgetScope,
                message: shown,
                metadata: metadata,
                sources: sources,
                calls: msg.workRunID.flatMap { inputs.liveToolCalls[$0] } ?? [],
                reply: inputs.replyLines[msg.presentationID],
                forwarded: inputs.forwarded[msg.presentationID],
                expanded: self.expandedUserMessageIDs.contains(msg.id),
                tokens: inputs.contextWindowTokens,
                variant: self.markdownVariant,
                options: self.displayOptions,
                footerState: self.speech.flatMap { self.speechChipIsPreparing($0, messageID: msg.id) },
                speech: self.speech.map(ObjectIdentifier.init),
                onboarding: self.style == .onboarding,
                showsComposer: self.showsComposer,
                assistantName: self.assistantName)
            ChatHistoricalTextRow(inputs: key) { [inputs = inputs.forHistoricalText] in
                content(inputs)
            }.equatable()
        } else {
            content(inputs)
        }
        #else
        content(inputs)
        #endif
    }

    #if os(iOS)
    private func sentMessage(_ item: ChatTranscriptRow.SentMessages.Item) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ChatSentMessageTitle(viewModel: self.viewModel, sent: item.sent, sentAt: item.message.timestamp)
            ChatMessageBubble(
                message: item.message,
                style: self.style,
                markdownVariant: self.markdownVariant,
                displayOptions: self.displayOptions,
                contextWindowTokens: nil,
                userMessageExpanded: self.expandedUserMessageIDs.contains(item.id),
                onToggleUserMessageExpanded: { self.expandedUserMessageIDs.formSymmetricDifference([item.id]) },
                inlineWidgetScope: self.inlineWidgetScope,
                mediaPlaybackAllowed: self.mediaPlaybackAllowed)
                .equatable()
                .environment(\.openClawChatForwardedRun, true)
            if let error = self.viewModel.error(of: item.sent) {
                Text(verbatim: error)
                    .font(OpenClawChatTypography.footnote)
                    .foregroundStyle(OpenClawChatTheme.placeholder)
            }
            ChatSendAgainButton(viewModel: self.viewModel, sent: item.sent, sentAt: item.message.timestamp)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func shownMessage(_ msg: OpenClawChatMessage) -> OpenClawChatMessage {
        msg.presentingYouTubeEmbeds(
            restoredFromCache: self.viewModel.isShowingCachedTranscript || self.viewModel
                .isProvisionalHistoryRow(msg.id))
    }
    #endif

    @ViewBuilder
    fileprivate func messageRowContent(
        for msg: OpenClawChatMessage,
        shown shownMessage: OpenClawChatMessage,
        metadata: ChatMessageMetadata?,
        inputs: ChatRowPassInputs,
        sourcePreviews: [ChatSourcePreview],
        showsActions: Bool) -> some View
    {
        let actionMessage = inputs.actionMessage(for: msg)
        let isUser = msg.role.lowercased() == "user"
        let isOwn = inputs.isOwn(msg)
        #if os(iOS)
        let isAssistant = msg.role.lowercased() == "assistant"
        let session = self.viewModel.currentSessionSnapshot()
        let sourceID = actionMessage.transcriptMessageID
        #endif
        let bubble = self.attachingUserAccessories(to: ChatMessageBubble(
            message: shownMessage,
            liveToolCalls: inputs.tools(for: msg, model: self.viewModel),
            metadata: metadata,
            sourcePreviews: sourcePreviews,
            style: self.style,
            markdownVariant: self.markdownVariant,
            displayOptions: self.displayOptions,
            contextWindowTokens: inputs.contextWindowTokens,
            userMessageExpanded: self.expandedUserMessageIDs.contains(msg.id),
            onToggleUserMessageExpanded: {
                if self.expandedUserMessageIDs.contains(msg.id) {
                    self.expandedUserMessageIDs.remove(msg.id)
                } else {
                    self.expandedUserMessageIDs.insert(msg.id)
                }
            },
            inlineWidgetScope: self.inlineWidgetScope,
            mediaPlaybackAllowed: self.mediaPlaybackAllowed), actionMessage: actionMessage)
        let row = VStack(alignment: isOwn ? .trailing : .leading, spacing: 4) {
            #if os(iOS)
            if inputs.forwarded[msg.presentationID]?.showsSource != false,
               let source = self.viewModel.forwardedSource(for: msg)
            {
                ChatForwardedAttributionLine(
                    source: source,
                    sharingChanges: self.viewModel.forwardedSharingChanges)
            }
            #endif
            ChatReplyAttributionLine(
                line: inputs.replyLines[msg.presentationID],
                open: self.revealReplyOriginal)
            Group {
                #if os(iOS)
                // Streaming revisions invalidate the transcript container. Keep completed
                // iPhone bubbles out of that hot path unless their render inputs changed.
                if bubble.canUseIOSRenderGate {
                    bubble.equatable()
                } else {
                    bubble
                }
                #else
                bubble
                #endif
            }
            .frame(maxWidth: .infinity, alignment: isOwn ? .trailing : .leading)
            #if os(iOS)
            .environment(\.openClawChatForwardedRun, inputs.forwarded[msg.presentationID] != nil)
            .environment(\.imageComment, (isUser || isAssistant) && !self.interactionsDisabled ? ChatImageComment(
                dictation: self.dictationControl,
                send: { [weak viewModel] text, attachment in
                    guard let viewModel, await viewModel.sendImageComment(
                        text,
                        attachment: attachment,
                        replyingTo: sourceID,
                        in: session)
                    else {
                        throw ChatImageComment
                            .Failure(message: viewModel?.errorText ?? String(localized: "Couldn’t send your message."))
                    }
                }) : nil)
            .environment(\.openClawOpenToolSheet) { [source = msg.id, runID = msg.workRunID] items in
                self.selectedWork = .calls(items, source: source, runID: runID)
            }
            #endif
            #if os(iOS)
            if msg.presentationOwnsFooter, !isUser {
                ChatReactionPill(viewModel: self.viewModel, message: msg, alignsWithReply: isAssistant) {
                    self.reactionPicker = ChatReactionPickerRequest(message: actionMessage)
                }
            }
            #else
            if msg.presentationOwnsFooter {
                ChatMessageReactions(viewModel: self.viewModel, message: msg)
            }
            #endif
            if ChatOutboxStatusLabel.isShownUnderMessages, let outboxState = self.viewModel.outboxState(for: msg.id) {
                ChatOutboxStatusLabel(state: outboxState, queueMode: self.viewModel.outboxQueueMode(for: msg.id))
                    .padding(.trailing, 8)
            }
            if msg.presentationOwnsFooter, let speech = self.speech,
               let isPreparing = self.speechChipIsPreparing(speech, messageID: msg.id)
            {
                ChatSpeechStatusChip(isPreparing: isPreparing) { speech.stop() }
            }
            #if os(macOS)
            if self.isDesktopLayout, showsActions, isUser || self.isListenable(msg) {
                HStack(spacing: 12) {
                    let content = ChatMessageActionText(actionMessage)
                    ChatCopyMessageMenuButton(text: content.text)
                        .help("Copy message")
                        .modifier(ChatHoverAction(revealed: self.hoveredMessageID == msg.id))
                    self.replyMessageButton(for: actionMessage, content: content)
                        .modifier(ChatHoverAction(revealed: self.hoveredMessageID == msg.id))
                    self.listenMessageButton(for: content)
                        .modifier(ChatHoverAction(revealed: self.hoveredMessageID == msg.id))
                    self.messageActionsMenu(for: actionMessage)
                        .modifier(ChatHoverAction(revealed: self.hoveredMessageID == msg.id))
                }
                .labelStyle(.iconOnly)
                .buttonStyle(.borderless)
                .font(OpenClawChatTypography.caption)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 8)
                .padding(.bottom, 8)
                .accessibilityElement(children: .contain)
            }
            #endif
        }
        .frame(maxWidth: .infinity, alignment: isOwn ? .trailing : .leading)
        .onHover { hovering in
            if hovering {
                self.hoveredMessageID = msg.id
            } else if self.hoveredMessageID == msg.id {
                self.hoveredMessageID = nil
            }
        }
        #if os(iOS)
        // A user bubble carries its own menu. A held agent reply opens the same menu over its
        // opening lines; a reply with no text lifts as it is.
        if isUser {
            row.modifier(ChatPeerRow(placement: inputs.peers[msg.presentationID]))
        } else if isAssistant {
            ChatMessageMenuSource(source: row.contentShape(Rectangle()), message: actionMessage) {
                ChatDeferredContent { self.messageMenuActions(for: actionMessage) }
            }
        } else {
            row.chatActionContextMenu { ChatDeferredContent { self.messageMenuActions(for: actionMessage) } }
        }
        #else
        row.chatActionContextMenu { ChatDeferredContent { self.messageMenuActions(for: actionMessage) } }
        #endif
    }

    /// User bubbles carry their long-press menu and reactions pill (iOS), so both attach to the
    /// bubble's own shape instead of the row.
    private func attachingUserAccessories(
        to bubble: ChatMessageBubble,
        actionMessage: OpenClawChatMessage) -> ChatMessageBubble
    {
        #if os(iOS)
        let msg = bubble.message
        guard msg.role.lowercased() == "user" else { return bubble }
        var bubble = bubble
        let session = self.viewModel.currentSessionSnapshot()
        bubble.userBubbleAccessories = ChatUserBubbleAccessories(
            message: actionMessage,
            confirmRewind: {
                Task {
                    guard self.viewModel.isCurrentSession(session) else { return }
                    await self.viewModel.rewindToMessage(actionMessage)
                }
            },
            menu: { confirmation in
                AnyView(ChatDeferredContent { self.messageMenuActions(
                    for: actionMessage,
                    rewindConfirmation: confirmation) })
            },
            reactions: {
                guard msg.presentationOwnsFooter else { return nil }
                let pill = ChatReactionPill(viewModel: self.viewModel, message: msg) {
                    self.reactionPicker = ChatReactionPickerRequest(message: actionMessage)
                }
                return pill.content.map { AnyView($0) }
            }, send: ChatUserSendPresentation(message: msg, viewModel: self.viewModel) {
                self.composerFocusRequest += 1
            })
        return bubble
        #else
        return bubble
        #endif
    }

    private func messageActionsMenu(for message: OpenClawChatMessage) -> some View {
        Menu {
            ChatDeferredContent { self.messageMenuActions(for: message) }
        } label: {
            Label("Message Actions", systemImage: "ellipsis")
        }
        .menuIndicator(.hidden)
        .accessibilityIdentifier("chat-message-actions")
    }

    @ViewBuilder
    private func messageMenuActions(
        for message: OpenClawChatMessage,
        rewindConfirmation: Binding<Bool>? = nil) -> some View
    {
        #if os(macOS)
        ChatMessageReactionAction(viewModel: self.viewModel, message: message) {
            self.reactionPicker = ChatReactionPickerRequest(message: message)
        }
        #endif
        let content = ChatMessageActionText(message)
        ChatCopyMessageMenuButton(text: content.text)
        #if os(iOS)
        self.selectTextButton(for: content)
        #endif
        self.replyMessageButton(for: message, content: content)
        self.openFullMessageButton(for: message)
        self.messageSessionActions(for: message, rewindConfirmation: rewindConfirmation)
        self.listenMessageButton(for: content)
        if let outboxState = self.viewModel.outboxState(for: message.id) {
            ChatOutboxMessageActions(viewModel: self.viewModel, messageID: message.id, state: outboxState) {
                self.composerFocusRequest += 1
            }
        }
    }

    @ViewBuilder
    private func listenMessageButton(for message: ChatMessageActionText) -> some View {
        if let speech = self.speech, message.canListen {
            Button {
                speech.toggle(
                    messageID: message.id,
                    text: message.text,
                    playbackAllowed: self.mediaPlaybackAllowed)
            } label: {
                Label(
                    speech.isActive(message.id) ? "Stop Listening" : "Listen",
                    systemImage: speech.isActive(message.id) ? "stop.circle" : "speaker.wave.2")
            }
            .disabled(!speech.isActive(message.id) && !self.mediaPlaybackAllowed())
            .help(speech.isActive(message.id) ? "Stop listening" : "Listen")
        }
    }

    private func isListenable(_ msg: OpenClawChatMessage) -> Bool {
        msg.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "assistant"
            && ChatMessageVisibleText.hasVisibleText(in: msg)
    }

    private typealias TranscriptPresentation = ChatTranscriptPresentation

    private var readerPresentationMessages: [OpenClawChatMessage] {
        let current = self.viewModel.transcriptMessages
        #if os(iOS)
        if let snapshot = self.scroll.pinnedHistory {
            return snapshot.presentation(
                current: current,
                deletionRevision: self.viewModel.readerHistoryDeletionRevision,
                previous: self.projectedHistory.previousMessages(for: self.viewModel))
        }
        #endif
        return current
    }

    #if os(iOS)
    private var hasSideContext: Bool {
        self.viewModel.activeSessionEntry()?.createdSurface == "side-chat" &&
            self.readerPresentationMessages.contains(where: \.isInheritedContext)
    }

    private var hidesSideContext: Bool {
        !self.isSearchPresented && self.expandedContextKey != self.viewModel.sessionKey && self.hasSideContext
    }
    #endif

    private var transcriptPresentation: TranscriptPresentation {
        #if os(iOS)
        let messages = self.hidesSideContext
            ? self.readerPresentationMessages.filter { !$0.isInheritedContext }
            : self.readerPresentationMessages
        #else
        let messages = self.readerPresentationMessages
        #endif
        let base: [OpenClawChatMessage]
        if self.style == .onboarding {
            guard let first = messages.first else { return TranscriptPresentation(rows: [], metadata: [:]) }
            base = first.role.lowercased() == "user" ? Array(messages.dropFirst()) : messages
        } else {
            base = messages
        }
        #if os(iOS)
        let shown = self.viewModel.messageQueue.transcript(base)
        #else
        let shown = base
        #endif
        let inputs = TranscriptPresentation.Inputs(
            shown,
            model: self.viewModel,
            displayOptions: self.displayOptions,
            searchActive: self.isSearchPresented,
            collapsesWork: self.collapsesCompletedWork,
            streamingTextRunID: self.hasVisibleStreamingAssistantText ? self.viewModel.streamingAssistantRunID : nil)
        #if os(iOS)
        return self.projectedHistory.project(inputs)
        #else
        return inputs.project()
        #endif
    }

    private var latestVisibleTurnStartID: UUID? {
        self.transcriptPresentation.rows.last(where: \.startsTurn)?.id
    }

    private var isFollowingTurn: Bool {
        if case .turn = self.scroll.followTarget {
            return true
        }
        return false
    }

    #if os(iOS)
    /// The reply ahead ended and the next queued message left the strip: it arrives in the transcript the way a
    /// sent message does (`ChatReadingPosition.turnSent`), unless the reader is elsewhere in the history.
    private func queuedMessageJoinedTranscript(previous: [UUID], held: [UUID]) {
        let left = Set(previous).subtracting(held).filter { self.viewModel.outboxState(for: $0)?.isFailed != true }
        guard !left.isEmpty, self.hasPerformedInitialScroll, self.searchMessageID == nil,
              self.scroll.pinnedHistory == nil, self.scroll.isAtLiveEdge,
              let joined = self.viewModel.transcriptMessages.last(where: { left.contains($0.id) })
        else { return }
        self.scroll.readingPosition.turnSent(
            joined.presentationID,
            rest: .aboveComposer(reserve: ChatReadingPosition.replyRoom),
            follows: self.isKeyboardVisible,
            travels: false)
    }
    #endif

    private var jumpToLatestButton: some View {
        Button {
            self.isSearchPresented = false
            self.searchMessageID = nil
            self.scroll.followTarget = .latest
            self.scroll.hasNewerContentBelow = false
            #if os(iOS)
            self.scroll.releaseHistory()
            self.scroll.isUserScrolling = false
            self.scroll.readingPosition.jumpToLatest()
            #else
            self.moveScrollPosition(to: self.scrollerBottomID)
            #endif
        } label: {
            ChatJumpToLatestLabel()
        }
        .buttonStyle(.plain)
        .foregroundStyle(OpenClawChatTheme.assistantText)
        .modifier(ChatJumpToLatestGlass())
        .accessibilityLabel("Jump to latest reply")
    }

    @ViewBuilder
    private func messageListOverlay(hasVisibleContent: Bool) -> some View {
        if !hasVisibleContent, self.visibleEmptyAssistantIntro == nil {
            if !self.viewModel.isLoading, let error = self.activeErrorText {
                if let notice = self.firstConnectionNotice, chatErrorIsDisconnected(error) {
                    notice.card
                        .padding(.horizontal, 24)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let failure = self.loadFailure(showing: error) {
                    let presentation = chatLoadFailurePresentation(for: failure.reason)
                    ChatNoticeCard(
                        systemImage: presentation.systemImage,
                        title: presentation.title,
                        message: presentation.message,
                        actionTitle: String(localized: "Try again"),
                        action: { self.viewModel.refresh() })
                        .padding(.horizontal, 24)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    let presentation = chatErrorPresentation(for: error)
                    ChatNoticeCard(
                        systemImage: presentation.systemImage,
                        title: presentation.title,
                        message: presentation.message,
                        actionTitle: "Refresh",
                        action: { self.viewModel.refresh() })
                        .padding(.horizontal, 24)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            } else if let identity = self.draftIdentity {
                GeometryReader { geometry in
                    let available = min(self.draftHeightBeforeSheet ?? geometry.size.height, geometry.size.height)
                    // Balance the focal point against the composer in the actual transcript viewport.
                    identity.position(x: geometry.size.width / 2, y: available * (available < 250 ? 0.5 : 0.4))
                        .onChange(of: self.projectSheet != nil) { _, presented in
                            self.draftHeightBeforeSheet = presented ? geometry.size.height : nil
                        }
                        .onDisappear { self.draftHeightBeforeSheet = nil }
                }
            } else if !self.viewModel.isLoading, self.showsEmptyStateNotice, self.showsEmptyState {
                ChatNoticeCard(
                    systemImage: "bubble.left.and.bubble.right.fill",
                    title: self.emptyStateTitle,
                    message: self.emptyStateMessage,
                    actionTitle: nil,
                    action: nil)
                    .padding(.horizontal, 24)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }

    /// On iPhone, the failed history read the empty chat is showing, if `error` is still its text; any other
    /// error (a model's sign-in, say) keeps its own card.
    private func loadFailure(showing error: String) -> ChatLoadFailure? {
        #if os(iOS)
        guard let failure = self.viewModel.chatLoadFailure, failure.errorText == error else { return nil }
        return failure
        #else
        return nil
        #endif
    }

    private var activeErrorText: String? {
        #if os(iOS)
        // A model that needs a sign-in is the status strip's, above the composer, not the chat's error.
        let activeError = self.viewModel.errorText
        #else
        let showsContextualSignIn = self.showsComposer && self.isDesktopLayout && self.composerChrome == .clean
        let activeError = showsContextualSignIn
            ? self.viewModel.errorText
            : self.viewModel.composerModelAvailabilityMessage ?? self.viewModel.errorText
        #endif
        guard let error = ChatPayloadDecoding.trimmedNonEmptyString(activeError),
              self.showsDisconnectNotice || !chatErrorIsDisconnected(error)
        else { return nil }
        return error
    }

    /// Where an app shows toasts (the iPhone), a failure is a toast and a model's standing sign-in problem
    /// is in the status strip with Sign in, so the transcript has no banner.
    private var bannerText: String? {
        guard self.toastPresenter != nil else { return self.activeErrorText }
        #if os(iOS)
        return nil
        #else
        let showsContextualSignIn = self.showsComposer && self.isDesktopLayout && self.composerChrome == .clean
        return showsContextualSignIn ? nil : self.viewModel.composerModelAvailabilityMessage
        #endif
    }

    private func postErrorToast(_ errorText: String?, transcriptHasContent: Bool) {
        guard let presenter = self.toastPresenter,
              let text = chatErrorToastText(errorText, transcriptHasContent: transcriptHasContent)
        else { return }
        presenter.post(.failure(text, retry: self.viewModel.catchUpRetry(for: errorText)))
        // Cleared so the same failure posts again next time.
        self.viewModel.errorText = nil
    }

    private var hasVisibleStreamingAssistantText: Bool {
        self.visibleStreamingAssistantContent != .empty
    }

    private var visibleStreamingAssistantContent: AssistantTextParser.Visibility {
        guard let text = self.viewModel.liveAssistantTextShape else { return .empty }
        let visibility = AssistantTextParser.visibility(in: text)
        return visibility == .thinking && !self.displayOptions.contains(.reasoning) ? .empty : visibility
    }

    private var showsWorkingIndicator: Bool {
        self.viewModel.hasBlockingRunActivity &&
            (!self.hasVisibleStreamingAssistantText || self.viewModel.liveUsageRunID != nil)
    }

    #if !os(iOS)
    private var turnRecapObservation: ChatTurnRecapObservation {
        let row = self.viewModel.currentSessionEntry().map(ChatTurnRecapSessionRow.init)
        return ChatTurnRecapObservation(
            sessionKey: self.viewModel.sessionKey,
            indicatorVisible: self.showsWorkingIndicator,
            row: row)
    }

    private func updateTurnRecap(_ observation: ChatTurnRecapObservation) {
        var resolver = self.turnRecapResolver
        let recap = resolver.resolve(
            sessionKey: observation.sessionKey,
            indicatorVisible: observation.indicatorVisible,
            row: observation.row)
        self.turnRecapResolver = resolver
        self.turnRecap = recap
        self.turnRecapSessionKey = recap == nil ? nil : observation.sessionKey
    }
    #endif

    private var hasVisibleTransientContent: Bool {
        self.viewModel.hasBlockingRunActivity ||
            (self.displayOptions.contains(.toolActivity) && !self.viewModel.pendingToolCalls.isEmpty) ||
            self.hasVisibleStreamingAssistantText ||
            !self.viewModel.visibleQuestionCards.isEmpty
    }

    private func messageListNoticeBanner(error: String) -> some View {
        let presentation = chatErrorPresentation(for: error)
        return ChatNoticeBanner(
            systemImage: presentation.systemImage,
            title: presentation.title,
            message: error,
            tint: presentation.tint,
            dismiss: { self.viewModel.errorText = nil },
            refresh: { self.viewModel.refresh() })
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
    }

    /// A new chat has no transcript to wait for, so it never shows a loading state.
    private func showsCleanLoadingPlaceholder(hasVisibleContent: Bool) -> Bool {
        self.composerChrome == .clean &&
            self.viewModel.isLoading &&
            !self.viewModel.isNewChatDraft &&
            self.visibleEmptyAssistantIntro == nil &&
            self.activeErrorText == nil &&
            !hasVisibleContent
    }

    private var visibleEmptyAssistantIntro: String? {
        guard self.composerChrome == .clean,
              self.showsEmptyState,
              !self.viewModel.isLoading,
              self.activeErrorText == nil,
              self.isComposerEnabled
        else {
            return nil
        }
        return ChatPayloadDecoding.trimmedNonEmptyString(self.emptyAssistantIntro)
    }

    private var showsEmptyState: Bool {
        self.viewModel.messages.isEmpty &&
            !self.hasVisibleStreamingAssistantText &&
            !self.viewModel.hasBlockingRunActivity &&
            self.viewModel.pendingToolCalls.isEmpty
    }

    private var emptyStateTitle: String {
        #if os(macOS)
        "Start a Conversation"
        #else
        "Chat"
        #endif
    }

    private var emptyStateMessage: String {
        #if os(macOS)
        "Message your agent to get started.\nReturn sends • Shift-Return adds a line break • / shows commands."
        #else
        "Type a message below to start."
        #endif
    }
}

extension OpenClawChatView {
    private func restoreInitialScrollPosition() {
        if self.showsComposer, chatReaderInitialRestorePolicy() == .latestTurn,
           let latestTurnStartID = self.latestVisibleTurnStartID
        {
            self.scroll.followTarget = nil
            self.scroll.hasNewerContentBelow = chatReaderHasNewerContent(
                after: latestTurnStartID,
                visibleIDs: self.transcriptPresentation.rows.map(\.id),
                hasTransientContent: self.hasVisibleTransientContent)
            #if !os(iOS)
            self.moveScrollPosition(to: latestTurnStartID, anchor: Layout.newTurnAnchor)
            #endif
        } else {
            // iOS: the reading position pins the bottom once the first page lays out.
            self.scroll.followTarget = .latest
            self.scroll.hasNewerContentBelow = false
            #if !os(iOS)
            self.moveScrollPosition(to: self.scrollerBottomID)
            #endif
        }
    }

    private func handleTimelineChange(rows: @autoclosure () -> [ChatTranscriptRow]) {
        guard self.hasPerformedInitialScroll else {
            // A chat's cached or live rows paint while the rest of its load (sessions, models,
            // health) is still running. Hold them at the initial position instead of the top;
            // the load's completion still settles it.
            #if !os(iOS)
            if !self.viewModel.messages.isEmpty { self.restoreInitialScrollPosition() }
            #endif
            return
        }
        // A search result is an explicit reading position. Incoming replies
        // must not pull the reader away until they leave Find.
        guard self.searchMessageID == nil else { return }
        if self.viewModel.messages.isEmpty,
           !self.viewModel.hasBlockingRunActivity,
           self.viewModel.pendingToolCalls.isEmpty,
           !self.viewModel.hasStreamingAssistantText
        {
            self.lastTurnStartID = nil
            self.scroll.followTarget = .latest
            self.scroll.hasNewerContentBelow = false
            #if os(iOS)
            self.scroll.releaseHistory()
            #else
            self.moveScrollPosition(to: self.scrollerBottomID)
            #endif
            return
        }
        let transcriptRows = rows()
        let rowIDs = transcriptRows.lazy.map(\.id)
        switch chatReaderUserTransition(
            previousID: self.lastTurnStartID,
            visibleIDs: rowIDs,
            startsTurn: { transcriptRows[$0].startsTurn })
        {
        case let .removed(latestRemainingID):
            self.scrollCommand.cancel(targetID: self.lastTurnStartID)
            if case let .turn(messageID) = self.scroll.followTarget,
               messageID == self.lastTurnStartID || !rowIDs.indices.reversed().contains(where: {
                   rowIDs[$0] == messageID && transcriptRows[$0].startsTurn
               })
            {
                self.scroll.followTarget = nil
                self.scroll.hasNewerContentBelow = false
            }
            self.lastTurnStartID = latestRemainingID
            return
        case let .added(latestTurnStartID):
            self.lastTurnStartID = latestTurnStartID
            #if !os(iOS)
            if self.showsComposer {
                self.scroll.hasNewerContentBelow = false
                self.scroll.followTarget = .turn(latestTurnStartID)
                self.moveScrollPosition(to: latestTurnStartID, anchor: Layout.newTurnAnchor)
                return
            }
            self.scroll.followTarget = .latest
            #endif
        case .unchanged:
            break
        }

        switch self.scroll.followTarget {
        case .latest:
            self.scroll.hasNewerContentBelow = false
            #if !os(iOS)
            self.moveScrollPosition(to: self.scrollerBottomID)
            #endif
        case let .turn(messageID):
            // Reader policy stays on this turn after the one-shot scroll command completes. Reissuing
            // that target for every streaming delta can loop SwiftUI layout and starve interaction.
            if messageID == self.lastTurnStartID, transcriptRows.last?.id != messageID {
                self.scroll.hasNewerContentBelow = true
                return
            }
            self.scroll.hasNewerContentBelow = chatReaderHasNewerContent(
                after: messageID,
                visibleIDs: rowIDs,
                hasTransientContent: self.hasVisibleTransientContent)
        case nil:
            self.scroll.hasNewerContentBelow = true
        }
    }

    private func moveScrollPosition(
        to id: UUID,
        anchor: UnitPoint = .bottom)
    {
        // Explicit initial/jump/new-user-turn navigation must realize a recycled target.
        // Streaming does not enqueue commands; the follow anchor owns continuous following.
        self.scrollCommand.enqueue(
            to: id,
            anchor: anchor,
            sessionTarget: self.viewModel.currentSessionTarget)
    }

    #if os(iOS)
    private struct OpenedMessage: Equatable {
        let id: String
        let session: OpenClawChatSessionTarget
    }

    private var openedMessage: OpenedMessage? {
        guard self.hasPerformedInitialScroll, !self.viewModel.isLoading,
              let id = self.viewModel.openedMessageID else { return nil }
        return OpenedMessage(id: id, session: self.viewModel.currentSessionTarget)
    }

    private func revealOpenedMessage() async {
        guard let opened = self.openedMessage else { return }
        let followTarget = self.scroll.followTarget
        let messageID = await self.viewModel.loadHistory(through: opened.id)
        guard !Task.isCancelled, self.openedMessage == opened else { return }
        self.viewModel.openedMessage = nil
        guard let messageID, self.scroll.followTarget == followTarget else { return }
        if self.viewModel.messages.contains(where: { $0.id == messageID && $0.isInheritedContext }) {
            self.expandedContextKey = self.viewModel.sessionKey
        }
        self.expandedUserMessageIDs.insert(messageID)
        self.revealReplyOriginal(messageID)
    }
    #endif

    /// A reply line's original: shown under the header, and the reader stops following the end.
    private func revealReplyOriginal(_ messageID: UUID) {
        let rowID = ChatReplyAttribution.displayedRow(for: messageID, in: self.transcriptPresentation.rows)
        guard !self.scroll.revealReplyOriginal(rowID, in: self.viewModel.currentSessionTarget) else { return }
        self.moveScrollPosition(to: rowID, anchor: .top)
    }

    #if !os(iOS)
    private func revealSearchMessage(_ messageID: UUID) {
        self.scroll.followTarget = nil
        self.scroll.hasNewerContentBelow = true
        self.expandedUserMessageIDs.insert(messageID)
        self.moveScrollPosition(to: messageID, anchor: .top)
    }
    #endif

    #if os(iOS)
    private func focusSelectedExcerpt() {
        guard self.focusAfterTextSelection else { return }
        self.focusAfterTextSelection = false
        self.composerFocusRequest += 1
    }

    private func excerptAction(for message: OpenClawChatMessage) -> ((String, ChatExcerptDestination) -> Void)? {
        guard self.showsComposer, self.isComposerEnabled, !self.interactionsDisabled,
              !self.viewModel.usesSuggestionComposer else { return nil }
        return { excerpt, destination in
            var target = OpenClawChatReplyTarget(
                messageID: message.id,
                excerpt: excerpt,
                senderLabel: self.viewModel.replySenderLabel(for: message, assistantName: self.assistantName))
            if destination != .newChat { target.avatar = ChatReplyAvatarSource(message) }
            if destination == .newChat, !self.viewModel.startNewChatDraft() { return }
            self.selectedText = nil
            self.viewModel.replyTarget = target
            self.focusAfterTextSelection = true
        }
    }

    @ViewBuilder
    private func selectTextButton(for message: ChatMessageActionText) -> some View {
        if !message.text.isEmpty {
            Button {
                self.selectedText = message
            } label: {
                chatActionLabel(Text("Select Text"), systemImage: "text.cursor")
            }
        }
    }
    #endif

    @ViewBuilder
    private func openFullMessageButton(for message: OpenClawChatMessage) -> some View {
        let role = message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if role == "assistant",
           message.isTruncated,
           let messageID = message.transcriptMessageID?.trimmingCharacters(in: .whitespacesAndNewlines),
           !messageID.isEmpty
        {
            Button {
                self.fullMessageRequest = ChatFullMessageReaderRequest(
                    viewModel: self.viewModel,
                    messageID: messageID)
            } label: {
                chatActionLabel(Text("Open Full Message"), systemImage: "doc.text.magnifyingglass")
            }
        }
    }

    @ViewBuilder
    private func messageSessionActions(
        for message: OpenClawChatMessage,
        rewindConfirmation: Binding<Bool>?) -> some View
    {
        let role = message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if self.showsComposer, role == "user",
           message.transcriptMessageID?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        {
            Button {
                #if os(iOS)
                rewindConfirmation?.wrappedValue = true
                #else
                Task { await self.viewModel.rewindToMessage(message) }
                #endif
            } label: {
                chatActionLabel(Text("Rewind to Here"), systemImage: "arrow.uturn.backward")
            }
            .disabled(!self.viewModel.canPerformMessageSessionAction)

            Button {
                Task { await self.viewModel.forkAtMessage(message) }
            } label: {
                chatActionLabel(Text("Fork from Here"), systemImage: "arrow.triangle.branch")
            }
            .disabled(!self.viewModel.canPerformMessageSessionAction)
        }
    }

    @ViewBuilder
    private func replyMessageButton(
        for message: OpenClawChatMessage,
        content: ChatMessageActionText) -> some View
    {
        if self.showsComposer, content.canReply {
            Button {
                self.viewModel.setReplyTarget(message, assistantName: self.assistantName)
                #if os(iOS)
                self.composerFocusRequest += 1
                #endif
            } label: {
                chatActionLabel(Text(String(localized: "Reply")), systemImage: "arrowshape.turn.up.left")
            }
        }
    }

    /// Measure the detail pane, not the screen: a visible sidebar and window resizing
    /// change the space available to chat independently of device orientation.
    private var columnLayout: ChatColumnLayout {
        ChatColumnLayout(paneWidth: self.contentWidth)
    }
}
