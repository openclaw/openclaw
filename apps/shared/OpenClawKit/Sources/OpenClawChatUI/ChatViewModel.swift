#if os(iOS)
import Combine
#endif
import Foundation
import Observation
import OpenClawKit
import OpenClawProtocol
import OSLog

// Module-internal: ChatViewModel extension files share this logger.
let chatUILogger = Logger(subsystem: "ai.openclaw", category: "OpenClawChatUI")

@MainActor
@Observable
public final class OpenClawChatViewModel {
    @ObservationIgnored var cachedLiveReply: (id: UUID?, text: String?)?
    public internal(set) var messages: [OpenClawChatMessage] = [] {
        didSet {
            self.narratedTranscript = nil
            self.olderHistorySourceCounts = nil
            self.cachedLiveReply = nil
            self.sourcePreviewState.update(self.messages)
        }
    }

    #if os(iOS)
    var resolvedFailureRunID: String?
    let inlineVideos = ChatInlineVideos()
    let forwardedSharingChanges = PassthroughSubject<String?, Never>()
    @ObservationIgnored let sessionChanges = PassthroughSubject<String, Never>()
    var settledSends: [String: ChatSettledSend] = [:]
    var resendingRuns: Set<String> = []
    final class PendingRewind {
        var inFlight = 0
        var historyRevision: String?
        var revisions: Set<String> = []
    }

    @ObservationIgnored var pendingRewind: PendingRewind?
    @ObservationIgnored var appliedRewindRevision: String?
    #endif
    let sourcePreviewState = ChatSourcePreviewState()
    var reactionState = ChatMessageReactionState()
    public let statusStrip = OpenClawChatStatusStrip()

    public var input: String = "" {
        didSet {
            guard !self.input.utf8.elementsEqual(oldValue.utf8) else { return }
            if !self.sessionPresence.mentionPicks.isEmpty, !self.input.utf8.starts(with: oldValue.utf8) {
                self.sessionPresence.mentionPicks = []
            }
            self.noteComposerInputChanged()
        }
    }

    var newChatDraft: NewChatDraft?
    var startedChatTitle: (key: String, title: String)?
    /// Host preference for follow-ups. Explicit per-message choices take precedence.
    /// Nil preserves the Gateway default.
    public var defaultFollowUpMode: OpenClawChatQueueMode?
    public var agentPresentation: (@MainActor (String) -> (name: String?, image: OpenClawPlatformImage?)?)?
    public var openNewChat: (@MainActor () -> Void)?
    public var onCurrentSessionArchived: (@MainActor () -> Void)?
    @ObservationIgnored var openingNewChatMessage = ""

    public internal(set) var replyTarget: OpenClawChatReplyTarget?
    public let webConversation: OpenClawWebConversation?
    var isApplyingWebSession = false
    @ObservationIgnored
    var inputHistoriesBySession: [String: ChatInputHistory] = [:]
    /// Drafts for a model without a durable draft store; see `ChatViewModel+ComposerDrafts.swift`.
    /// The staging guard prevents session switches while attachments are being prepared.
    @ObservationIgnored
    var draftsBySession: [String: String] = [:]
    @ObservationIgnored
    var savedReplyTargetsBySession: [String: OpenClawChatReplyTarget] = [:]
    @ObservationIgnored
    var composerRevisionsBySession: [String: UInt64] = [:]
    @ObservationIgnored
    var savedDraftRevisionsBySession: [String: UInt64] = [:]
    @ObservationIgnored
    var isApplyingRecalledInput = false
    public internal(set) var thinkingLevel: String
    /// User intent stays stable while `thinkingLevel` follows the selected model's advertised levels.
    var preferredThinkingLevel: String
    public internal(set) var thinkingLevelOptions: [OpenClawChatThinkingLevelOption]
    public internal(set) var showsThinkingPicker = false
    public internal(set) var preferredVerboseLevel: String
    var prefersExplicitVerboseLevel: Bool
    private var requestedModelSelectionID: String = "__default__"

    public private(set) var modelSelectionID: String {
        get { self.projectedModelSelectionID(self.requestedModelSelectionID) }
        set { self.requestedModelSelectionID = newValue }
    }

    public internal(set) var modelChoices: [OpenClawChatModelChoice] = []
    var modelAvailabilityIsSessionScoped = false
    var modelSelectionPolicy: OpenClawChatModelSelectionPolicy?
    var modelCatalogInvalidated = false
    #if os(iOS)
    var refreshingConfirmedModel = false
    var isAwaitingModelCatalog = false
    var historyModelMetadataGeneration: UInt64?
    #endif
    var hasReceivedModelCatalog = false
    var modelCatalogIssue: ChatModelCatalogIssue?
    /// The last effort, speed or model change that could not be saved, for the app's toast.
    public internal(set) var settingsChangeFailure: ChatSettingsChangeFailure?
    var modelCatalogCacheScopeOverride: String?
    var agentCatalog: OpenClawChatAgentsListResponse?
    var isLoadingAgents = false
    var agentsErrorText: String?
    @ObservationIgnored
    var hasRequestedAgents = false
    @ObservationIgnored
    var agentCatalogGeneration: UInt64 = 0
    @ObservationIgnored
    var nextModelCatalogRequestID: UInt64 = 0
    @ObservationIgnored
    var presentationModelCatalogRequest: (session: SessionSnapshot, requestID: UInt64, task: Task<Void, Never>)?
    var modelPickerFavorites: [String]
    @ObservationIgnored
    var modelFavoritesAgentID: String??
    @ObservationIgnored
    var modelFavoritesAreShared = false
    @ObservationIgnored
    var modelFavoritesRevision: UInt64 = 0
    @ObservationIgnored
    var modelFavoriteWrites = 0
    @ObservationIgnored
    var modelFavoriteWrite: Task<Void, Never>?
    var modelPickerRecents: [String]
    public internal(set) var slashCommands: [OpenClawChatCommandChoice] = []
    public internal(set) var isLoadingSlashCommands = false
    public internal(set) var slashCommandsErrorText: String?
    public internal(set) var hasLoadedSlashCommands = false
    @ObservationIgnored
    var slashFilterCache: SlashFilterCache?

    private struct DeferredDeliveryIdentity {
        let activeAgentID: String?
        let sessionRoutingContract: String?
    }

    public internal(set) var isLoading = false
    public internal(set) var isSending = false
    public internal(set) var isSendingAttachmentDraft = false
    public internal(set) var isSubmittingDraft = false
    /// The user message shown at the Send tap while its send is still checked, prepared and saved.
    var optimisticSendMessageID: UUID?
    /// That message takes the outbox route offline or behind another reply (`prepareLiveRoute`), so it shows in
    /// the queue from the tap.
    var optimisticSendWaitsForReply = false
    var optimisticSendQueueMode: OpenClawChatQueueMode?
    /// Sends the Gateway reported holding for a later turn on the last outbox confirmation read.
    var gatewayHeldInputRunIDs = Set<String>()
    /// Held sends the Gateway already withdrew while the outbox still has to record it.
    var withdrawnQueuedCommandIDs = Set<String>()
    /// Outbox commands whose `chat.send` has started. Before that a send may still be uploading its attachments.
    var outboxDispatchedCommandIDs = Set<String>()
    /// Attachments and preparing tiles that send took. They stay in `attachments`, `preparingAttachments`
    /// and the stored draft, hidden from the composer, until the send takes them or gives them back.
    var heldAttachmentIDs: Set<UUID> = []
    private var deferredExternalSessionKey: String?
    private var deferredDeliveryIdentity: DeferredDeliveryIdentity?
    @ObservationIgnored
    var isCreatingSession = false
    var attachmentStagingCount = 0
    /// iPhone: one tile per picked item, shown until its attachment is staged or the tile is removed.
    public internal(set) var preparingAttachments: [OpenClawPreparingAttachment] = []
    struct UnsentStop {
        let transport: any OpenClawChatTransport
        let sessionKey: String
        let runID: String
        let abortKey: String
    }

    @ObservationIgnored private(set) var unsentStops: [UnsentStop] = []
    private var abortingSessions: Set<String> = []
    private var currentAbortKey: String {
        self.composerSessionKey(for: self.sessionKey)
    }

    public var isAborting: Bool {
        !self.abortingSessions.isEmpty && self.abortingSessions.contains(self.currentAbortKey)
    }

    public var errorText: String?
    /// The last failed history read, while `errorText` still shows its text.
    var chatLoadFailure: ChatLoadFailure?
    @ObservationIgnored var chatLoadRecovery: UUID?
    @ObservationIgnored var chatLoadRecoveryDelay: Duration = .seconds(10)
    public var hasChatLoadFailure: Bool {
        self.errorText != nil && self.chatLoadFailure?.errorText == self.errorText
    }

    @ObservationIgnored var liveUpdatesError: (any Error)?
    public var attachments: [OpenClawPendingAttachment] = [] {
        didSet { self.composerAttachmentsChanged(from: oldValue) }
    }

    public internal(set) var healthOK: Bool = false
    /// Set while the session behind this chat does not exist yet; its first send creates it.
    var sessionOpener: (key: String, open: OpenClawChatSessionOpener)?
    /// Bumped after every successful group-catalog mutation so views keyed on it
    /// refetch; catalog-only changes (e.g. creating an empty group) alter no
    /// session rows and would otherwise stay stale until reconnect.
    public internal(set) var sessionGroupsRevision = 0
    public internal(set) var sessionAccessRevision: UInt64 = 0

    #if os(iOS)
    private struct MediaAccess: Equatable {
        let session: SessionSnapshot
        let key: String
        let sessionID: String
        let lifecycle: String?
        let revision: UInt64
        let role: SessionSharingRole
    }

    private var confirmedMediaAccess: MediaAccess?

    private func mediaAccess(for row: OpenClawChatSessionEntry) -> MediaAccess? {
        guard row.invitedAccess == nil, let role = row.sharingRole, role == .owner || role == .admin,
              let id = row.sessionId, !id.isEmpty else { return nil }
        return MediaAccess(
            session: self.currentSessionSnapshot(),
            key: row.key,
            sessionID: id,
            lifecycle: row.lifecycleRevision,
            revision: self.sessionAccessRevision,
            role: role)
    }

    func confirmMediaAccess(from rows: [OpenClawChatSessionEntry]) {
        guard let row = self.currentSessionEntry(),
              let fresh = rows.first(where: { $0.key == row.key && $0.agentId == row.agentId }) else { return }
        self.confirmedMediaAccess = self.mediaAccess(for: fresh)
    }

    public var allowsSavedSessionMedia: Bool {
        guard let confirmedMediaAccess, let row = self.currentSessionEntry(),
              self.sessionId == nil || self.sessionId == confirmedMediaAccess.sessionID else { return false }
        return self.mediaAccess(for: row) == confirmedMediaAccess
    }

    public func refreshUnlistedMediaSession() async {
        guard self.currentSessionEntry() == nil, self.openChatRowKey != nil else { return }
        await self.fetchSessions(limit: 50, sessionSnapshot: self.currentSessionSnapshot(), openChatOnly: true)
    }
    #endif

    public internal(set) var sessionBranches: [OpenClawChatSessionBranch] = []
    public internal(set) var isLoadingSessionBranches = false
    @ObservationIgnored
    var sessionBranchesRefreshGeneration: UInt64 = 0
    var sessionBranchSwitchActivity: SessionBranchSwitchActivity?
    @ObservationIgnored
    var nextSessionBranchSwitchGeneration: UInt64 = 0

    public private(set) var pendingRunCount: Int = 0
    public internal(set) var questionCards: [OpenClawQuestionCardModel] = []
    var questionAttentionOwnerID = UUID()
    public internal(set) var isQuestionAuthorityRetired = false
    var questionRefreshGeneration: UInt64 = 0
    var questionStateRevision: UInt64 = 0
    var questionExpiryTasks: [String: Task<Void, Never>] = [:]
    var questionExpiryDeadlines: [String: Date] = [:]
    var questionRefreshRetryTask: Task<Void, Never>?
    var questionRefreshRetryDelaysMs: [Int64] = [1000, 2000, 4000]
    var hasActiveSessionRunWithoutChatSnapshot = false
    var activeSessionRunIDs: [String] = []
    @ObservationIgnored var liveRunStateStorage: [String: ChatLiveRunState] = [:]
    /// Runs stopped without output this client saw; their lifecycle stop says whether they had started.
    @ObservationIgnored var unconfirmedStopRunIDs = Set<String>()
    /// Runs whose settled tool steps stay until history records their calls.
    @ObservationIgnored var stoppedToolRunIDs = Set<String>()
    var narration = ChatNarration() {
        didSet { self.narratedTranscript = nil }
    }

    @ObservationIgnored private var narratedTranscript: [OpenClawChatMessage]?

    var transcriptMessages: [OpenClawChatMessage] {
        let messages = self.messages
        let narration = self.narration
        guard !narration.isEmpty else { return messages }
        if let narratedTranscript { return narratedTranscript }
        let transcript = narration.projecting(messages)
        self.narratedTranscript = transcript
        return transcript
    }

    @ObservationIgnored var cliAssistantStream: (runID: String, text: String, sealedPrefix: String)?
    public internal(set) var progressCard: ProgressCard?
    /// The current chat's PRs as the Gateway last pushed them, with the key they belong to.
    var sessionPullRequests: (key: String, snapshot: OpenClawSessionPullRequestSnapshot)?
    var activityChildren = ChatActivityChildren()
    var goalActivity = ChatGoalActivity()
    let sessionPresence = ChatSessionPresence()
    let displayProfileID: @MainActor () -> String?
    public var pullRequestCacheCredentialBinding: (@MainActor () -> String?)?
    @ObservationIgnored var pullRequestWatch = ChatPullRequestWatch()
    var progressCardStoreAvailable: Bool?
    var progressCardRefreshAvailable = false
    var progressCardRefreshPending = false
    @ObservationIgnored
    var progressCardRefreshTask: Task<Void, Never>?
    var progressCardRefreshIntent: (key: String, baseline: Int, accepted: Bool)?
    @ObservationIgnored
    var progressCardGeneration: UInt64 = 0
    @ObservationIgnored
    var preparedProgressCardTarget: (session: SessionSnapshot, generation: UInt64, target: OpenClawChatSessionTarget)?
    @ObservationIgnored
    var loadedProgressCardTarget: (generation: UInt64, pendingRuns: Set<String>, target: OpenClawChatSessionTarget)?
    @ObservationIgnored
    var lastIssuedProgressCardRequestID: UInt64 = 0
    @ObservationIgnored
    var legacyProgressCardRevision = 0

    public private(set) var sessionKey: String {
        didSet {
            syncContextUsageFraction()
            syncActiveSessionMetadata()
            if self.openedMessage?.sessionKey != self.sessionKey { self.openedMessage = nil }
        }
    }

    public internal(set) var sessionId: String?
    public var currentSessionTarget: OpenClawChatSessionTarget {
        OpenClawChatSessionTarget(
            sessionKey: self.sessionKey,
            agentID: OpenClawChatSessionKey.agentID(from: self.sessionKey) == nil
                ? self.explicitSessionAgentID ?? self.activeAgentId : nil)
    }

    var fullMessageHistoryRevision = UUID()
    var fullMessageRevisions: [String: UUID] = [:]
    @ObservationIgnored private var cachedFullMessages: [String: (revision: UUID, message: OpenClawChatMessage)] = [:]
    @ObservationIgnored private var cachedFullMessageOrder: [String] = []
    private static let maxCachedFullMessages = 32

    func fullMessageRevision(for messageID: String) -> UUID {
        self.fullMessageRevisions[messageID] ?? self.fullMessageHistoryRevision
    }

    func cachedFullMessage(for messageID: String) -> OpenClawChatMessage? {
        guard let cached = self.cachedFullMessages[messageID],
              cached.revision == self.fullMessageRevision(for: messageID)
        else { return nil }
        return cached.message
    }

    func storeCachedFullMessage(_ message: OpenClawChatMessage, for messageID: String, expectedRevision: UUID) {
        guard self.fullMessageRevision(for: messageID) == expectedRevision else { return }
        if self.cachedFullMessages[messageID] == nil {
            self.cachedFullMessageOrder.append(messageID)
            if self.cachedFullMessageOrder.count > Self.maxCachedFullMessages {
                let evicted = self.cachedFullMessageOrder.removeFirst()
                self.cachedFullMessages.removeValue(forKey: evicted)
            }
        }
        self.cachedFullMessages[messageID] = (expectedRevision, message)
    }

    func invalidateCachedFullMessage(for messageID: String) {
        self.cachedFullMessages.removeValue(forKey: messageID)
        self.cachedFullMessageOrder.removeAll { $0 == messageID }
    }

    func clearCachedFullMessages() {
        self.cachedFullMessages.removeAll()
        self.cachedFullMessageOrder.removeAll()
    }

    var readerHistoryDeletionRevision: UInt64 = 0

    public private(set) var streamingAssistantText: String?
    private(set) var streamingAssistantRunID: String?
    @ObservationIgnored private(set) var streamingPriorMessageIDs = Set<UUID>()
    @ObservationIgnored var streamingRetiredFinalIDs = Set<UUID>()
    @ObservationIgnored var streamingRetiredSource: (finalID: UUID, raw: String, displayed: String?)?
    var shownReply: OpenClawChatMessage?
    /// What the Gateway says the selected run is doing before its first output.
    @ObservationIgnored var runStartup: ChatRunStartup? {
        didSet {
            let presentation: RunStartupPresentation? = self.runStartup.flatMap { startup in
                switch startup.state {
                case let .status(text, _): .status(runID: startup.runID, text: text)
                case .activity: .activity(runID: startup.runID)
                case .answering: nil
                }
            }
            if self.runStartupPresentation != presentation {
                self.runStartupPresentation = presentation
            }
        }
    }

    private enum RunStartupPresentation: Equatable {
        case status(runID: String, text: String)
        case activity(runID: String)
    }

    private var runStartupPresentation: RunStartupPresentation?

    var runStartupStatus: String? {
        guard case let .status(runID, text) = self.runStartupPresentation,
              runID == self.liveUsageRunID else { return nil }
        return text
    }

    /// The working line's words before a tool names the step. Nothing until the Gateway reports a phase,
    /// so the line never says “Thinking” ahead of “Preparing workspace”, and nothing under answer text.
    var runWorkingLabel: String? {
        switch self.runStartupPresentation {
        case let .status(runID, text) where runID == self.liveUsageRunID: text
        case let .activity(runID) where runID == self.liveUsageRunID: String(localized: "Thinking")
        default: nil
        }
    }

    /// Presentation is paced independently; event consumers always see the newest stream text.
    /// The live bubble renders `displayedStreamingAssistantText`; the transcript decides whether it
    /// shows from the untracked copy (`liveTextShape`). A clear empties only the untracked copy.
    private(set) var displayedStreamingAssistantText: String?
    @ObservationIgnored private(set) var displayedStreamingAssistantTextUntracked: String?
    @ObservationIgnored var streamPacing = ChatStreamPacing()
    private(set) var liveTextShape = 0

    public private(set) var toolActivities: [OpenClawChatPendingToolCall] = []
    #if os(iOS)
    private(set) var transcriptTools: [OpenClawChatPendingToolCall] = []
    #endif
    private(set) var timelineRevision: UInt64 = 0

    func markTimelineChanged() {
        self.timelineRevision &+= 1
    }

    /// Explicit local admission, not received transcript rows or outbox restoration.
    var localSendRevision: UInt64 = 0 {
        didSet { if self.openedMessage != nil { self.openedMessage = nil } }
    }

    // Capped or filtered rosters can omit the active row. Reset this projection with session-owned state.
    var retainedActiveSession: OpenClawChatSessionEntry?
    @ObservationIgnored private var rosterReadsInFlight = 0
    @ObservationIgnored var hasWholeRoster = false
    @ObservationIgnored public var openedRow: OpenClawChatSessionEntry? {
        didSet { self.adoptOpenedRow() }
    }

    public var openedMessage: (sessionKey: String, messageID: String)?

    var legacySessions: [OpenClawChatSessionEntry] = []
    var openSessionRowRevision = 0
    var sessionDisplayNamesRevision = 0
    @ObservationIgnored var observedLegacyAddressedNames = ObservedChatNames<String>()
    var unobservedLegacySessions: [OpenClawChatSessionEntry] {
        self._legacySessions
    }

    @ObservationIgnored var sessionRosterIndex: ChatSessionRosterIndex?
    var rosterClock = OpenClawChatSessionSnooze.RosterClock()

    public internal(set) var sidebarData: OpenClawChatSessionSidebarData?

    var legacySwarmSessions: [OpenClawChatSessionEntry] = []
    var swarmRowIDs: [String] = [] {
        didSet { self.cachedSwarmRows = nil }
    }

    @ObservationIgnored var cachedSwarmRows: [OpenClawChatSessionEntry]?
    @ObservationIgnored var swarmProjectionRevision = -1
    public internal(set) var swarmSessions: [OpenClawChatSessionEntry] {
        get {
            guard let owner = self.sidebarData else { return self.legacySwarmSessions }
            let revision = owner.projectionRevision
            let ids = self.swarmRowIDs
            let activity = self.swarmActivityState
            if self.swarmProjectionRevision == revision, let rows = self.cachedSwarmRows { return rows }
            owner.onProjectionComputed?(.swarm)
            let rows = activity.decorate(owner.project(ids))
            self.cachedSwarmRows = rows
            self.swarmProjectionRevision = revision
            return rows
        }
        set {
            if let owner = self.sidebarData {
                self.swarmRowIDs = owner.receive(newValue, read: owner.beginRead())
            } else { self.legacySwarmSessions = newValue }
        }
    }

    var activeSwarmGroups: [OpenClawChatSwarmGroup] = []
    var swarmActivityState = OpenClawChatSwarmActivityState() {
        didSet { self.cachedSwarmRows = nil }
    }

    @ObservationIgnored
    var swarmRefreshGeneration: UInt64 = 0
    @ObservationIgnored
    var swarmSessionKey: String?
    @ObservationIgnored
    var swarmEnabled = false
    @ObservationIgnored
    var knownSwarmSupport: (agentID: String, enabled: Bool)?
    @ObservationIgnored
    var swarmRefreshTask: Task<Void, Never>?

    public internal(set) var contextUsageFraction: Double?
    let composerCapabilityState = OpenClawChatComposerCapabilityState()
    /// True while the visible transcript came from the offline cache and no
    /// live history response has replaced it yet (possibly stale).
    public internal(set) var isShowingCachedTranscript = false
    @ObservationIgnored var displayedRecentPage: (page: OpenClawChatRecentPage, messageIDs: Set<UUID>)?
    @ObservationIgnored var recentPageDenied = false
    @ObservationIgnored public var recentPageForSelection: (@MainActor (String) -> OpenClawChatRecentPage?)?
    @ObservationIgnored public var confirmedRecentPage: (@MainActor (String) async -> OpenClawChatRecentPage?)?
    var showsLatestRowsOnly = false
    /// Guard the cache pre-paint: once a live response applied (even an empty
    /// one), a slow cache read must never paint stale rows over it.
    public internal(set) var hasAppliedLiveHistory = false
    /// Canonical identity reported by accepted history, not the displayed alias. Display reuse only.
    @ObservationIgnored
    var transcriptPresentationTarget: OpenClawChatSessionTarget?
    var hasAppliedLiveSessions = false
    @ObservationIgnored
    var unreadPatchGuard = ChatSessionUnreadPatchGuard()
    let unreadMutationQueue = ChatSessionUnreadMutationQueue()
    /// Internal for the outbox extension's flush path only.
    let defaultTransport: any OpenClawChatTransport
    @ObservationIgnored
    var scopedSessionTransport: (any OpenClawChatTransport)?
    var explicitSessionAgentID: String?
    var transport: any OpenClawChatTransport {
        self.scopedSessionTransport ?? self.defaultTransport
    }

    let haptics: OpenClawChatHaptics
    let transcriptCache: (any OpenClawChatTranscriptCache)?
    let projectCatalog: ChatProjectCatalog
    @ObservationIgnored
    var transcriptCacheReadTask: Task<Void, Never>?
    @ObservationIgnored
    var pendingCachedSelection: (key: String, task: Task<Void, Never>)?
    let outbox: (any OpenClawChatCommandOutbox)?
    /// The client-state store owns drafts when it is also the outbox.
    let composerDraftStore: OpenClawChatSQLiteTranscriptCache?
    /// Key of the stored draft now buffered in `input`/`attachments`; nil while unresolved or loading.
    var composerDraftKey: String?
    /// Stored position of each composer attachment; one without a position still pins this model.
    var composerDraftStorage = DraftStorage()
    @ObservationIgnored
    var composerDraftSync = ComposerDraftSync()
    @ObservationIgnored
    let modelPickerStore: ChatModelPickerStore
    /// Per-message outbox display state; rows without an entry are normal
    /// transcript rows. Observable so bubbles update when flush progresses.
    public internal(set) var outboxStatesByMessageID: [UUID: OpenClawChatOutboxMessageState] = [:]
    var outboxSendContextByMessageID: [UUID: (mode: OpenClawChatQueueMode?, waitsForReply: Bool)] = [:]
    @ObservationIgnored
    var outboxCommandIDsByMessageID: [UUID: String] = [:]
    @ObservationIgnored
    var outboxMessageIDsByCommandID: [String: UUID] = [:]
    @ObservationIgnored
    var outboxFailuresByMessageID: [UUID: OutboxFailure] = [:]
    @ObservationIgnored var outboxRestoreEvidence = OutboxRestoreEvidence()
    /// "Not sent" notices for messages restored into a composer, by composer key.
    var composerNoticesBySession: [String: ComposerNotice] = [:]
    /// Recent canonical keys let the MainActor resolve proof that arrives
    /// after SQLite cancellation commits but before its UI continuation runs.
    @ObservationIgnored
    var canonicalOutboxMessageKeys = CanonicalMessageKeys()
    var outboxDeliveryTask: Task<Void, Never>?
    var outboxConfirmationTask: Task<Void, Never>?

    public var canReadInactiveChats: Bool {
        self.canFinishInactiveChatRead && self.outboxFlushTask == nil
    }

    public var canFinishInactiveChatRead: Bool {
        self.hasLoadedLiveHistory && self.healthOK && !self.isLoading && !self.isLoadingOlderHistory &&
            !self.hasPendingRunActivity && !self.isSending &&
            !self.isSubmittingDraft && !self.isSendingAttachmentDraft
    }

    @ObservationIgnored
    var pendingOutboxConfirmation: (
        targets: [OutboxDeliveryTarget: Set<String>],
        routeLease: OpenClawChatTransportRouteLease)?
    var outboxFlushTask: Task<Void, Never>? {
        self.outboxDeliveryTask ?? self.outboxConfirmationTask
    }

    @ObservationIgnored
    var isOutboxFlushRequestedWhileActive = false
    @ObservationIgnored
    var wakeActiveOutboxFlush: (() -> Void)?
    @ObservationIgnored
    var reconciledOutboxBranchScopes: Set<OpenClawChatOutboxScope> = []
    @ObservationIgnored
    var outboxReconciliationTask: Task<Void, Never>?
    @ObservationIgnored
    var heldOutboxScopes: [OpenClawChatOutboxScope: ContinuousClock.Instant] = [:]
    @ObservationIgnored
    var startingChatChecks: [OpenClawChatOutboxScope: Int] = [:]
    @ObservationIgnored
    var outboxFirstSendDates: [String: Date] = [:]
    @ObservationIgnored
    var answeredOutboxCommandIDs = Set<String>()
    @ObservationIgnored
    var rechecksOpenChatCommands = false
    @ObservationIgnored
    var outboxFailedReceiptChecks: [String: Int] = [:]
    @ObservationIgnored
    var outboxBranchConnectionGeneration: UInt64 = 0
    @ObservationIgnored
    var bootstrapOutboxBranchStateCapture: (
        generation: UInt64,
        session: SessionSnapshot,
        task: Task<OpenClawChatOutboxBranchState?, Never>)?
    @ObservationIgnored
    var cancelingOutboxCommandIDs: Set<String> = []
    @ObservationIgnored
    var outboxPresentationGeneration: UInt64 = 0
    @ObservationIgnored
    var outboxChangesTask: Task<Void, Never>?
    /// Backoff between failed flush attempts; internal so tests can shorten it.
    @ObservationIgnored
    var outboxRetryDelaysMs: [UInt64] = [2000, 8000]
    /// False until restoreOutboxMessages has adopted durable rows for the
    /// visible session. Until then the in-memory outbox state is blind to
    /// rows persisted by an earlier process, so the FIFO send gate must
    /// assume a backlog exists.
    var hasRestoredOutboxMessages = false
    @ObservationIgnored
    nonisolated(unsafe) var outboxRetryTask: Task<Void, Never>?
    /// A command becomes terminally 'failed' after this many send attempts.
    nonisolated static let maxOutboxSendAttempts = 3
    @ObservationIgnored
    var pendingCacheWriteTask: Task<Void, Never>?
    let loadCachedSessions: (@MainActor (String?) async -> [OpenClawChatSessionEntry])?
    private(set) var activeAgentId: String?
    private(set) var sessionRoutingContract: String?
    var sessionDefaults: OpenClawChatSessionsDefaults? {
        didSet { syncContextUsageFraction() }
    }

    var prefersExplicitThinkingLevel: Bool
    private let onSessionChanged: (@MainActor (String) -> Void)?
    let onThinkingLevelChanged: (@MainActor @Sendable (String) -> Void)?
    let onThinkingPreferenceChanged: (@MainActor @Sendable (String?) -> Void)?
    let onVerboseLevelChanged: (@MainActor @Sendable (String) -> Void)?
    let onVerbosePreferenceChanged: (@MainActor @Sendable (String?) -> Void)?
    private let diagnosticsLog: (@MainActor @Sendable (String) -> Void)?
    let onToolActivity: OpenClawChatToolActivityHandler?
    let attachmentOwnerIsActive: @MainActor () -> Bool

    @ObservationIgnored
    private nonisolated(unsafe) var eventTask: Task<Void, Never>?
    private(set) var isTransportDetached = false
    @ObservationIgnored
    nonisolated(unsafe) var bootstrapTask: Task<Void, Never>?
    @ObservationIgnored
    var historyInvalidationRefresh: (requestID: UInt64, task: Task<Void, Never>)?
    /// Set while a reconnect waits on transcript recovery before its catalog refreshes.
    @ObservationIgnored
    var pendingTransportRecoveryID: UUID?
    @ObservationIgnored
    public internal(set) var transportRecoveryCount: UInt64 = 0
    var runOwnershipGeneration: UInt64 = 0
    var latestAppliedRunSnapshotRequestID: UInt64 = 0
    var isApplyingRunSnapshot = false
    var pendingRuns = Set<String>() {
        didSet {
            if self.pendingRuns != oldValue, !self.isApplyingRunSnapshot {
                self.runOwnershipGeneration &+= 1
            }
            let nextCount = self.pendingRuns.count
            guard nextCount != self.pendingRunCount else { return }
            self.pendingRunCount = nextCount
            self.markTimelineChanged()
        }
    }

    var pendingLocalUserEchoMessageIDsByRunID: [String: UUID] = [:]
    // Final chat events and durable session-message rows arrive independently.
    // Keep each provisional final scoped to the run's user turn so a later identical
    // answer in the same session does not adopt or suppress the wrong row.
    var runMessageScopesByRunID: [String: RunMessageScope] = [:]
    var provisionalFinalMessagesByID: [UUID: ProvisionalFinalMessage] = [:]
    /// `/btw` replies and the question each answers. The Gateway saves neither, so both live in the open chat only
    /// and never count as part of the main conversation's turns.
    var sideQuestionIDsByReplyID: [UUID: UUID] = [:]
    var sessionGeneration: UInt64 = 0
    @ObservationIgnored private var branchRecoverySource: SessionSnapshot?
    private var bootstrapGeneration: UInt64 = 0
    // A newer same-session history request only invalidates older responses after it applies.
    // Failed later refreshes must not drop the last successful pending-run history payload.
    var lastIssuedHistoryRequestID: UInt64 = 0
    var latestAppliedHistoryRequestID: UInt64 = 0
    var historyMutationGeneration: UInt64 = 0
    private(set) var nextSessionsFetchRequestID: UInt64 = 0
    private(set) var latestAppliedSessionsFetchRequestID: UInt64 = 0
    /// Outbox replay waits for a sessions list from the current connection generation.
    var sessionMetadataGeneration: UInt64 = 0
    var readySessionMetadataGeneration: UInt64?

    @ObservationIgnored
    nonisolated(unsafe) var pendingRunOwnerTasks: [String: Task<Void, Never>] = [:]
    var nextPendingRunOwnerArmID: UInt64 = 0
    var pendingRunOwnerArmIDs: [String: UInt64] = [:]
    /// This client's runs that a lifecycle failure settled before their chat error arrived, newest last.
    /// The chat error still carries the cause the status strip names.
    var lifecycleFailedLocalRunIDs: [String] = []
    /// Local runs a sequence gap released before their terminal event; a late error still
    /// reaches the user. A route change or reconnect clears them.
    @ObservationIgnored var gapReleasedRunIDs = Set<String>()
    @ObservationIgnored var runsHeldAcrossGap: RunsHeldAcrossGap?
    @ObservationIgnored var heldReply: HeldReply?
    var liveWake: ChatLiveWake?
    @ObservationIgnored
    nonisolated(unsafe) var activeSessionRunIndicatorTimeoutTask: Task<Void, Never>?
    var pendingRunWaitTimeoutMs: UInt64 = 120_000
    var pendingRunUnavailableRetryMs: UInt64 = 30000
    var pendingRunTerminalRetryMs: UInt64 = 2000
    var pendingRunTerminalHistoryGraceMs: UInt64 = 10000
    var pendingRunRefreshDelaysMs: [UInt64] = [
        1500,
        4000,
        9000,
        20000,
        45000,
    ]
    var pendingRunSteadyRefreshDelayMs: UInt64 = 60000
    // Session switches can overlap in-flight picker patches, so stale completions
    // must compare against the latest request and latest desired value for that session.
    private var nextSessionSettingsRequestID: UInt64 = 0
    private var lastSuccessfulModelSelectionIDsByTarget: [ModelPatchTarget: String] = [:]
    var lastSuccessfulSettingsPatchRequestIDsByTarget: [ModelPatchTarget: UInt64] = [:]
    /// Rollback and pre-refresh sends need the authoritative state from the latest settings patch.
    var lastSuccessfulSettingsPatchResultsByTarget: [ModelPatchTarget: OpenClawChatModelPatchResult] = [:]
    var completedModelPatchTargets: Set<ModelPatchTarget> = []
    var inFlightSettingsPatchCountsByTarget: [ModelPatchTarget: Int] = [:]
    var capabilityPatchFailureRevisionsByTarget: [ModelPatchTarget: UInt64] = [:]
    var capabilityPatchFailureMessagesByTarget: [ModelPatchTarget: String] = [:]
    var confirmedCapabilityToolOverridesByTarget: [ModelPatchTarget: ToolOverridesState] = [:]
    var settingsPatchRevisionsByTarget: [ModelPatchTarget: UInt64] = [:]
    private var settingsPatchWaitersByTarget: [ModelPatchTarget: [UUID: CheckedContinuation<Void, Never>]] = [:]
    @ObservationIgnored
    private var settingsPatchTailsByTarget: [ModelPatchTarget: SettingsPatchTail] = [:]
    var latestThinkingSelectionRequestIDsByTarget: [ModelPatchTarget: UInt64] = [:]
    /// The latest speed pick and the model a failed pick falls back to, per settings lane.
    var optimisticSettingsLanes: [ModelPatchTarget: OptimisticSettingsLane] = [:]
    var confirmedThinkingPreference: PreferenceState
    var emittedThinkingPreference: PreferenceState
    var thinkingPreferenceRequests: [UInt64: PreferenceRequest] = [:]
    var nextVerboseSelectionRequestID: UInt64 = 0
    var confirmedVerbosePreference: PreferenceState
    var emittedVerbosePreference: PreferenceState
    var verbosePreferenceRequests: [UInt64: PreferenceRequest] = [:]
    var acceptedVerboseLevelsByTarget: [ModelPatchTarget: VerboseLevelState] = [:]
    var acceptedFastModesByTarget: [ModelPatchTarget: FastModeState] = [:]
    var lastSuccessfulThinkingOverrideClearedByTarget: [ModelPatchTarget: Bool] = [:]
    var lastSuccessfulFastOverrideClearedByTarget: [ModelPatchTarget: Bool] = [:]
    var lastSuccessfulVerboseOverrideClearedByTarget: [ModelPatchTarget: Bool] = [:]
    var acceptedSettingsPatchResultsByTarget: [ModelPatchTarget: OpenClawChatModelPatchResult] = [:]
    var acceptedPreferredThinkingLevelsByTarget: [ModelPatchTarget: String] = [:]
    var acceptedExplicitThinkingPreferencesByTarget: [ModelPatchTarget: Bool] = [:]
    var acceptedThinkingOverrideClearedByTarget: [ModelPatchTarget: Bool] = [:]
    private(set) var isCompacting = false
    private var lastCompactAt: Date?
    private let compactCooldown: TimeInterval = 60

    private enum SessionSwitchIntent {
        case userInitiated
        case externalSync
    }

    struct ModelPatchTarget: Hashable {
        let canonicalSessionKey: String
        let agentID: String?
        let sessionRoutingContract: String?
    }

    struct PreferenceState: Equatable {
        let level: String
        let isExplicit: Bool
    }

    enum PreferenceRequest {
        case pending(PreferenceState)
        case succeeded(PreferenceState)
        case failed

        var state: PreferenceState? {
            switch self {
            case let .pending(state), let .succeeded(state): state
            case .failed: nil
            }
        }
    }

    enum VerboseLevelState {
        case none
        case value(String)

        var level: String? {
            if case let .value(level) = self { return level }
            return nil
        }
    }

    enum ToolOverridesState {
        case none
        case value(OpenClawChatSessionToolOverrides)

        var overrides: OpenClawChatSessionToolOverrides? {
            if case let .value(overrides) = self { return overrides }
            return nil
        }
    }

    struct FastModeState {
        let override: OpenClawChatFastMode?
        let effective: OpenClawChatFastMode?
    }

    private struct ModelSelectionRequest {
        let id: UInt64
        let target: ModelPatchTarget
        let session: SessionSnapshot
        let sessionEntryKey: String?
        let selectionID: String
        let modelRef: String?
        #if os(iOS)
        var failureRunID: String?
        #endif
    }

    private struct SettingsPatchTail {
        let requestID: UInt64
        let routeLeaseTask: Task<OpenClawChatSessionSettingsRouteLease?, Never>
        let task: Task<Void, Never>
        let requiredBeforeSend: Task<Void, Never>?
    }

    private struct BootstrapContext {
        var id: UInt64
        var historyRequest: HistoryRequest
        var preservingHeldHistory: Bool

        var session: SessionSnapshot {
            self.historyRequest.session
        }
    }

    var historyDeltaCursor: String?
    var latestAppliedHistoryCursorRequestID: UInt64 = 0
    var historyCursorGeneration: UInt64 = 0
    var historyDeltaMessageIDs: Set<UUID> = []
    @ObservationIgnored
    var historyRouteLocalUserEchoIDs: Set<UUID> = []
    var historyRequiresCanonicalReplacement = false
    @ObservationIgnored var historyCutsTranscript = false
    var appliedTranscriptCuts = 0
    /// Boundary before the oldest loaded page; nil once the session start is loaded.
    var historyOlderCursor: String?
    var provisionalOlderHistoryIDs: Set<UUID> = []
    var isLoadingOlderHistory = false
    /// Only a failed older read offers a manual retry; auto-loading stays off until it succeeds.
    var olderHistoryLoadFailed = false
    /// Rows prepended from older pages. A newest-page refresh does not contain them, so it keeps them.
    @ObservationIgnored var olderHistoryMessageIDs: Set<UUID> = []
    @ObservationIgnored var olderHistoryDepth = 0
    @ObservationIgnored var isReplacingPagedHistory = false
    /// Source identities of the loaded rows, seeded only when paging needs them.
    @ObservationIgnored var olderHistorySourceCounts: [String: Int]?
    @ObservationIgnored var olderHistoryLoad: (id: UInt64, cursor: String, task: Task<Bool, Never>)?
    @ObservationIgnored var lastOlderHistoryLoadID: UInt64 = 0
    /// False while the reader owns the scroll; an older page waits to publish until it is true.
    @ObservationIgnored var olderHistoryCanPublish: (@MainActor () -> Bool)?
    /// Runs synchronously just before older rows are published, so a view can record its reading position.
    @ObservationIgnored var olderHistoryWillPrepend: (@MainActor () -> Void)?
    @ObservationIgnored var olderHistoryWillFinishCachedPage: (@MainActor () -> Void)?
    @ObservationIgnored
    var historyRefresh: (
        request: HistoryRequest,
        policy: HistoryRefreshPolicy,
        task: Task<RunHistoryRefreshResult, Never>)?

    @ObservationIgnored
    var completedHistoryRefresh: (
        id: UInt64,
        sharingKey: HistoryRequest.SharingKey,
        policy: HistoryRefreshPolicy,
        result: RunHistoryRefreshResult)?

    struct RunMessageScope {
        var session: SessionSnapshot
        var latestUserTurn: LatestUserTurn?
    }

    struct ProvisionalFinalMessage {
        var reconciliationKey: String
        var runId: String?
        var scope: RunMessageScope
    }

    var turnToolCallsById: [String: OpenClawChatPendingToolCall] = [:] {
        didSet {
            guard self.turnToolCallsById != oldValue else { return }
            self.toolActivities = prepareToolActivities(from: oldValue)
            #if os(iOS)
            var tools = self.toolActivities
            for index in tools.indices where tools[index].diffStat != nil {
                tools[index].diffStat = nil
            }
            if self.transcriptTools != tools { self.transcriptTools = tools }
            #endif
            self.markTimelineChanged()
        }
    }

    var lastHealthPollAt: Date?
    /// Set on entering the background; kept until chat history has applied again.
    @ObservationIgnored var needsForegroundCatchUp = false

    public init(
        sessionKey: String,
        transport: any OpenClawChatTransport,
        webConversation: OpenClawWebConversation? = nil,
        activeAgentId: String? = nil,
        sessionRoutingContract: String? = nil,
        displayProfileID: @escaping @MainActor () -> String? = { nil },
        attachmentOwnerIsActive: @escaping @MainActor () -> Bool = { false },
        haptics: OpenClawChatHaptics = OpenClawChatHaptics(),
        transcriptCache: (any OpenClawChatTranscriptCache)? = nil,
        loadCachedSessions: (@MainActor (String?) async -> [OpenClawChatSessionEntry])? = nil,
        outbox: (any OpenClawChatCommandOutbox)? = nil,
        modelPickerStore: ChatModelPickerStore = ChatModelPickerStore(),
        initialThinkingLevel: String? = nil,
        initialVerboseLevel: String? = nil,
        onSessionChanged: (@MainActor (String) -> Void)? = nil,
        onThinkingLevelChanged: (@MainActor @Sendable (String) -> Void)? = nil,
        onToolActivity: OpenClawChatToolActivityHandler? = nil,
        onThinkingPreferenceChanged: (@MainActor @Sendable (String?) -> Void)? = nil,
        onVerboseLevelChanged: (@MainActor @Sendable (String) -> Void)? = nil,
        onVerbosePreferenceChanged: (@MainActor @Sendable (String?) -> Void)? = nil,
        diagnosticsLog: (@MainActor @Sendable (String) -> Void)? = nil)
    {
        self.sessionKey = sessionKey
        self.webConversation = webConversation
        self.defaultTransport = transport
        self.displayProfileID = displayProfileID
        self.haptics = haptics
        self.transcriptCache = transcriptCache
        self.projectCatalog = (transcriptCache as? OpenClawChatSQLiteTranscriptCache)?
            .projectCatalog ?? ChatProjectCatalog()
        self.loadCachedSessions = loadCachedSessions
        self.modelPickerStore = modelPickerStore
        self.modelPickerFavorites = modelPickerStore.favorites
        self.modelPickerRecents = modelPickerStore.recents
        self.outbox = outbox
        self.composerDraftStore = outbox as? OpenClawChatSQLiteTranscriptCache
        self.activeAgentId = ChatPayloadDecoding.trimmedNonEmptyString(activeAgentId)?.lowercased()
        self.sessionRoutingContract = ChatPayloadDecoding.trimmedNonEmptyString(sessionRoutingContract)
        let normalizedThinkingLevel = Self.normalizedThinkingLevel(initialThinkingLevel)
        let initialResolvedThinkingLevel = normalizedThinkingLevel ?? "off"
        self.thinkingLevel = initialResolvedThinkingLevel
        self.preferredThinkingLevel = initialResolvedThinkingLevel
        self.thinkingLevelOptions = []
        self.prefersExplicitThinkingLevel = normalizedThinkingLevel != nil
        let initialThinkingPreference = PreferenceState(
            level: initialResolvedThinkingLevel,
            isExplicit: normalizedThinkingLevel != nil)
        self.confirmedThinkingPreference = initialThinkingPreference
        self.emittedThinkingPreference = initialThinkingPreference
        let normalizedVerboseLevel = Self.normalizedVerboseLevel(initialVerboseLevel)
        let initialResolvedVerboseLevel = normalizedVerboseLevel ?? "off"
        self.preferredVerboseLevel = initialResolvedVerboseLevel
        self.prefersExplicitVerboseLevel = normalizedVerboseLevel != nil
        let initialVerbosePreference = PreferenceState(
            level: initialResolvedVerboseLevel,
            isExplicit: normalizedVerboseLevel != nil)
        self.confirmedVerbosePreference = initialVerbosePreference
        self.emittedVerbosePreference = initialVerbosePreference
        self.onSessionChanged = onSessionChanged
        self.onThinkingLevelChanged = onThinkingLevelChanged
        self.onToolActivity = onToolActivity
        self.onThinkingPreferenceChanged = onThinkingPreferenceChanged
        self.onVerboseLevelChanged = onVerboseLevelChanged
        self.onVerbosePreferenceChanged = onVerbosePreferenceChanged
        self.diagnosticsLog = diagnosticsLog
        self.attachmentOwnerIsActive = attachmentOwnerIsActive

        let events = self.transport.events()
        self.eventTask = Task { [weak self] in
            for await evt in events {
                guard !Task.isCancelled else { return }
                self?.handleTransportEvent(evt)
            }
        }
        if let outbox = self.outbox {
            let changes = outbox.changes()
            self.outboxChangesTask = Task { [weak self, changes] in
                for await change in changes {
                    guard !Task.isCancelled else { return }
                    self?.handleOutboxChange(change)
                }
            }
        }
        self.syncComposerDraftKey()
    }

    isolated deinit {
        self.detachTransport()
    }

    /// Permanently retires a replaced presentation without aborting its gateway run.
    public func detachTransport() {
        guard !self.isTransportDetached else { return }
        self.flushComposerDraftText()
        self.composerDraftSync.load?.cancel()
        self.cancelHistoryInvalidationRefresh()
        self.retireQuestionAuthority()
        self.resetSessionReactions()
        self.isTransportDetached = true
        self.resetSessionPullRequests()
        self.invalidateProgressCardTarget()
        self.historyRefresh?.task.cancel()
        self.historyRefresh = nil
        self.composerCapabilityState.inFlightLoad?.task.cancel()
        self.composerCapabilityState.inFlightLoad = nil
        self.resetOlderHistory()
        self.clearCachedFullMessages()
        self.sidebarData?.invalidate(clear: true)
        let transport = self.transport
        Task { await transport.releaseActiveSessionSubscription() }
        self.retireSessionPresence()
        self.resetSessionParticipation()
        self.sourcePreviewState.invalidate()
        self.endPendingToolActivities()
        self.eventTask?.cancel()
        self.bootstrapTask?.cancel()
        self.bootstrapOutboxBranchStateCapture?.task.cancel()
        self.presentationModelCatalogRequest?.task.cancel()
        self.presentationModelCatalogRequest = nil
        self.cancelTranscriptCacheRead()
        self.pendingCachedSelection?.task.cancel()
        self.pendingCachedSelection = nil
        self.swarmRefreshTask?.cancel()
        self.outboxRetryTask?.cancel()
        self.outboxReconciliationTask?.cancel()
        self.outboxChangesTask?.cancel()
        self.activeSessionRunIndicatorTimeoutTask?.cancel()
        for task in self.pendingRunOwnerTasks.values {
            task.cancel()
        }
        for tail in self.settingsPatchTailsByTarget.values {
            tail.routeLeaseTask.cancel()
            tail.task.cancel()
        }
    }

    public func load() {
        self.showsLatestRowsOnly = false
        startBootstrap()
    }

    public func abort() {
        guard !self.usesWebConversation else { return }
        let runIDs = self.abortableRunIDs
        let replying = self.replyingRunIDs
        let isCatchingUp = self.runsHeldAcrossGap != nil
        let abortKey = self.currentAbortKey
        guard !runIDs.isEmpty, self.abortingSessions.insert(abortKey).inserted else { return }
        let sessionKey = self.sessionKey
        let transport = self.transport
        Task {
            defer { self.abortingSessions.remove(abortKey) }
            var stopping = replying ?? []
            if replying == nil {
                do {
                    let history = try await transport.requestHistory(
                        sessionKey: sessionKey, cursor: nil, inputRunIDs: runIDs)
                    stopping = history.replyingRunIDs(among: runIDs, includingUnlisted: isCatchingUp)
                } catch {
                    if self.currentAbortKey == abortKey {
                        self.reportFailure(
                            String(localized: "Couldn’t stop the reply. Try again."), error, while: "stop")
                    }
                }
            }
            for runID in stopping {
                await self.stop(
                    UnsentStop(transport: transport, sessionKey: sessionKey, runID: runID, abortKey: abortKey))
            }
        }
    }

    private func stop(_ stop: UnsentStop) async {
        do {
            try await stop.transport.abortRun(sessionKey: stop.sessionKey, runId: stop.runID)
        } catch let error as GatewayResponseError {
            guard self.currentAbortKey == stop.abortKey else { return }
            self.reportFailure(
                String(localized: "Couldn’t stop the reply. Try again."), error, while: "stop")
        } catch {
            self.unsentStops.append(stop)
        }
    }

    func sendUnsentStops() {
        guard !self.unsentStops.isEmpty else { return }
        let stops = self.unsentStops
        self.unsentStops = []
        Task { for stop in stops {
            await self.stop(stop)
        } }
    }

    @discardableResult
    public func startNewChatDraft(agentID: String? = nil, focusComposer: Bool = false) -> Bool {
        let message = self.openingNewChatMessage
        self.openingNewChatMessage = ""
        let composer = agentID != nil && self.canCarryNewChatDraft ? self.newChatComposer : nil
        guard !self.isCreatingSession,
              composer != nil || self.canCreateSessionForImmediateSwitch() else { return false }
        let agentID = ChatPayloadDecoding.trimmedNonEmptyString(agentID)?.lowercased()
            ?? self.selectedAgentID
        let key = self.generatedNewSessionKey(agentID: agentID)
        if composer?.excerpt != nil { self.clearReplyTarget() }
        let draft = NewChatDraft(
            key: key, agentID: agentID, requestsComposerFocus: focusComposer && message.isEmpty)
        self.applySessionSwitch(to: key, intent: .userInitiated, newChat: (draft, composer))
        guard self.sessionKey == key else { return false }
        if !message.isEmpty {
            self.input = message
            self.send()
        }
        return true
    }

    public func switchSession(to sessionKey: String, agentID: String? = nil) {
        applySessionSwitch(to: sessionKey, intent: .userInitiated, agentID: agentID)
    }

    public func syncSession(to sessionKey: String) {
        applySessionSwitch(to: sessionKey, intent: .externalSync)
    }

    // periphery:ignore - package tests vary one identity field while preserving the current routing contract.
    public func syncActiveAgentId(_ agentId: String?) {
        self.syncDeliveryIdentity(
            activeAgentId: agentId,
            sessionRoutingContract: self.deferredDeliveryIdentity?.sessionRoutingContract
                ?? self.sessionRoutingContract)
    }

    public func syncSessionRoutingContract(_ contract: String?) {
        self.syncDeliveryIdentity(
            activeAgentId: self.deferredDeliveryIdentity?.activeAgentID ?? self.activeAgentId,
            sessionRoutingContract: contract)
    }

    /// Updates the alias owner and its gateway routing contract as one
    /// identity change so an intermediate bootstrap cannot win either value.
    public func syncDeliveryIdentity(
        activeAgentId agentId: String?,
        sessionRoutingContract contract: String?)
    {
        let nextAgentId = ChatPayloadDecoding.trimmedNonEmptyString(agentId)?.lowercased()
        let nextContract = ChatPayloadDecoding.trimmedNonEmptyString(contract)
        let agentChanged = self.activeAgentId != nextAgentId
        let contractChanged = self.sessionRoutingContract != nextContract
        guard agentChanged || contractChanged else {
            if isAttachmentOwnerPinned {
                self.deferredDeliveryIdentity = nil
            }
            return
        }
        if isAttachmentOwnerPinned {
            self.deferredDeliveryIdentity = DeferredDeliveryIdentity(
                activeAgentID: nextAgentId,
                sessionRoutingContract: nextContract)
            return
        }
        self.deferredDeliveryIdentity = nil
        // A scoped key can be the main alias under either side of a contract
        // change. Check both or stale transcript state can survive the switch.
        let contractRoutingChanged = self.routingContractChangeAffectsSession(nextContract)
        if agentChanged, self.sidebarData == nil {
            self.sessions = ChatSessionSidebarModel.clearingForeignGlobalObserverDigest(
                in: self.sessions,
                activeAgentId: self.explicitSessionAgentID ??
                    OpenClawChatSessionKey.agentID(from: self.sessionKey) ?? nextAgentId)
        }
        let preservesTranscript = self.canRetainTranscriptPresentation(
            sessionKey: self.sessionKey,
            agentID: self.explicitSessionAgentID ?? nextAgentId,
            routingContract: nextContract)
        self.activeAgentId = nextAgentId
        self.sessionRoutingContract = nextContract
        self.syncComposerDraftKey()
        let bootstrapIdentityChanged =
            (agentChanged && self.usesMutableAgentRouting) ||
            contractRoutingChanged
        guard bootstrapIdentityChanged else {
            if contractChanged, self.healthOK {
                reconcilePendingOutboxBranchScopes()
            }
            return
        }
        // Restart when this key depends on a changed routing value so cleared
        // state cannot remain stuck or cross session owners.
        advanceSessionGeneration()
        clearSessionOwnedState(preservingTranscriptPresentation: preservesTranscript)
        startBootstrap()
    }

    public func selectModel(_ selectionID: String) {
        guard self.composerModelMutationAvailable,
              self.canSelectModel(selectionID),
              let request = reserveModelSelection(selectionID)
        else { return }
        enqueueSessionSettingsPatch(
            requestID: request.id,
            target: request.target,
            mayFinishAfterSend: true)
        { [weak self] routeLease in
            // Latest wins: a model that a newer pick replaced before its turn is never sent.
            guard let self,
                  request.id == self.optimisticSettingsLanes[request.target]?.latestModelRequestID else { return }
            await self.performSelectModel(request, routeLease: routeLease)
        }
    }

    private var usesMutableAgentRouting: Bool {
        self.explicitSessionAgentID == nil && OpenClawChatSessionKey.agentID(from: self.sessionKey) == nil
    }

    func routingContractChangeAffectsSession(_ contract: String?) -> Bool {
        contract != self.sessionRoutingContract &&
            (self.usesMutableContractRouting(sessionKey: self.sessionKey, contract: contract) ||
                self.usesMutableContractRouting(sessionKey: self.sessionKey, contract: self.sessionRoutingContract))
    }

    public var showsModelPicker: Bool {
        !self.modelChoices.isEmpty
    }
}

extension OpenClawChatViewModel {
    // MARK: - Internals

    func updateStreamingAssistantText(_ text: String?, runID: String? = nil) {
        let owner = text == nil ? nil : runID
        let ownerChanged = self.streamingAssistantRunID != owner
        if text == nil {
            self.streamingPriorMessageIDs.removeAll()
        } else if ownerChanged || self.streamingAssistantText == nil {
            self.streamingPriorMessageIDs = Set(self.messages.map(\.id))
        }
        if text == nil || ownerChanged || self.streamingAssistantText == nil {
            self.streamingRetiredFinalIDs.removeAll()
            self.streamingRetiredSource = nil
        }
        if ownerChanged { self.streamingAssistantRunID = owner }
        guard self.streamingAssistantText != text || ownerChanged else { return }
        self.streamingAssistantText = text
        self.scheduleStreamingAssistantDisplay(text)
        if ownerChanged { self.markTimelineChanged() }
    }

    func applyStreamingAssistantDisplay(_ text: String?) {
        guard self.displayedStreamingAssistantTextUntracked != text else { return }
        // Compare both projections against current history: a durable row may have suppressed
        // the previous live words since the last stream update.
        let previousShape = self.streamingTextShape(self.displayedStreamingAssistantTextUntracked)
        // Keep the bubble's last words on a clear: emptied in its own observation scope, the bubble
        // laid out at zero a pass before the transcript swapped in the final row, which collapsed
        // the transcript and clamped the scroll offset to the top. The next run's words replace them.
        if let text { self.displayedStreamingAssistantText = text }
        self.displayedStreamingAssistantTextUntracked = text
        guard self.streamingTextShape(text) != previousShape else { return }
        self.liveTextShape &+= 1
        self.markTimelineChanged()
    }

    func logDiagnostic(_ message: String) {
        self.diagnosticsLog?(message)
    }

    func currentSessionSnapshot() -> SessionSnapshot {
        SessionSnapshot(
            key: self.sessionKey,
            generation: self.sessionGeneration,
            agentID: self.activeAgentId,
            deliveryAgentID: self.explicitSessionAgentID ??
                OpenClawChatSessionKey.agentID(from: self.sessionKey) ?? self.activeAgentId,
            sessionRoutingContract: self.sessionRoutingContract)
    }

    func isCurrentSession(_ snapshot: SessionSnapshot) -> Bool {
        !self.isTransportDetached && self.sessionKey == snapshot.key &&
            self.sessionGeneration == snapshot.generation &&
            (!self.usesMutableAgentRouting || self.activeAgentId == snapshot.agentID) &&
            !self.routingContractChangeAffectsSession(snapshot.sessionRoutingContract)
    }

    func didRecoverBranch(from previous: SessionSnapshot) -> Bool {
        guard self.branchRecoverySource == previous else { return false }
        var expected = previous
        expected.generation &+= 1
        return self.currentSessionSnapshot() == expected && self.isCurrentSession(expected)
    }

    func reconcileSessionBranchChange(
        _ activity: SessionBranchSwitchActivity,
        confirmedLeafEntryID: String? = nil,
        confirmFromBranchRefresh: Bool = false) async
    {
        var stateApplied = true
        if let confirmedLeafEntryID {
            stateApplied = await self.confirmOutboxBranchChange(
                activity.session,
                activeLeafEntryID: confirmedLeafEntryID)
            if !stateApplied {
                await self.recoverOutboxAfterSessionMutationRefreshFailure(
                    activity.session,
                    branchingUnsupported: false)
            }
        } else if confirmFromBranchRefresh {
            stateApplied = await self.refreshSessionBranches(confirmingBranchChange: true)
        }
        guard self.isCurrentSessionBranchSwitchActivity(activity) else { return }
        if stateApplied {
            for _ in 0..<2 {
                stateApplied = await self.refreshHistoryAfterRun(
                    historyRequest: self.beginHistoryRequest(for: activity.session)).applied
                guard self.isCurrentSessionBranchSwitchActivity(activity) else { return }
                if stateApplied { break }
            }
        }
        if stateApplied, !confirmFromBranchRefresh {
            stateApplied = await self.refreshSessionBranches()
        }
        guard self.isCurrentSessionBranchSwitchActivity(activity) else { return }
        guard stateApplied else {
            // After the server-side branch changes, never keep partially consistent local state.
            // Either install the new state completely or reload the session from scratch.
            if confirmedLeafEntryID != nil || confirmFromBranchRefresh {
                self.branchRecoverySource = self.currentSessionSnapshot()
            }
            self.advanceSessionGeneration()
            self.clearSessionOwnedState()
            self.startBootstrap(paintCachedTranscript: false)
            return
        }
        self.errorText = nil
    }

    private func isCurrentBootstrap(_ context: BootstrapContext) -> Bool {
        self.bootstrapGeneration == context.id && self.isCurrentSession(context.session)
    }

    private func startBootstrap(
        sessionKey requestedSessionKey: String? = nil,
        paintCachedTranscript: Bool = true,
        transcriptAlreadyRead: Bool = false)
    {
        if self.usesWebConversation {
            self.loadWebConversationChrome()
            return
        }
        let sessionKey = requestedSessionKey ?? self.sessionKey
        guard !self.isTransportDetached, sessionKey == self.sessionKey else { return }
        guard !self.isAwaitingSessionOpen else { return }
        if requestedSessionKey == nil { self.knownSwarmSupport = nil }
        if self.swarmSessionKey != sessionKey {
            self.swarmEnabled = false
            self.resetSwarmProgress()
        }
        self.unreadPatchGuard.activate(key: self.sessionMutationIdentity(for: sessionKey))
        self.bootstrapGeneration &+= 1
        self.bootstrapTask?.cancel()
        self.cancelTranscriptCacheRead()
        self.cancelHistoryInvalidationRefresh()
        #if os(iOS)
        self.refreshingConfirmedModel = self.hasCurrentSessionMetadata
        #endif
        self.isLoading = true
        self.errorText = nil
        self.invalidateSessionMetadataReadiness()
        self.resetSessionReactions()
        self.invalidateProgressCardTarget()
        let answeredCommandIDs = self.answeredOutboxCommandIDs
        self.invalidateOutboxBranchReconciliation()
        if requestedSessionKey != nil {
            self.answeredOutboxCommandIDs = answeredCommandIDs
            self.rechecksOpenChatCommands = true
        }
        self.healthOK = false
        clearPendingRuns()
        self.clearStreamingActivity()
        self.updateActiveSessionRunWithoutChatSnapshot(false)
        if self.historyDeltaCursor == nil { self.sessionId = nil }
        // Session, route, and branch owners reset cursors; a same-session refresh retains its accepted tip.
        let historyRequest = self.beginHistoryRequest(captureLatestUserTurn: requestedSessionKey == nil)
        let context = BootstrapContext(
            id: bootstrapGeneration,
            historyRequest: historyRequest,
            preservingHeldHistory: requestedSessionKey == nil && self.hasAppliedLiveHistory)
        let captureTask = Task { [weak self] in
            await self?.captureOutboxBranchState(for: context.session)
        }
        self.bootstrapOutboxBranchStateCapture = (
            generation: context.id,
            session: context.session,
            task: captureTask)
        self.pauseOutboxBranchScope(context.session)
        if paintCachedTranscript {
            paintFromCacheIfNeeded(session: context.session, transcriptAlreadyRead: transcriptAlreadyRead)
            #if os(iOS)
            self.restoreSavedModelName()
            #endif
        }
        restoreOutboxMessages(session: context.session)
        let bootstrap: @MainActor @Sendable () async -> Void = { [weak self] in
            await self?.bootstrap(context: context)
        }
        self.bootstrapTask = if #available(iOS 26, macOS 26, *) {
            Task.immediate(operation: bootstrap)
        } else {
            Task(operation: bootstrap)
        }
    }

    private func refreshSessionBranches(
        context: BootstrapContext,
        after capture: Task<OpenClawChatOutboxBranchState?, Never>) async -> Bool
    {
        let state = await capture.value
        guard self.isCurrentBootstrap(context) else { return false }
        return await self.refreshSessionBranches(for: context.session, preBootstrapBranchState: state)
    }

    private func bootstrap(context: BootstrapContext) async {
        guard self.isCurrentBootstrap(context) else { return }
        defer {
            if self.isCurrentBootstrap(context) {
                self.isLoading = false
            }
        }
        guard let capture = self.bootstrapOutboxBranchStateCapture,
              capture.generation == context.id
        else { return }
        async let branchRefresh = self.refreshSessionBranches(context: context, after: capture.task)

        let request = context.historyRequest
        #if os(iOS)
        let openingRecoveryID = self.pendingTransportRecoveryID
        #endif
        let openingPage = await self.syncActiveSessionSubscription(
            startingWith: context.session.key,
            requestingOpeningPage: request.outboxReceiptIDs.isEmpty,
            cursor: request.deltaCursor)
        _ = await capture.task.value
        guard self.isCurrentBootstrap(context) else { return }

        Task { [weak self] in await self?.refreshQuestions() }
        Task { [weak self] in await self?.refreshSwarmCapability(sessionSnapshot: context.session, reusesAnswer: true) }

        let history = await self.refreshHistoryOnOpen(
            request: request,
            policy: HistoryRefreshPolicy(
                preservingOptimisticLocalMessages: context.preservingHeldHistory,
                syncThinkingOptions: true),
            openingPage: openingPage)
        guard self.isCurrentBootstrap(context) else { return }
        guard history.applied else {
            guard let error = history.error else { return }
            let connected = await self.transport.hasLiveConnection()
            guard self.isCurrentBootstrap(context) else { return }
            if connected == false {
                self.errorText = "not connected"
            } else if !history.cancelled {
                self.reportChatLoadFailure(error, catchingUp: history.runIsPartial || self.isShowingCachedTranscript)
            }
            return
        }
        #if os(iOS)
        if self.pendingTransportRecoveryID == nil || self.pendingTransportRecoveryID == openingRecoveryID {
            _ = self.presentationModelCatalogRead(session: context.session)
        }
        #endif
        _ = await branchRefresh
        guard self.isCurrentBootstrap(context) else { return }
        await pollHealthIfNeeded(
            force: true,
            sessionSnapshot: context.session,
            refreshSessionsOnReconnect: false)
        guard self.isCurrentBootstrap(context) else { return }
        // A sidebar-selected row can sit outside the bootstrap's 50-row refresh.
        // Retain its unread metadata until activation acknowledgement finishes.
        let activationEntry = self.currentSessionEntry()
        await self.fetchSessions(limit: 50, sessionSnapshot: context.session, openChatOnly: true)
        guard self.isCurrentBootstrap(context) else { return }
        await self.markCurrentSessionReadAfterActivation(
            context.session,
            fallbackEntry: activationEntry)
        guard self.isCurrentBootstrap(context) else { return }
        #if os(iOS)
        if let current = self.presentationModelCatalogRequest,
           current.session == context.session, current.requestID == self.nextModelCatalogRequestID
        {
            await current.task.value
        }
        #else
        await self.presentationModelCatalogRead(session: context.session).value
        #endif
        guard self.isCurrentBootstrap(context) else { return }
        // An optional progress fetch may already have reported a required Gateway update.
        if self.errorText != OpenClawChatTransportUpgradeMessage.progressCardAgentScope {
            self.errorText = nil
        }
        guard self.chatLoadFailure != nil, self.liveUpdatesError != nil,
              await self.transport.hasLiveConnection() != false, self.isCurrentBootstrap(context),
              self.chatLoadFailure != nil, let error = self.liveUpdatesError else { return }
        self.reportChatLoadFailure(error, catchingUp: self.hasTranscriptContent)
    }

    /// The open chat's key when its row alone can be refreshed. One whole read after a lost connection or a
    /// gap in the events finds what changed meanwhile; after that, events keep the other rows current.
    var openChatRowKey: String? {
        #if os(iOS)
        guard self.sidebarData == nil, self.rosterReadsInFlight == 0, let key = self.activeSessionEntry()?.key,
              self.hasAppliedLiveSessions, self.hasWholeRoster,
              OpenClawChatSessionKey.agentID(from: key) != nil
        else { return nil }
        return key
        #else
        return nil
        #endif
    }

    private func listSessions(limit: Int?, openChatKey: String?, agentID: String?) async throws
        -> (response: OpenClawChatSessionsListResponse, openChatKey: String?)
    {
        if let openChatKey {
            let page = try await self.transport.listSessions(
                limit: 5, search: openChatKey, archived: false, agentID: agentID)
            if page.sessions.count < 5 || page.sessions.contains(where: { $0.key == openChatKey }) {
                return (page, openChatKey)
            }
        }
        self.rosterReadsInFlight += 1
        defer { self.rosterReadsInFlight -= 1 }
        return try await (
            self.transport.listSessions(limit: limit, search: nil, archived: false, agentID: agentID), nil)
    }

    func fetchSessions(limit: Int?, sessionSnapshot: SessionSnapshot? = nil, openChatOnly: Bool = false) async {
        self.nextSessionsFetchRequestID &+= 1
        let sessionsFetchRequestID = self.nextSessionsFetchRequestID
        let session = sessionSnapshot ?? self.currentSessionSnapshot()
        let target = modelPatchTarget(
            sessionKey: session.key,
            canonicalSessionKey: self.isCurrentSession(session) ? currentSessionEntry()?.key : nil,
            agentID: session.deliveryAgentID,
            sessionRoutingContract: session.sessionRoutingContract)
        var overlappingSuccessfulSettingsPatchRequestID: UInt64?
        // Request IDs start at one, so zero represents no earlier success.
        var pendingSettingsPatchOverlapBaseline: UInt64?
        while true {
            await self.waitForPendingSessionSettings(for: target)
            if let pendingBaseline = pendingSettingsPatchOverlapBaseline {
                let completedRequestID = self.lastSuccessfulSettingsPatchRequestIDsByTarget[target] ?? 0
                if completedRequestID != pendingBaseline {
                    overlappingSuccessfulSettingsPatchRequestID = completedRequestID
                }
                pendingSettingsPatchOverlapBaseline = nil
            }
            if let sessionSnapshot, !self.isCurrentSession(sessionSnapshot) {
                return
            }
            let metadataGeneration = self.sessionMetadataGeneration
            let accessRevision = self.sessionAccessRevision
            let settingsPatchRevision = self.settingsPatchRevisionsByTarget[target, default: 0]
            let successfulSettingsPatchRequestID = self.lastSuccessfulSettingsPatchRequestIDsByTarget[target]
            let sidebarRead = self.sidebarData?.beginRead()
            let res: OpenClawChatSessionsListResponse
            let openChatKey: String?
            do {
                (res, openChatKey) = try await self.listSessions(
                    limit: limit,
                    openChatKey: openChatOnly ? self.openChatRowKey : nil,
                    agentID: session.deliveryAgentID)
            } catch {
                guard self.isCurrentSession(session), metadataGeneration == self.sessionMetadataGeneration else {
                    return
                }
                if self.outbox != nil, self.healthOK, !self.hasCurrentSessionMetadata {
                    applyTransportHealth(false)
                }
                return
            }
            if let sessionSnapshot, !self.isCurrentSession(sessionSnapshot) {
                return
            }
            guard sessionsFetchRequestID > self.latestAppliedSessionsFetchRequestID else { return }
            // A list that straddles a patch or reconnect is stale. Retry in this
            // owner so bootstrap cannot discard its only authoritative refresh.
            guard metadataGeneration == self.sessionMetadataGeneration,
                  accessRevision == self.sessionAccessRevision
            else {
                overlappingSuccessfulSettingsPatchRequestID = nil
                pendingSettingsPatchOverlapBaseline = nil
                continue
            }
            guard settingsPatchRevision == self.settingsPatchRevisionsByTarget[target, default: 0],
                  self.inFlightSettingsPatchCountsByTarget[target] == nil
            else {
                let completedRequestID = self.lastSuccessfulSettingsPatchRequestIDsByTarget[target]
                if let completedRequestID,
                   completedRequestID != successfulSettingsPatchRequestID
                {
                    overlappingSuccessfulSettingsPatchRequestID = completedRequestID
                }
                if self.inFlightSettingsPatchCountsByTarget[target] != nil {
                    pendingSettingsPatchOverlapBaseline = completedRequestID ?? 0
                }
                continue
            }
            if let sidebarData, sidebarRead?.scope != sidebarData.scopeRevision { continue }
            self.latestAppliedSessionsFetchRequestID = sessionsFetchRequestID
            self.rosterClock = .init(timestamp: res.ts, activityExpiresAt: res.activityExpiresAt)
            let organized = OpenClawChatSessionListOrganizer.organize(res.sessions)
            for session in organized {
                self.unreadPatchGuard.observe(
                    key: self.sessionMutationIdentity(
                        for: session.key,
                        listedKey: session.key,
                        agentID: session.agentId),
                    unread: session.unread)
            }
            if let sidebarData, let sidebarRead {
                // Keep wire order in live Mac membership, not in the offline cache.
                sidebarData.receive(res.sessions, read: sidebarRead, replacingAgent: session.deliveryAgentID ?? "")
            } else {
                var rows = organized
                if let openChatKey {
                    rows = OpenClawChatSessionListOrganizer.organize(
                        self.sessions.filter { $0.key != openChatKey } + organized.filter { $0.key == openChatKey })
                }
                self.sessions = self.applyingLocalUnreadOverrides(to: rows)
            }
            let parent = self.currentSessionEntry() ?? self.retainedActiveSession
            self.observeActivityChildren(
                page: organized,
                parentKey: parent?.key ?? self.sessionKey,
                advertised: parent?.childSessions ?? [])
            self.sessionDefaults = res.defaults
            self.restoreOverlappingSettingsPatch(
                requestID: overlappingSuccessfulSettingsPatchRequestID,
                target: target)
            self.hasAppliedLiveSessions = true
            self.syncSelectedModel()
            syncThinkingLevelOptions()
            if openChatKey == nil {
                self.hasWholeRoster = true
            }
            self.readySessionMetadataGeneration = metadataGeneration
            #if os(iOS)
            self.confirmMediaAccess(from: res.sessions)
            #endif
            self.syncSessionReactions()
            if self.healthOK {
                reconcilePendingOutboxBranchScopes()
            }
            await self.saveFetchedSessions(
                organized,
                isWholeRoster: openChatKey == nil,
                isCutOff: res.hasMore == true && limit ?? .max < Self.sessionListFetchLimit,
                session: session)
            return
        }
    }

    private func restoreOverlappingSettingsPatch(requestID: UInt64?, target: ModelPatchTarget) {
        guard let requestID,
              self.lastSuccessfulSettingsPatchRequestIDsByTarget[target] == requestID
        else { return }

        // A post-patch list retry may still carry the pre-patch row. Preserve
        // only the route whose patch overlapped this fetch.
        let patchResult = self.lastSuccessfulSettingsPatchResultsByTarget[target]
        let resultKey = patchResult?.key ?? target.canonicalSessionKey
        if let selectionID = self.lastSuccessfulModelSelectionIDsByTarget[target] {
            self.applySuccessfulModelSelection(
                selectionID,
                target: target,
                sessionEntryKey: resultKey,
                syncSelection: false,
                patchResult: patchResult)
        } else if let thinkingLevel = patchResult?.thinkingLevel,
                  self.lastSuccessfulThinkingOverrideClearedByTarget[target] != true
        {
            self.updateCurrentSessionThinkingLevel(thinkingLevel, sessionKey: resultKey)
        }
        if self.lastSuccessfulThinkingOverrideClearedByTarget[target] == true {
            self.updateCurrentSessionThinkingLevel(nil, sessionKey: resultKey)
        }
        if let patchResult {
            self.applyModelControlPatchResult(
                patchResult,
                sessionKey: resultKey,
                fastOverrideCleared: self.lastSuccessfulFastOverrideClearedByTarget[target] == true,
                verboseOverrideCleared: self.lastSuccessfulVerboseOverrideClearedByTarget[target] == true)
        }
    }

    private func applySessionSwitch(
        to sessionKey: String,
        intent: SessionSwitchIntent,
        newChat: (draft: NewChatDraft, composer: NewChatComposer?)? = nil,
        agentID: String? = nil,
        cachedMessages: [OpenClawChatMessage]? = nil,
        recentPage: (page: OpenClawChatRecentPage, messageIDs: Set<UUID>)? = nil)
    {
        let next = sessionKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !next.isEmpty else { return }
        if let pending = self.pendingCachedSelection {
            if cachedMessages == nil, intent == .externalSync, next == pending.key { return }
            self.pendingCachedSelection = nil
            if cachedMessages == nil { pending.task.cancel() }
        }
        let encodedAgentID = OpenClawChatSessionKey.agentID(from: next)?.lowercased()
        let requestedAgentID = agentID?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let nextAgentID = encodedAgentID == nil && requestedAgentID?.isEmpty == false ? requestedAgentID : nil
        if let encodedAgentID, let requestedAgentID, encodedAgentID != requestedAgentID {
            self.errorText = String(localized: "Couldn’t open this chat. Refresh and try again.")
            return
        }
        guard next != self.sessionKey || nextAgentID != self.explicitSessionAgentID else {
            if intent == .externalSync {
                self.deferredExternalSessionKey = nil
            }
            return
        }
        let scopedTransport = nextAgentID.flatMap { self.defaultTransport.scoped(toAgentID: $0) }
        if nextAgentID != nil, scopedTransport == nil {
            self.errorText = String(localized: "Couldn’t open this chat. Reconnect and try again.")
            return
        }
        if newChat?.composer == nil, self.isAttachmentOwnerPinned {
            switch intent {
            case .externalSync:
                self.deferredExternalSessionKey = next
            case .userInitiated:
                self.errorText = String(
                    localized: "Remove attachments or wait for delivery to resolve before switching chats.")
            }
            return
        }
        self.deferredExternalSessionKey = nil
        let preservesTranscript = self.canRetainTranscriptPresentation(
            sessionKey: next,
            agentID: nextAgentID ?? encodedAgentID ?? self.activeAgentId,
            routingContract: self.sessionRoutingContract)
        #if os(iOS)
        let deliveryAgentID = nextAgentID ?? encodedAgentID ?? self.activeAgentId
        if cachedMessages == nil, intent == .externalSync, !preservesTranscript, !self.usesWebConversation,
           self.currentSessionSnapshot().deliveryAgentID == deliveryAgentID, let transcriptCache
        {
            let source = self.currentSessionSnapshot()
            let cacheAgentID = Self.transcriptCacheAgentID(sessionKey: next, agentID: deliveryAgentID)
            let candidate = self.recentPageForSelection?(next)
            let task = Task.detached(priority: .userInitiated) { [weak self] in
                guard !Task.isCancelled else { return }
                let selection = await transcriptCache.selection(
                    sessionKey: next, agentID: cacheAgentID, recentPage: candidate)
                await MainActor.run { [weak self] in
                    guard !Task.isCancelled, let self, self.isCurrentSession(source) else { return }
                    let recent = selection.page == nil || self.recentPageForSelection?(next) != selection.page
                        ? [] : selection.recent
                    self.applySessionSwitch(
                        to: next,
                        intent: .externalSync,
                        cachedMessages: selection.saved + recent,
                        recentPage: selection.page.map { ($0, Set(recent.map(\.id))) })
                }
            }
            self.pendingCachedSelection = (next, task)
            return
        }
        #endif
        self.prepareComposerForSessionSwitch(to: next, agentID: nextAgentID, newChat: newChat)
        self.advanceSessionGeneration()
        self.clearSessionOwnedState(preservingTranscriptPresentation: preservesTranscript)
        if self.currentSessionSnapshot().deliveryAgentID != (nextAgentID ?? encodedAgentID ?? self.activeAgentId) {
            if self.sidebarData == nil { self.sessions = [] }
            self.hasAppliedLiveSessions = false
            self.swarmEnabled = false
            self.resetSwarmProgress()
        }
        self.explicitSessionAgentID = nextAgentID
        self.scopedSessionTransport = scopedTransport
        self.sessionKey = next
        self.adoptOpenedRow()
        self.restoreComposerAfterSessionSwitch()
        if let composer = newChat?.composer { self.restoreNewChatComposer(composer) }
        if intent == .userInitiated {
            self.onSessionChanged?(next)
        }
        if !self.isApplyingWebSession, let context = self.webConversationContext {
            self.webConversation?.navigate?(context, intent == .userInitiated ? .user : .synchronization)
        }
        if let cachedMessages, !cachedMessages.isEmpty {
            self.displayedRecentPage = recentPage
            self.paintCachedTranscript(cachedMessages, session: self.currentSessionSnapshot())
        }
        self.startBootstrap(sessionKey: next, transcriptAlreadyRead: cachedMessages != nil)
    }

    func applyDeferredExternalStateIfReady() {
        guard !isAttachmentOwnerPinned else { return }
        if let identity = deferredDeliveryIdentity {
            self.deferredDeliveryIdentity = nil
            self.syncDeliveryIdentity(
                activeAgentId: identity.activeAgentID,
                sessionRoutingContract: identity.sessionRoutingContract)
        }
        guard let sessionKey = deferredExternalSessionKey else { return }
        self.deferredExternalSessionKey = nil
        self.applySessionSwitch(to: sessionKey, intent: .externalSync)
    }

    /// Adopts a freshly created session key: full composer-preserving switch plus
    /// session-owned state reset. Module-internal so the session-actions extension
    /// does not need access to the private switch members.
    func adoptCreatedSession(_ next: String) {
        self.prepareComposerForSessionSwitch(to: next)
        self.advanceSessionGeneration()
        self.clearSessionOwnedState()
        self.explicitSessionAgentID = nil
        self.scopedSessionTransport = nil
        self.sessionKey = next
        self.restoreComposerAfterSessionSwitch()
        self.onSessionChanged?(next)
        if let context = self.webConversationContext { self.webConversation?.navigate?(context, .user) }
        self.errorText = nil
        self.startBootstrap()
    }

    /// Clears state owned by the current session/agent before a new identity can consume events.
    func clearSessionOwnedState(preservingTranscriptPresentation: Bool = false) {
        #if os(iOS)
        self.resolvedFailureRunID = nil
        #endif
        self.resetSessionPullRequests()
        self.activityChildren = ChatActivityChildren()
        self.goalActivity = ChatGoalActivity()
        let retained = preservingTranscriptPresentation ? self.retainedTranscriptPresentation : []
        if !preservingTranscriptPresentation {
            self.transcriptPresentationTarget = nil
            self.displayedRecentPage = nil
            self.recentPageDenied = false
        }
        self.historyDeltaMessageIDs = []
        self.historyRouteLocalUserEchoIDs = []
        self.historyRequiresCanonicalReplacement = false
        self.historyCutsTranscript = false
        self.isReplacingPagedHistory = false
        self.resetOlderHistory()
        self.clearCachedFullMessages()
        self.resetSessionReactions()
        self.sessionPresence.resetChat()
        self.invalidateComposerCapabilities(switchingChat: true)
        self.modelSelectionID = Self.defaultModelSelectionID
        self.modelAvailabilityIsSessionScoped = false
        self.invalidateModelChoices()
        self.modelSelectionPolicy = nil
        self.modelCatalogIssue = nil
        self.narration = ChatNarration()
        replaceMessages(retained)
        self.isShowingCachedTranscript = !retained.isEmpty
        self.hasAppliedLiveHistory = false
        self.retainedActiveSession = nil
        self.pendingLocalUserEchoMessageIDsByRunID.removeAll()
        self.runMessageScopesByRunID.removeAll()
        self.provisionalFinalMessagesByID.removeAll()
        self.shownReply = nil
        self.sideQuestionIDsByReplyID.removeAll()
        resetOutboxPresentationForSessionSwitch()
        self.sessionId = nil
        self.clearStreamingActivity()
        self.clearProgressCard()
        self.updateActiveSessionRunWithoutChatSnapshot(false)
        self.activeSessionRunIDs = []
        self.clearLiveRunStates()
        self.unconfirmedStopRunIDs.removeAll()
        self.stoppedToolRunIDs.removeAll()
        resetSlashCommandCatalog()
        self.sessionBranches = []
        self.isLoadingSessionBranches = false
        self.sessionBranchSwitchActivity = nil
        clearPendingRuns()
    }

    func clearPreviousTranscriptState() {
        self.replyTarget = nil
        self.runMessageScopesByRunID.removeAll()
        self.provisionalFinalMessagesByID.removeAll()
        self.sideQuestionIDsByReplyID.removeAll()
        self.narration = ChatNarration()
    }

    func performReset() async {
        let session = self.currentSessionSnapshot()
        self.isLoading = true
        self.errorText = nil

        do {
            try await self.transport.resetSession(sessionKey: session.key)
        } catch {
            guard self.isCurrentSession(session) else { return }
            self.isLoading = false
            self.reportFailure(String(localized: "Couldn’t reset this chat."), error, while: "reset chat")
            return
        }

        guard self.isCurrentSession(session) else { return }
        self.clearPreviousTranscriptState()
        self.shownReply = nil
        self.invalidateHistoryCursor(replacingCanonicalHistory: true)
        self.startBootstrap()
    }

    func performCompact() async {
        guard !self.isCompacting else { return }
        guard !self.isSending, !hasBlockingRunActivity, !self.isAborting else {
            self.errorText = String(localized: "Wait for the reply to finish before compacting this chat.")
            return
        }
        if let lastCompactAt,
           Date().timeIntervalSince(lastCompactAt) < compactCooldown
        {
            self.errorText = String(localized: "Wait a moment before compacting this chat again.")
            return
        }

        let session = self.currentSessionSnapshot()
        self.isCompacting = true
        self.isLoading = true
        self.errorText = nil
        defer {
            self.isCompacting = false
        }

        do {
            try await self.transport.compactSession(sessionKey: session.key)
        } catch {
            guard self.isCurrentSession(session) else { return }
            self.isLoading = false
            self.errorText = String(localized: "Couldn’t compact this chat.")
            let nsError = error as NSError
            chatUILogger.error(
                "compact failed domain=\(nsError.domain, privacy: .public) code=\(nsError.code, privacy: .public)")
            chatUILogger.error("compact details=\(String(describing: error), privacy: .private)")
            return
        }

        guard self.isCurrentSession(session) else { return }
        lastCompactAt = Date()
        self.invalidateHistoryCursor(replacingCanonicalHistory: true)
        self.startBootstrap()
    }

    private func reserveModelSelection(_ selectionID: String) -> ModelSelectionRequest? {
        let next = self.normalizedSelectionID(selectionID)
        guard next != self.modelSelectionID else { return nil }

        let session = self.currentSessionSnapshot()
        let sessionEntryKey = currentSessionEntry()?.key
        let target = modelPatchTarget(
            sessionKey: session.key,
            canonicalSessionKey: sessionEntryKey,
            agentID: session.deliveryAgentID,
            sessionRoutingContract: session.sessionRoutingContract)
        let requestID = self.reserveSessionSettingsRequest(for: target)
        let nextModelRef = self.modelRef(forSelectionID: next)
        self.optimisticSettingsLanes[target, default: .init()].latestModelRequestID = requestID
        self.modelSelectionID = next
        syncThinkingLevelOptions()
        self.errorText = nil
        var request = ModelSelectionRequest(
            id: requestID,
            target: target,
            session: session,
            sessionEntryKey: sessionEntryKey,
            selectionID: next,
            modelRef: nextModelRef)
        #if os(iOS)
        request.failureRunID = self.replyFailure?.latest.runID
        #endif
        return request
    }

    private func performSelectModel(
        _ request: ModelSelectionRequest,
        routeLease: OpenClawChatSessionSettingsRouteLease?) async
    {
        do {
            guard let routeLease else { throw OpenClawChatTransportSendError.notDispatched }
            let patch = OpenClawChatSessionSettingsPatch(model: .some(request.modelRef))
            let patchResult = try await Self.retryingOnce { try await routeLease.patchSessionSettings(
                request.target.canonicalSessionKey, request.target.agentID, patch) }
            self.lastSuccessfulSettingsPatchRequestIDsByTarget[request.target] = request.id
            self.recordSuccessfulModelPatch(
                selectionID: request.selectionID,
                patchResult: patchResult,
                target: request.target)
            let isLatest = request.id == self.optimisticSettingsLanes[request.target]?.latestModelRequestID
            self.optimisticSettingsLanes[request.target]?.hasUnappliedModelPatch = !isLatest
            guard isLatest else { return }
            self.applySuccessfulModelSelection(
                request.selectionID,
                target: request.target,
                sessionEntryKey: patchResult?.key ?? request.sessionEntryKey,
                syncSelection: self.isCurrentSession(request.session),
                patchResult: patchResult)
            #if os(iOS)
            if self.isCurrentSession(request.session), let runID = request.failureRunID,
               self.replyFailure?.latest.runID == runID
            {
                self.resolvedFailureRunID = runID
            }
            #endif
            self.modelPickerStore.recordRecent(request.selectionID)
            self.modelPickerRecents = self.modelPickerStore.recents
        } catch {
            guard let lane = self.optimisticSettingsLanes[request.target],
                  request.id == lane.latestModelRequestID else { return }
            let rollbackSelectionID = self.lastSuccessfulModelSelectionIDsByTarget[request.target]
                ?? Self.defaultModelSelectionID
            if lane.hasUnappliedModelPatch {
                self.optimisticSettingsLanes[request.target]?.hasUnappliedModelPatch = false
                self.applySuccessfulModelSelection(
                    rollbackSelectionID,
                    target: request.target,
                    sessionEntryKey: request.sessionEntryKey,
                    syncSelection: self.isCurrentSession(request.session),
                    patchResult: self.lastSuccessfulSettingsPatchResultsByTarget[request.target])
            }
            guard self.isCurrentSession(request.session) else { return }
            self.modelSelectionID = rollbackSelectionID
            syncThinkingLevelOptions()
            self.reportModelChangeFailure(error, selectionID: request.selectionID)
        }
    }

    func reserveSessionSettingsRequest(for target: ModelPatchTarget) -> UInt64 {
        self.nextSessionSettingsRequestID &+= 1
        self.settingsPatchRevisionsByTarget[target, default: 0] &+= 1
        self.inFlightSettingsPatchCountsByTarget[target, default: 0] += 1
        return self.nextSessionSettingsRequestID
    }

    func enqueueSessionSettingsPatch(
        requestID: UInt64,
        target: ModelPatchTarget,
        mayFinishAfterSend: Bool = false,
        operation: @escaping @MainActor (OpenClawChatSessionSettingsRouteLease?) async -> Void)
    {
        let rosterOwner = self.sidebarData
        let rosterScope = rosterOwner?.scopeRevision
        let rosterTarget = rosterOwner?.row(
            key: target.canonicalSessionKey, agentID: target.agentID ?? self.currentSessionSnapshot().deliveryAgentID)
        let previousPatchTail = self.settingsPatchTailsByTarget[target]
        let previousTail = previousPatchTail?.task
        let previousRouteLeaseTask = previousPatchTail?.routeLeaseTask
        // Task scheduling is not FIFO. Chain lease capture separately so a
        // reconnect cannot give an older mutation a newer route than its successor.
        let draftLease = self.newChatDraftSettingsLease(for: target)
        let routeLeaseTask = Task<OpenClawChatSessionSettingsRouteLease?, Never> { [weak self] in
            _ = await previousRouteLeaseTask?.value
            if let draftLease { return draftLease }
            return await self?.transport.acquireSessionSettingsRouteLease()
        }
        let task = Task { [weak self] in
            let routeLease = await routeLeaseTask.value
            await previousTail?.value
            guard let self else { return }
            await operation(routeLease)
            rosterOwner?.settleSettingsWrite(target: rosterTarget, scope: rosterScope)
            self.endSettingsPatch(for: target)
            if self.settingsPatchTailsByTarget[target]?.requestID == requestID {
                self.settingsPatchTailsByTarget.removeValue(forKey: target)
            }
        }
        self.settingsPatchTailsByTarget[target] = SettingsPatchTail(
            requestID: requestID,
            routeLeaseTask: routeLeaseTask,
            task: task,
            requiredBeforeSend: mayFinishAfterSend ? previousPatchTail?.requiredBeforeSend : task)
    }

    private func endSettingsPatch(for target: ModelPatchTarget) {
        self.settingsPatchRevisionsByTarget[target, default: 0] &+= 1
        let remaining = max(0, (inFlightSettingsPatchCountsByTarget[target] ?? 0) - 1)
        if remaining == 0 {
            self.inFlightSettingsPatchCountsByTarget.removeValue(forKey: target)
            // Rollback baselines belong to one contiguous settings lane. Once
            // drained, the next authoritative session snapshot owns state.
            self.acceptedSettingsPatchResultsByTarget.removeValue(forKey: target)
            self.acceptedPreferredThinkingLevelsByTarget.removeValue(forKey: target)
            self.acceptedExplicitThinkingPreferencesByTarget.removeValue(forKey: target)
            self.acceptedThinkingOverrideClearedByTarget.removeValue(forKey: target)
            self.acceptedVerboseLevelsByTarget.removeValue(forKey: target)
            self.acceptedFastModesByTarget.removeValue(forKey: target)
            self.clearOptimisticSettingsLane(for: target)
            self.settingsPatchWaitersByTarget.removeValue(forKey: target)?.values.forEach { $0.resume() }
            return
        }
        self.inFlightSettingsPatchCountsByTarget[target] = remaining
    }

    func waitForPendingSessionSettings(for target: ModelPatchTarget, atMost bound: Duration? = nil) async {
        guard self.inFlightSettingsPatchCountsByTarget[target] != nil else { return }
        let id = UUID()
        let timeout = bound.map { bound in
            Task {
                try await Task.sleep(for: bound)
                self.settingsPatchWaitersByTarget[target]?.removeValue(forKey: id)?.resume()
            }
        }
        await withCheckedContinuation { continuation in
            self.settingsPatchWaitersByTarget[target, default: [:]][id] = continuation
        }
        timeout?.cancel()
        if bound != nil {
            // Preferences may settle after a live send. Permission and tool changes may not.
            await self.settingsPatchTailsByTarget[target]?.requiredBeforeSend?.value
        }
    }

    func syncSelectedModel() {
        #if os(iOS)
        let currentSession = self.activeSessionEntry()
        #else
        let currentSession = currentSessionEntry()
        #endif
        let target = currentModelPatchTarget()
        let explicitModelID = self.normalizedModelSelectionID(
            currentSession?.model,
            provider: currentSession?.modelProvider)
        let defaults = self.modelPickerDefault
        let defaultModelID = self.normalizedModelSelectionID(defaults.model, provider: defaults.provider)
        if self.lastSuccessfulModelSelectionIDsByTarget[target] == Self.defaultModelSelectionID,
           explicitModelID == defaultModelID
        {
            self.modelSelectionID = Self.defaultModelSelectionID
            return
        }
        let selectionID = explicitModelID ?? Self.defaultModelSelectionID
        self.lastSuccessfulModelSelectionIDsByTarget[target] = selectionID
        self.modelSelectionID = selectionID
    }

    private func normalizedSelectionID(_ selectionID: String) -> String {
        ChatPayloadDecoding.trimmedNonEmptyString(selectionID) ?? Self.defaultModelSelectionID
    }

    func normalizedModelSelectionID(_ modelID: String?, provider: String? = nil) -> String? {
        guard let trimmed = ChatPayloadDecoding.trimmedNonEmptyString(modelID) else { return nil }
        if let choice = self.modelChoice(modelID: trimmed, provider: provider) { return choice.selectionID }
        if let provider = ChatPayloadDecoding.trimmedNonEmptyString(provider) {
            return Self.providerQualifiedModelSelectionID(modelID: trimmed, provider: provider)
        }
        return trimmed
    }

    private func modelRef(forSelectionID selectionID: String) -> String? {
        let normalized = self.normalizedSelectionID(selectionID)
        return normalized == Self.defaultModelSelectionID ? nil : normalized
    }

    private func applySuccessfulModelSelection(
        _ selectionID: String,
        target: ModelPatchTarget,
        sessionEntryKey: String?,
        syncSelection: Bool,
        patchResult: OpenClawChatModelPatchResult? = nil)
    {
        let modelStateKey = sessionEntryKey ?? target.canonicalSessionKey
        let capturedAgentID = OpenClawChatSessionKey.agentID(from: target.canonicalSessionKey) ?? target.agentID
        if self.sidebarData != nil {
            // A global ACK can outlive an explicit owner switch without changing the Gateway's default agent.
            if modelStateKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "global",
               capturedAgentID != self.currentSessionSnapshot().deliveryAgentID { return }
        } else if target.canonicalSessionKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "global",
                  let targetAgentID = target.agentID, targetAgentID != activeAgentId
        {
            return
        }
        let resolved: (modelID: String?, modelProvider: String?) = if selectionID == Self.defaultModelSelectionID {
            (modelID: nil, modelProvider: nil)
        } else if let model = patchResult?.model {
            (modelID: model, modelProvider: patchResult?.modelProvider)
        } else {
            self.resolvedSessionModelIdentity(forSelectionID: selectionID)
        }
        updateCurrentSessionModel(
            modelID: resolved.modelID,
            modelProvider: resolved.modelProvider,
            sessionKey: modelStateKey,
            agentID: capturedAgentID,
            syncSelection: syncSelection)
        updateCurrentSessionThinkingLevels(patchResult?.thinkingLevels, sessionKey: modelStateKey)
        if syncSelection,
           !self.prefersExplicitThinkingLevel,
           Self.normalizedThinkingLevel(self.preferredThinkingLevel) != "ultra",
           let thinkingLevel = Self.normalizedThinkingLevel(patchResult?.thinkingLevel)
        {
            self.preferredThinkingLevel = thinkingLevel
        }
        if let thinkingLevel = Self.normalizedThinkingLevel(patchResult?.thinkingLevel) {
            updateCurrentSessionThinkingLevel(thinkingLevel, sessionKey: modelStateKey)
        }
        if syncSelection {
            syncThinkingLevelOptions()
        }
    }

    private func recordSuccessfulModelPatch(
        selectionID: String,
        patchResult: OpenClawChatModelPatchResult?,
        target: ModelPatchTarget)
    {
        self.lastSuccessfulModelSelectionIDsByTarget[target] = selectionID
        self.lastSuccessfulSettingsPatchResultsByTarget[target] = patchResult
        if let thinkingLevel = Self.normalizedThinkingLevel(patchResult?.thinkingLevel) {
            if self.acceptedExplicitThinkingPreferencesByTarget[target] == false {
                self.acceptedPreferredThinkingLevelsByTarget[target] = thinkingLevel
                self.confirmedThinkingPreference = PreferenceState(level: thinkingLevel, isExplicit: false)
            }
        }
        if let patchResult {
            let previous = self.acceptedSettingsPatchResultsByTarget[target]
            self.acceptedSettingsPatchResultsByTarget[target] = OpenClawChatModelPatchResult(
                key: patchResult.key ?? previous?.key,
                modelProvider: patchResult.modelProvider ?? previous?.modelProvider,
                model: patchResult.model ?? previous?.model,
                thinkingLevel: Self.normalizedThinkingLevel(patchResult.thinkingLevel) ?? previous?.thinkingLevel,
                thinkingLevels: patchResult.thinkingLevels ?? previous?.thinkingLevels,
                fastMode: patchResult.fastMode ?? previous?.fastMode,
                effectiveFastMode: patchResult.effectiveFastMode ?? previous?.effectiveFastMode,
                verboseLevel: patchResult.verboseLevel ?? previous?.verboseLevel)
        }
        self.completedModelPatchTargets.insert(target)
    }

    private func resolvedSessionModelIdentity(forSelectionID selectionID: String)
        -> (modelID: String?, modelProvider: String?)
    {
        guard let modelRef = modelRef(forSelectionID: selectionID) else {
            return (nil, nil)
        }
        if let choice = modelChoices.first(where: { $0.selectionID == modelRef }) {
            return (choice.modelID, ChatPayloadDecoding.trimmedNonEmptyString(choice.provider))
        }
        return (modelRef, nil)
    }
}
