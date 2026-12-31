import Foundation
import Observation
import OpenClawChatUI
import OpenClawProtocol
import UIKit

@MainActor
@Observable
final class IOSChatViewModelOwner {
    struct ActiveSessionPresentation: Equatable {
        struct Header: Equatable {
            let isMain: Bool
            let title: String?
            let project: String?

            init(_ entry: OpenClawChatSessionEntry) {
                self.isMain = entry.isMain == true
                self.title = SessionPresentation.title(entry, includesRoutingFallback: false)
                self.project = ChatSessionSidebarModel.projectName(for: entry)
            }
        }

        /// A checkout may exist without a branch name.
        struct Checkout: Equatable {
            let branch: String?
            let hasActiveRun: Bool
        }

        let target: OpenClawChatSessionTarget
        let isMain: Bool
        let reasoningVisible: Bool
        let header: Header?
        let checkout: Checkout?

        @MainActor
        init(_ model: OpenClawChatViewModel) {
            let current = model.currentSessionEntry()
            let active = current ?? model.activeSessionEntry()
            self.target = model.currentSessionTarget
            self.isMain = current?.isMain == true
            self.reasoningVisible = active?.reasoningLevel == "on"
            self.header = active.map(Header.init)
            if let current, current.worktree != nil || current.repository != nil {
                self
                    .checkout = Checkout(
                        branch: current.worktree?.branch ?? current.repository?["branch"]?.value as? String,
                        hasActiveRun: current.hasActiveRun == true)
            } else {
                self.checkout = nil
            }
        }
    }

    private var activeSessionFacts: ActiveSessionPresentation?

    var activeSessionPresentation: ActiveSessionPresentation? {
        guard let facts = self.activeSessionFacts,
              facts.target == self.viewModel?.currentSessionTarget else { return nil }
        return facts
    }

    private(set) var viewModel: OpenClawChatViewModel?
    private(set) var presentationID = UUID()
    private(set) var ownerID = ""
    private(set) var presentationAgentID = "main"
    private(set) var presentationAgentName = "Main"
    private(set) var presentationAgentBadge = "M"
    private(set) var presentationAgentAvatar: UIImage?
    private(set) var hasVerifiedOfflineRoutingIdentity = false
    private var transportAgentID = ""
    private var routingContract = ""
    @ObservationIgnored private var infoCatalogs: [ChatInfoCatalog] = []

    func infoCatalog(for visit: ChatInfoVisit, profileID: String?) -> ChatInfoCatalog {
        let scope = ChatInfoCatalog.Scope(
            target: visit.catalogTarget,
            isProfile: visit.isProfile,
            sessionID: visit.model.sessionId ?? visit.model.activeSessionEntry()?
                .sessionId,
            profileID: profileID,
            gatewayID: visit.catalogGatewayID)
        if let existing = self.infoCatalogs.first(where: { $0.scope == scope }) { return existing }
        let catalog = ChatInfoCatalog(scope: scope)
        if self.infoCatalogs.count == 8 { self.infoCatalogs.removeFirst() }
        self.infoCatalogs.append(catalog)
        return catalog
    }

    private var wasConnected = false
    @ObservationIgnored private var needsInitialLoad = false
    @ObservationIgnored private var recoveriesBeforeReconnect: UInt64 = 0
    @ObservationIgnored private var hydratedComposerModel: (@MainActor () -> OpenClawChatViewModel?)?
    // The same chat can acquire its first connection inputs without replacing the
    // model. A pending desktop must see isCurrent change when that sync finishes.
    private var controlUIInputs: GatewayConnectConfig.ControlUIInputs?
    @ObservationIgnored private var isObservingPendingSend = false

    private var hasPendingSend: Bool {
        guard let viewModel else { return false }
        return viewModel.isSubmittingDraft || viewModel.pendingRunCount > 0
    }

    @discardableResult
    static func startNewChat(
        in chat: OpenClawChatViewModel?,
        appModel: NodeAppModel?,
        selecting agentID: String? = nil,
        focusComposer: Bool = false) -> Bool
    {
        guard let appModel else { return false }
        if let chat, appModel.startNewChatDraft(
            in: chat,
            selecting: agentID,
            focusComposer: focusComposer || (agentID == nil && UIDevice.current.userInterfaceIdiom == .phone))
        {
            return true
        }
        self.reportNewChatFailure(in: chat, appModel: appModel)
        return false
    }

    static func reportNewChatFailure(in chat: OpenClawChatViewModel?, appModel: NodeAppModel) {
        let message = if chat?.isAttachmentOwnerPinned == true {
            String(
                localized: "Remove attachments or wait for delivery to resolve before starting a new chat.")
        } else if !appModel.canStartNewChat, appModel.showsGatewayAgentRosterRetry {
            String(localized: "Couldn’t load agents. Open the sidebar and retry.")
        } else if appModel.hasEmptyGatewayAgentRoster {
            String(localized: "No agents available. Ask your administrator for access.")
        } else if appModel.isOperatorGatewayConnected, !appModel.canStartNewChat {
            String(localized: "Agents are loading. Wait a moment and try again.")
        } else {
            String(localized: "Couldn’t start a new chat. Try again.")
        }
        appModel.toasts.post(.failure(message))
    }

    func sync(appModel: NodeAppModel, restoring transcript: [OpenClawChatMessage]? = nil) {
        guard appModel.chatTranscriptCacheGatewayID == nil || appModel.hasPreparedClientDatabases else { return }
        self.viewModel?.attachmentOwnerActivityChanged()
        let ownerID = appModel.chatViewModelOwnerID
        let agentID = Self.transportAgentID(appModel.chatDeliveryAgentId ?? appModel.selectedAgentId ??
            appModel.gatewayDefaultAgentId)
        let routingContract = appModel.chatSessionRoutingContract ?? ""
        let connected = appModel.isOperatorGatewayConnected
        let controlUIInputs = appModel.activeGatewayConnectConfig?.controlUIInputs
        let authorityChanged = self.controlUIInputs != nil && controlUIInputs != nil &&
            self.controlUIInputs != controlUIInputs
        let reconnected = connected && !self.wasConnected
        if !connected, self.wasConnected {
            self.recoveriesBeforeReconnect = self.viewModel?.transportRecoveryCount ?? 0
        }
        self.wasConnected = connected
        if authorityChanged { self.viewModel?.retireQuestionAuthority() }
        if let viewModel, !viewModel.isQuestionAuthorityRetired, !authorityChanged,
           self.ownerID == ownerID, self.transportAgentID == agentID
        {
            if self.routingContract != routingContract {
                self.routingContract = routingContract
                viewModel.syncSessionRoutingContract(appModel.chatSessionRoutingContract)
            }
            viewModel.openedRow = appModel.chatSessionPreview(for: appModel.chatSessionKey)
            viewModel.syncSession(to: appModel.chatSessionKey)
            if !viewModel.isAttachmentOwnerPinned {
                self.capturePresentationIdentity(appModel: appModel)
            } else {
                self.refreshPresentationLook(appModel: appModel)
            }
            if let controlUIInputs { self.controlUIInputs = controlUIInputs }
            if self.needsInitialLoad {
                guard appModel.isSceneActive else { return }
                self.needsInitialLoad = false
                viewModel.load()
            } else if reconnected {
                let recovering = viewModel.transportRecoveryCount != self.recoveriesBeforeReconnect
                if viewModel.messages.isEmpty, viewModel.pendingRunCount == 0 {
                    if !recovering || !viewModel.hasAppliedLiveHistory { viewModel.refresh() }
                } else if !recovering {
                    viewModel.recoverAfterReconnect()
                }
            }
            return
        }
        let verifiedOffline = self.hasVerifiedOfflineRoutingIdentity && appModel.hasVerifiedChatOfflineRoutingIdentity
        let previousPresentation = self.isCurrent(appModel: appModel) && (controlUIInputs != nil || verifiedOffline)
            ? self.viewModel : nil
        let carriesDraft = previousPresentation?.sessionKey == appModel.chatSessionKey &&
            previousPresentation?.canCarryNewChatDraft == true
        guard carriesDraft || self.viewModel?.isAttachmentOwnerPinned != true else { return }
        let isDefaultAgentHydration = self.viewModel?.isQuestionAuthorityRetired == false &&
            self.ownerID == ownerID && self.controlUIInputs == controlUIInputs &&
            self.transportAgentID.isEmpty && !agentID.isEmpty &&
            self.viewModel?.sessionKey == appModel.chatSessionKey
        // Preserve the accepted turn and optimistic row until its captured run settles.
        if isDefaultAgentHydration, self.hasPendingSend,
           Self.transportAgentID(appModel.selectedAgentId).isEmpty,
           self.routingContract.isEmpty || self.routingContract == routingContract
        {
            self.observePendingSend(appModel: appModel)
            return
        }
        // Resolving the default agent replaces its transport without changing the draft's owner.
        let previousComposer = isDefaultAgentHydration ? self.viewModel : nil
        // Initial route hydration changes transport, but the same draft keeps its native editor.
        if previousComposer == nil { self.presentationID = UUID() }
        self.infoCatalogs.removeAll()
        self.viewModel?.detachTransport()
        self.ownerID = ownerID
        self.transportAgentID = agentID
        self.routingContract = routingContract
        self.controlUIInputs = controlUIInputs
        self.capturePresentationIdentity(appModel: appModel)
        let offlineStore = appModel.makeChatOfflineStore()
        let voiceNoteRecorder = appModel.voiceNoteRecorder
        let viewModel = OpenClawChatViewModel(
            sessionKey: appModel.chatSessionKey,
            transport: appModel.makeChatTransport(outboxGatewayID: offlineStore?.gatewayID),
            activeAgentId: agentID,
            sessionRoutingContract: appModel.chatSessionRoutingContract,
            displayProfileID: { [weak appModel] in
                guard let appModel, appModel.chatViewModelOwnerID == ownerID else { return nil }
                return appModel.sidebarProfileID ?? appModel.sidebarOwner?.profileID
            },
            attachmentOwnerIsActive: { [weak voiceNoteRecorder] in
                voiceNoteRecorder?.ownsPendingChatAttachment == true
            },
            transcriptCache: offlineStore,
            loadCachedSessions: { [weak appModel] agentID in
                await appModel?.loadCachedChatSessions(gatewayID: offlineStore?.gatewayID, agentID: agentID) ?? []
            },
            outbox: appModel.isScreenshotFixtureModeEnabled ? ScreenshotFixtureMode.queueMenuOutbox : offlineStore,
            onSessionChanged: { [weak appModel] sessionKey in
                appModel?.focusChatSession(sessionKey)
            },
            diagnosticsLog: { message in GatewayDiagnostics.log(message) })
        viewModel.recentPageForSelection = { [weak appModel] key in
            appModel?.liveRecentPage(for: key, ownerID: ownerID)
        }
        viewModel.confirmedRecentPage = { [weak appModel] key in
            await appModel?.confirmedRecentPage(for: key, ownerID: ownerID)
        }
        if let previousPresentation {
            viewModel.inheritNewChatDraft(from: previousPresentation)
            if controlUIInputs != nil { viewModel.inheritTranscriptPresentation(from: previousPresentation) }
        }
        viewModel.openedRow = appModel.chatSessionPreview(for: appModel.chatSessionKey)
        viewModel.agentPresentation = appModel.chatAgentPresentation()
        viewModel.statusStrip.toasts = appModel.toasts
        viewModel.allowsSessionSubmission = { [weak appModel, weak viewModel] in
            viewModel.flatMap { appModel?.allowsChatSubmission(in: $0) } ?? false
        }
        viewModel.allowsDraftSubmission = { [weak appModel, weak viewModel] _ in
            viewModel.flatMap { appModel?.allowsChatSubmission(in: $0, forDraft: true) } ?? false
        }
        viewModel.openNewChatDraft = { [weak appModel, weak viewModel] focusComposer in
            Self.startNewChat(in: viewModel, appModel: appModel, focusComposer: focusComposer)
        }
        self.viewModel = viewModel
        self.observeActiveSessionPresentation(viewModel)
        self.hydratedComposerModel = previousComposer?.handOffComposerDraft(to: viewModel)
        self.recoveriesBeforeReconnect = 0
        self.needsInitialLoad = transcript != nil
        if let transcript {
            viewModel.showRestoredTranscript(transcript)
        } else {
            viewModel.load()
        }
    }

    /// Keep roster changes out of the view's observation dependencies. One-shot tracking reads the
    /// settled session state after each change without keeping the old model or owner alive.
    private func observeActiveSessionPresentation(_ model: OpenClawChatViewModel) {
        let next = withObservationTracking {
            ActiveSessionPresentation(model)
        } onChange: { [weak self, weak model] in
            Task { @MainActor [weak self, weak model] in
                guard let self, let model, self.viewModel === model else { return }
                self.observeActiveSessionPresentation(model)
            }
        }
        if self.activeSessionFacts != next { self.activeSessionFacts = next }
    }

    private func observePendingSend(appModel: NodeAppModel) {
        guard !self.isObservingPendingSend else { return }
        self.isObservingPendingSend = true
        // A fast send can settle between SwiftUI updates, so the owner observes its release directly.
        withObservationTracking {
            _ = self.hasPendingSend
        } onChange: { [weak self, weak appModel] in
            Task { @MainActor in
                guard let self else { return }
                self.isObservingPendingSend = false
                guard let appModel else { return }
                self.sync(appModel: appModel)
            }
        }
    }

    func composerModelResolver() -> @MainActor () -> OpenClawChatViewModel? {
        guard let viewModel else { return { nil } }
        let presentationID = self.presentationID
        let modelID = ObjectIdentifier(viewModel)
        let capturedModel = viewModel.composerModelResolver()
        return { [weak self] in
            guard let self, self.presentationID == presentationID else { return nil }
            if self.viewModel.map(ObjectIdentifier.init) == modelID { return capturedModel() }
            // A keystroke can arrive after hydration replaces the model but before SwiftUI updates its binding.
            return self.hydratedComposerModel?()
        }
    }

    func isCurrent(appModel: NodeAppModel) -> Bool {
        self.ownerID == appModel.chatViewModelOwnerID &&
            self.controlUIInputs == appModel.activeGatewayConnectConfig?.controlUIInputs
    }

    private func capturePresentationIdentity(appModel: NodeAppModel) {
        let agentID = appModel.chatAgentId.trimmingCharacters(in: .whitespacesAndNewlines)
        self.presentationAgentID = agentID.isEmpty ? "main" : agentID
        self.refreshPresentationLook(appModel: appModel)
        self.hasVerifiedOfflineRoutingIdentity = appModel.hasVerifiedChatOfflineRoutingIdentity
    }

    private func refreshPresentationLook(appModel: NodeAppModel) {
        let agent = appModel.displayAgents.first { $0.id == self.presentationAgentID }
        self.presentationAgentName = appModel.chatAgentDisplayName(for: self.presentationAgentID)
        self.presentationAgentBadge = AgentIdentityPresentation.badge(
            avatarText: agent?.identity?["emoji"]?.value as? String,
            displayName: self.presentationAgentName)
        self.presentationAgentAvatar = appModel.agentAvatarImage(for: self.presentationAgentID)
    }

    nonisolated static func transportAgentID(_ value: String?) -> String {
        value?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    }
}
