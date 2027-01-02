import AVFAudio
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import SwiftUI

/// Reads `dismiss` here: it changes on every navigation update and would redraw the whole chat.
private struct ChatBackButton: View {
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        OpenClawRoundNavigationButton(action: self.dismiss.callAsFunction) {
            Image(systemName: "chevron.backward")
                .font(.system(size: 18, weight: .semibold))
                .foregroundStyle(.primary)
        }
        .accessibilityLabel("Back")
    }
}

/// The plain style dims a disabled label, so the agent looked faded until a launch connected.
private struct ChatIdentityButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.7 : 1)
    }
}

extension EnvironmentValues {
    @Entry var openClawChatDrawerTrailingInset: CGFloat?
}

private struct ChatUncoveredAction: ViewModifier {
    @OpenClawChatObscured private var isObscured
    let isReady: Bool
    let action: () -> Void

    func body(content: Content) -> some View {
        content.onChange(of: self.isReady && !self.isObscured, initial: true) { _, canAct in
            if canAct { self.action() }
        }
    }
}

@MainActor
struct ChatDesktopPresentations {
    private var shown = Set<OpenClawQuestionDesktopHandoff>()

    func automatic(in model: OpenClawChatViewModel) -> OpenClawQuestionDesktopHandoff? {
        // A submitting card is still active. A later card can become pending
        // again on failure, but it must not jump the queue after Back.
        guard let first = model.activeDesktopHandoffs.first,
              first == model.pendingDesktopHandoffs.first, !self.shown.contains(first)
        else { return nil }
        return first
    }

    mutating func record(_ handoff: OpenClawQuestionDesktopHandoff, cards: [OpenClawQuestionCardModel]) {
        // A reconnect can suspend a handoff without resolving its card. Remember
        // both manual and automatic opens until the corresponding request ends.
        let unresolved = Set(cards.filter { [.pending, .submitting].contains($0.status()) }.map(\.id))
        self.shown = self.shown.filter { unresolved.contains($0.requestID) && $0.id != handoff.id }
        self.shown.insert(handoff)
    }

    mutating func interrupt(_ handoff: OpenClawQuestionDesktopHandoff) {
        self.shown.remove(handoff)
    }
}

struct ChatProTab: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.scenePhase) private var scenePhase
    @OpenClawChatObscured private var isChatObscured
    @Environment(\.openClawChatDrawerTrailingInset) private var drawerTrailingInset
    @Environment(\.openClawChatArtifactStage) private var artifactStage
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(GatewayConnectionController.self) private var gatewayController
    @StoredPreference(ChatPreferences.wrapCodeLinesKey) private var wrapsCodeLines = false
    @StoredPreference(ChatPreferences.followUpModeKey) private var followUpMode = ""
    @StoredPreference(ChatPreferences.showAssistantTraceKey)
    private var showsAssistantTrace = true
    @StoredPreference(ChatPreferences.showsReasoningKey) private var showsReasoning: Bool?
    @StoredPreference(ChatPreferences.showsToolCallsKey) private var showsToolCalls: Bool?
    @StoredPreference(ChatPreferences.keepsCommentaryKey) private var keepsCommentary = true
    @StoredPreference(ChatEndPullShortcut.storageKey)
    private var endPullShortcut = ChatEndPullShortcut.sessions.rawValue
    @StoredPreference(ChatEndPullShortcut.enabledKey) private var endPullEnabled = false
    /// RootTabs provides the Sessions pull; nil in a subagent's chat, which keeps the pull off.
    @Environment(\.openClawChatEndPull) private var sessionsEndPull
    @Environment(ChatEndPullHandoff.self) private var endPullHandoff: ChatEndPullHandoff?
    private func chatTraceDisplayOptions(reasoningVisible: Bool) -> OpenClawChatDisplayOptions {
        ChatPreferences.displayOptions(
            reasoning: self.showsReasoning,
            toolCalls: self.showsToolCalls,
            commentary: self.keepsCommentary,
            legacyTrace: self.showsAssistantTrace,
            reasoningVisible: reasoningVisible)
    }

    private var isWaitingForAlertChat: Bool {
        guard let launch = self.appModel.completionLaunch else { return false }
        return launch != .deferred
    }

    private var viewModel: OpenClawChatViewModel? {
        self.isWaitingForAlertChat ? nil : self.appModel.chatPresentation.viewModel
    }

    @State private var desktopHandoff: OpenClawQuestionDesktopHandoff?
    @State private var desktopOwnerID: UUID?
    @State private var desktopCommand: NodeAppModel.DesktopCommandPresentation?
    @State private var desktopPresentations = ChatDesktopPresentations()
    @State private var showsQuestionDesktop = false
    @State private var isChatVisible = false
    @State private var compactToolbarInset: CGFloat = 0
    @State private var infoVisit: ChatInfoVisit?
    @State private var showsPeople = false
    @State private var showsShare = false
    @State private var showsVideoCall = false
    @State private var hasOpenedVideoCall = false
    @State private var sideChat: ChatSideChatVisit?
    @State private var sideChatDraft: ChatSideChatDraft?
    /// The sheet is closing for a reconnect: keep its unsent draft.
    @State private var keepsSideChatDraft = false
    /// The shared voice-note recorder holds a note started in Side chat. The parent chat never shows or sends it.
    @State private var sideChatOwnsVoiceNote = false
    /// Dictation was already running in the parent chat when Side chat opened; its words belong to the parent.
    @State private var parentHoldsDictation = false
    @State private var sideChatRequest: UUID?
    /// Side chats the Gateway found that the loaded session list leaves out.
    @State private var foundSideChats: ChatSideChatLookup?
    /// Side chats whose archive the Gateway has not answered yet. It still lists them as open.
    @State private var archivingSideChats: Set<String> = []
    @State private var sideChatRoute: (generation: UInt64, route: GatewayNodeSessionRoute)?

    private var sideChatGeneration: UInt64? {
        self.areSessionActionsDisabled ? nil : self.appModel.operatorAuthorityGeneration
    }

    private var sideChatOwner: ChatSideChatOwner? {
        ChatSideChatOwner.current(
            self.appModel,
            continuing: [self.sideChat, self.sideChatDraft?.visit].compactMap(\.self))
    }

    private func presentSideChat(_ visit: ChatSideChatVisit) {
        self.parentHoldsDictation = ChatSideChat.parentHoldsDictation(
            dictating: self.appModel.chatDictationPhase != .idle, sheetOpening: true, heldBefore: false)
        self.keepsSideChatDraft = false
        self.sideChat = visit
    }

    private var sideChatSwitcher: ChatSideChatSwitcher? {
        guard let model = self.viewModel, let row = model.activeSessionEntry(), !row.isIncognitoSession,
              let owner = self.sideChatOwner else { return nil }
        let target = model.currentSessionTarget
        guard let agentID = ChatSideChat.agentID(for: target) ?? self.appModel.chatDeliveryAgentId else { return nil }
        return ChatSideChatSwitcher(
            chats: self.sideChats(of: row.key, in: model),
            parent: row,
            holdsVoiceNote: self.sideChatOwnsVoiceNote,
            select: { key in
                guard self.sideChat?.model.sessionKey != key else { return }
                self.sideChatDraft?.isSetAside = true
                self.presentSideChat(ChatSideChatVisit(
                    key: key,
                    appModel: self.appModel,
                    incognito: false,
                    owner: self.sideChatOwner))
            },
            startNew: {
                if self.resumeSideChatDraft(parent: target, owner: owner) { return }
                self.discardSideChatDraft()
                self.openSideChatDraft(agentID: agentID, parent: model, target: target, owner: owner)
            },
            moveToTopLevel: { chat in
                guard !self.sideChatOwnsVoiceNote, let route = self.sideChatRoute?.route else { return }
                Task {
                    do {
                        _ = try await self.appModel.operatorSession.request(
                            ChatSideChat.moveToTopLevelRequest(chat),
                            ifCurrentRoute: route,
                            distinguishPreDispatchRouteChange: true)
                        self.foundSideChats?.remove(chat.key)
                        guard self.sideChat?.model.sessionKey == chat.key else { return }
                        self.sideChat = nil
                        self.appModel.openChat(sessionKey: chat.key, preview: chat)
                    } catch {
                        self.appModel.toasts.post(.failure(error.localizedDescription))
                    }
                }
            },
            archive: { self.archiveSideChat($0, parent: model, target: target, owner: owner) })
    }

    /// Returns to the parent chat once the Gateway has archived the side chat. Undo restores it, and shows it again
    /// only if the person is still in that parent chat with no other side chat open.
    private func archiveSideChat(
        _ chat: OpenClawChatSessionEntry,
        parent model: OpenClawChatViewModel,
        target: OpenClawChatSessionTarget,
        owner: ChatSideChatOwner)
    {
        guard !self.areSessionActionsDisabled, !self.sideChatOwnsVoiceNote,
              !self.archivingSideChats.contains(chat.key),
              let archive = model.setSessionArchived(chat, archived: true) else { return }
        self.archivingSideChats.insert(chat.key)
        Task { @MainActor in
            let isArchived = await archive.value
            self.archivingSideChats.remove(chat.key)
            guard isArchived else {
                self.appModel.toasts.post(.failure(String(localized: "Couldn’t archive this side chat. Try again.")))
                return
            }
            self.foundSideChats?.remove(chat.key)
            if self.sideChat?.model.sessionKey == chat.key { self.sideChat = nil }
            self.appModel.toasts.post(OpenClawToast(
                String(localized: "Side chat archived"),
                systemImage: "archivebox",
                action: .undo {
                    Task { @MainActor in
                        guard self.sideChatOwner == owner, await model.restoreSession(chat) else { return }
                        if self.foundSideChats?.owner == owner { self.foundSideChats?.restore(chat) }
                        guard self.canPresentOverChat, self.sideChatOwner == owner,
                              self.viewModel === model, model.currentSessionTarget == target else { return }
                        self.presentSideChat(
                            ChatSideChatVisit(
                                key: chat.key,
                                appModel: self.appModel,
                                incognito: false,
                                owner: self.sideChatOwner))
                    }
                }))
        }
    }

    private func sideChats(of parentKey: String, in model: OpenClawChatViewModel) -> [OpenClawChatSessionEntry] {
        let loaded = Set(model.sessions.map(\.key))
        let found = self.foundSideChats?.rows(for: self.sideChatOwner) ?? []
        return ChatSideChat.existing(
            in: model.sessions + found.filter { !loaded.contains($0.key) },
            parentKey: parentKey,
            except: self.archivingSideChats)
    }

    private func resumeSideChatDraft(parent: OpenClawChatSessionTarget, owner: ChatSideChatOwner) -> Bool {
        guard let draft = self.sideChatDraft, draft.resumes(parent: parent, owner: owner) else { return false }
        self.sideChatDraft?.isSetAside = false
        self.presentSideChat(draft.visit)
        return true
    }

    private func closeSideChat(_ visit: ChatSideChatVisit) {
        guard self.sideChat?.id != visit.id else { return }
        if self.sideChatDraft?.visit.id == visit.id {
            if self.sideChatDraft?.isSetAside == true, visit.model.isAwaitingSessionOpen {
                self.discardSideChatVoiceNote()
                return
            }
            if self.keepsSideChatDraft, visit.model.isAwaitingSessionOpen { return }
            self.sideChatDraft = nil
        }
        self.discardSideChatVoiceNote()
        visit.model.detachTransport()
    }

    private func discardSideChatDraft() {
        guard let draft = self.sideChatDraft else { return }
        self.sideChatDraft = nil
        self.keepsSideChatDraft = false
        guard self.sideChat?.id != draft.visit.id else { return }
        self.discardSideChatVoiceNote()
        draft.visit.model.detachTransport()
    }

    /// The recorder settles a note still being sent, so a refused one never reaches another composer.
    private func discardSideChatVoiceNote() {
        guard self.sideChatOwnsVoiceNote else { return }
        self.sideChatOwnsVoiceNote = false
        self.appModel.voiceNoteRecorder.discardWhenSettled()
    }

    /// Side chat gets the recorder unless the parent chat holds a note in it or is still dictating.
    private var sideChatVoiceNoteControl: OpenClawChatVoiceNoteControl? {
        self.parentHoldsDictation ||
            self.appModel.voiceNoteRecorder.ownsPendingChatAttachment && !self.sideChatOwnsVoiceNote
            ? nil : self.voiceNoteControl
    }

    /// The parent chat gets the recorder unless Side chat holds a note in it, including one a closed side chat's
    /// send still has; the recorder keeps that state, so a rebuilt presenter sees it too.
    private var parentVoiceNoteControl: OpenClawChatVoiceNoteControl? {
        self.sideChatOwnsVoiceNote || self.appModel.voiceNoteRecorder.discardsWhenSettled
            ? nil : self.voiceNoteControl
    }

    private var openSideChat: (() -> Void)? {
        guard let supported = self.sideChatRoute,
              supported.generation == self.sideChatGeneration, let model = self.viewModel else { return nil }
        let target = model.currentSessionTarget
        return {
            guard self.sideChat == nil, self.sideChatRequest == nil, supported.generation == self.sideChatGeneration,
                  self.viewModel === model, model.currentSessionTarget == target,
                  let row = model.activeSessionEntry() else { return }
            // An incognito side chat is created right away; others wait for the first message.
            if !row.isIncognitoSession, let owner = self.sideChatOwner,
               let agentID = ChatSideChat.agentID(for: target) ?? self.appModel.chatDeliveryAgentId
            {
                if self.sideChatDraft?.opensBeforeLatest(parent: target, owner: owner) == true,
                   self.resumeSideChatDraft(parent: target, owner: owner)
                { return }
                let show = { (latest: OpenClawChatSessionEntry?) in
                    if self.sideChatDraft?.resumes(parent: target, owner: owner) != true { self.discardSideChatDraft() }
                    if let latest {
                        self.presentSideChat(
                            ChatSideChatVisit(
                                key: latest.key,
                                appModel: self.appModel,
                                incognito: false,
                                owner: self.sideChatOwner))
                    } else if !self.resumeSideChatDraft(parent: target, owner: owner) {
                        self.openSideChatDraft(agentID: agentID, parent: model, target: target, owner: owner)
                    }
                }
                if let latest = ChatSideChat.existing(
                    in: model.sessions, parentKey: row.key, except: self.archivingSideChats).first
                {
                    self.foundSideChats = nil
                    show(latest)
                    return
                }
                let id = UUID()
                self.sideChatRequest = id
                Task { @MainActor in
                    defer { if self.sideChatRequest == id { self.sideChatRequest = nil } }
                    let isCurrent = {
                        self.sideChatRequest == id && self.sideChat == nil && self.sideChatOwner == owner
                            && self.viewModel === model && model.currentSessionTarget == target
                    }
                    do {
                        let found = try await ChatSideChat.findExisting(
                            parentKey: row.key, on: self.appModel.operatorSession, route: supported.route)
                        guard isCurrent() else { return }
                        self.foundSideChats = found.isEmpty ? nil : ChatSideChatLookup(owner: owner, chats: found)
                        show(found.first { !self.archivingSideChats.contains($0.key) })
                    } catch {
                        guard isCurrent() else { return }
                        self.appModel.toasts.post(
                            .failure(String(localized: "Couldn’t load your side chats. Try again.")))
                    }
                }
                return
            }
            let id = UUID()
            self.sideChatRequest = id
            let request = ChatSideChat.request(
                target: target,
                running: ChatSideChat.parentIsReplying(model),
                incognito: row.isIncognitoSession)
            Task { @MainActor in
                defer { if self.sideChatRequest == id { self.sideChatRequest = nil } }
                do {
                    let data = try await self.appModel.operatorSession.request(request, ifCurrentRoute: supported.route)
                    let response = try JSONDecoder().decode(OpenClawChatCreateSessionResponse.self, from: data)
                    guard self.sideChatRequest == id, supported.generation == self.sideChatGeneration,
                          self.viewModel === model, model.currentSessionTarget == target else { return }
                    guard response.ok != false, !response.key.isEmpty, response.key != target.sessionKey else {
                        throw CocoaError(.coderInvalidValue)
                    }
                    self.presentSideChat(ChatSideChatVisit(
                        key: response.key,
                        appModel: self.appModel,
                        incognito: row.isIncognitoSession,
                        owner: self.sideChatOwner))
                } catch {
                    guard self.sideChatRequest == id, supported.generation == self.sideChatGeneration,
                          model.currentSessionTarget == target else { return }
                    self.appModel.toasts.post(.failure(ChatSideChat.creationFailure(error)))
                }
            }
        }
    }

    /// Opens Side chat without copying the conversation. The first send forks the parent and sends the message
    /// in one `sessions.create`; closing the sheet before that creates nothing.
    private func openSideChatDraft(
        agentID: String,
        parent model: OpenClawChatViewModel,
        target: OpenClawChatSessionTarget,
        owner: ChatSideChatOwner)
    {
        let opening = ChatSideChatOpening(key: ChatSideChat.draftKey(agentID: agentID))
        let visit = ChatSideChatVisit(
            key: opening.key,
            appModel: self.appModel,
            incognito: false,
            owner: self.sideChatOwner)
        visit.model.opensSessionOnFirstSend { turn in
            // The route is the one current at send time: a reconnect to the same owner keeps the draft.
            let route = { () async -> GatewayNodeSessionRoute? in
                let route = await ChatSideChat.route(
                    on: self.appModel.operatorSession,
                    gatewayID: self.appModel.chatTranscriptCacheGatewayID,
                    of: owner)
                return self.sideChatOwner == owner && self.sideChatDraft?.opening === opening ? route : nil
            }
            do {
                return try await opening.open(turn) {
                    ChatSideChat.request(
                        target: target,
                        running: ChatSideChat.parentIsReplying(model),
                        incognito: false,
                        key: opening.key,
                        turn: turn)
                } exists: { key in
                    guard let route = await route() else { throw OpenClawChatTransportSendError.notDispatched }
                    return try await ChatSideChat.sessionExists(
                        key, agentID: agentID, on: self.appModel.operatorSession, route: route)
                } reconnected: { deadline in
                    while self.sideChatOwner == owner, self.sideChatDraft?.opening === opening, deadline > .now {
                        if await route() != nil { return true }
                        do { try await Task.sleep(for: .milliseconds(500)) } catch { return false }
                    }
                    return false
                } send: { request in
                    guard let gateway = self.appModel.chatTranscriptCacheGatewayID,
                          let supported = await ChatSideChat.supportedRoute(
                              on: self.appModel.operatorSession, gatewayID: gateway),
                          await route() == supported else { throw OpenClawChatTransportSendError.notDispatched }
                    return try await self.appModel.operatorSession.request(
                        request,
                        ifCurrentRoute: supported,
                        distinguishPreDispatchRouteChange: true,
                        reportSocketLoss: true)
                }
            } catch let rejected as OpenClawChatOpeningTurnRejected {
                self.appModel.toasts.post(.failure(rejected.message))
                throw rejected
            } catch {
                self.appModel.toasts.post(.failure(
                    ChatSideChat.creationFailure(error, attempt: opening.lastAttempt)))
                throw error
            }
        }
        self.sideChatDraft = ChatSideChatDraft(visit: visit, opening: opening, parent: target, owner: owner)
        self.presentSideChat(visit)
    }

    @State private var transcriptLinks = TranscriptLinkOpener()
    @State private var linkedAutomation: AutomationLinkTarget?
    @State private var linkedSession: OpenClawChatSessionLink?
    @State private var unavailableSessionLinks: Set<OpenClawChatSessionLink> = []
    var selectLinkedSession: ((OpenClawChatSessionEntry) -> Void)?
    var openSessionDashboard: ((OpenClawChatSessionTarget) -> Void)?
    var onDesktopVisibilityChange: ((Bool) -> Void)?
    @State private var checkoutChanges: (read: ChatInfoCheckoutRead, value: ChatInfoCheckoutChanges?)?
    @State private var changesAvailable: ChatChangesAvailability?

    private var changesAvailability: ChatChangesAvailability? {
        guard self.childKey == nil, !self.isMainChat, !self.isGatewayTransitionPending,
              self.appModel.chatPresentation.ownerID == self.appModel.chatViewModelOwnerID,
              let model = self.viewModel, !model.isNewChatDraft,
              self.appModel.chatPresentation.activeSessionPresentation?.checkout != nil else { return nil }
        return ChatChangesAvailability(
            target: model.currentSessionTarget,
            gatewayID: self.appModel.chatTranscriptCacheGatewayID,
            presentationID: self.appModel.chatPresentation.presentationID)
    }

    private var checkoutHasActiveRun: Bool {
        self.appModel.chatPresentation.activeSessionPresentation?.checkout?.hasActiveRun == true
    }

    private var checkoutRead: ChatInfoCheckoutRead? {
        guard self.childKey == nil, !self.isMainChat, !self.isGatewayTransitionPending,
              self.appModel.chatPresentation.ownerID == self.appModel.chatViewModelOwnerID,
              let model = self.viewModel, !model.isNewChatDraft,
              let checkout = self.appModel.chatPresentation.activeSessionPresentation?.checkout else { return nil }
        return ChatInfoCheckoutRead(
            target: model.currentSessionTarget,
            gatewayID: self.appModel.chatTranscriptCacheGatewayID,
            presentationID: self.appModel.chatPresentation.presentationID,
            branch: checkout.branch)
    }

    @State private var speech: OpenClawChatSpeechController?
    var isCurrentRoute = true
    var childKey: String?
    var childName: String?
    /// Read by RootTabs outside the sliding navigation stack, where the system's bar axis stays stable.
    var hasVerticalToolbar: Bool?
    let headerSidebarAction: OpenClawSidebarHeaderAction?
    /// Set only while no Gateway has ever been saved or connected on this device.
    let startFirstGatewaySetup: (() -> Void)?

    var body: some View {
        GeometryReader { proxy in
            ZStack(alignment: .top) {
                self.content
                    .environment(\.openClawOpenQuestionDesktop, self.openQuestionDesktop)
                    .transformEnvironment(\.openClawChatIsObscured) { $0 = $0 || self.isQuestionDesktopVisible }
                    .accessibilityHidden(self.isQuestionDesktopVisible)
                self.questionDesktop
            }
            // Retained Chat can exceed the keyboard-safe height; keep the viewer's
            // return header anchored to the available region instead of centering overflow.
            .frame(width: proxy.size.width, height: proxy.size.height, alignment: .top)
        }
        .padding(.trailing, self.drawerTrailingInset ?? 0)
        .ignoresSafeArea(.container, edges: self.drawerTrailingInset == nil ? [] : .trailing)
        .fullScreenCover(isPresented: self.$showsVideoCall) {
            TalkCameraControls(
                manager: self.appModel.talkMode,
                agentName: self.agentDisplayName,
                status: Self.talkControl(appModel: self.appModel).statusPhrase,
                endCall: {
                    self.appModel.setTalkEnabled(false)
                    self.showsVideoCall = false
                },
                showChat: { self.showsVideoCall = false },
                setSpeakerphone: self.appModel.setTalkSpeakerphoneEnabled,
                avatar: { self.headerIdentityBadge(size: 112) })
        }
        .onChange(of: self.appModel.talkMode.canShareCamera) { _, ready in
            if ready, !self.hasOpenedVideoCall {
                self.hasOpenedVideoCall = true
                self.showsVideoCall = true
            }
        }
        .onChange(of: self.appModel.talkMode.isEnabled) { _, enabled in
            if !enabled {
                self.showsVideoCall = false
                self.hasOpenedVideoCall = false
            }
        }
        .onAppear { self.isChatVisible = true }
        .onDisappear { self.isChatVisible = false }
        .onChange(of: self.viewModel?.activeDesktopHandoffs ?? [], initial: true) { _, handoffs in
            if let desktopHandoff, !handoffs.contains(desktopHandoff) {
                if self.showsQuestionDesktop { self.desktopPresentations.interrupt(desktopHandoff) }
                self.desktopHandoff = nil
                self.hideQuestionDesktop()
            }
            self.presentPendingDesktopIfNeeded()
        }
        .onChange(of: self.appModel.pendingDesktopCommand) { _, intent in
            guard self.isCurrentRoute, let intent else { return }
            self.appModel.pendingDesktopCommand = nil
            guard self.canPresentOverChat, let model = self.viewModel,
                  intent.matches(model),
                  intent.authorityGeneration == self.appModel.operatorAuthorityGeneration
            else { return }
            guard intent.open else {
                self.hideQuestionDesktop()
                return
            }
            self.desktopHandoff = nil
            self.desktopCommand = intent
            self.desktopOwnerID = self.appModel.chatPresentation.presentationID
            self.showsQuestionDesktop = true
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        }
        .onChange(of: self.appModel.chatPresentation.presentationID) { _, _ in
            self.retireQuestionDesktop()
        }
        .onChange(of: self.viewModel?.currentSessionTarget) { _, _ in
            // Sidebar navigation keeps this Chat and its editor, but its desktop belongs to the old session.
            self.retireQuestionDesktop()
        }
        .onChange(of: self.isQuestionDesktopVisible, initial: true) { _, isVisible in
            self.onDesktopVisibilityChange?(isVisible)
        }
        .modifier(ChatUncoveredAction(isReady: self.automaticDesktopHandoff != nil) {
            self.presentPendingDesktopIfNeeded()
        })
        .task {
            if self.speech == nil {
                let gateway = self.appModel.operatorSession
                self.speech = OpenClawChatSpeechController { text in
                    try await ChatMessageSpeechClient.synthesize(text: text, gateway: gateway)
                }
            }
        }
    }

    private var hasCurrentQuestionDesktop: Bool {
        if let desktopCommand {
            guard let model = self.viewModel else { return false }
            return self.desktopOwnerID == self.appModel.chatPresentation.presentationID &&
                self.appModel.chatPresentation.isCurrent(appModel: self.appModel) &&
                desktopCommand.authorityGeneration == self.appModel.operatorAuthorityGeneration &&
                desktopCommand.matches(model)
        }
        guard let desktopHandoff else { return false }
        // Do not rebind a retained viewer to replacement Gateway credentials before reconciliation renders.
        return self.desktopOwnerID == self.appModel.chatPresentation.presentationID &&
            self.appModel.chatPresentation.isCurrent(appModel: self.appModel) &&
            self.viewModel?.activeDesktopHandoffs.contains(desktopHandoff) == true
    }

    private var isQuestionDesktopVisible: Bool {
        self.isCurrentRoute && self.showsQuestionDesktop && self.hasCurrentQuestionDesktop
    }

    private var eligibleDesktopModel: OpenClawChatViewModel? {
        guard self.isReadyForQuestionDesktop, let model = self.viewModel,
              self.appModel.chatPresentation.isCurrent(appModel: self.appModel)
        else { return nil }
        return model
    }

    private var automaticDesktopHandoff: OpenClawQuestionDesktopHandoff? {
        guard let model = self.eligibleDesktopModel else { return nil }
        return self.desktopPresentations.automatic(in: model)
    }

    private var canPresentOverChat: Bool {
        !self.isChatObscured && self.isReadyForQuestionDesktop
    }

    private var isReadyForQuestionDesktop: Bool {
        self.isCurrentRoute && self.isChatVisible &&
            self.scenePhase == .active && self.gatewayConnected && !self.isGatewayTransitionPending &&
            self.infoVisit == nil && self.linkedAutomation == nil && self.linkedSession == nil &&
            !self.showsPeople && !self.showsShare && !self.showsVideoCall &&
            self.sideChat == nil && self.sideChatRequest == nil
    }

    private func retireQuestionDesktop() {
        self.desktopCommand = nil
        self.desktopHandoff = nil
        self.hideQuestionDesktop()
        self.desktopPresentations = ChatDesktopPresentations()
        self.presentPendingDesktopIfNeeded()
    }

    private func presentPendingDesktopIfNeeded() {
        guard !self.isChatObscured, !self.isQuestionDesktopVisible,
              let handoff = self.automaticDesktopHandoff
        else { return }
        self.showQuestionDesktop(handoff)
    }

    private func openQuestionDesktop(_ handoff: OpenClawQuestionDesktopHandoff) {
        guard !self.isChatObscured,
              self.eligibleDesktopModel?.pendingDesktopHandoffs.contains(handoff) == true
        else { return }
        self.showQuestionDesktop(handoff)
    }

    private func showQuestionDesktop(_ handoff: OpenClawQuestionDesktopHandoff) {
        // An expired command may leave the visibility flag set. Record only accepted opens.
        self.desktopPresentations.record(handoff, cards: self.viewModel?.visibleQuestionCards ?? [])
        self.desktopCommand = nil
        self.desktopHandoff = handoff
        self.desktopOwnerID = self.appModel.chatPresentation.presentationID
        self.showsQuestionDesktop = true
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }

    private func hideQuestionDesktop() {
        guard self.showsQuestionDesktop else { return }
        self.showsQuestionDesktop = false
        // Commands have no pending card to reopen. Release their authenticated viewer now.
        self.desktopCommand = nil
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }

    private var desktopViewerID: String? {
        self.desktopCommand?.id.uuidString ?? self.desktopHandoff?.id
    }

    @ViewBuilder
    private var questionDesktop: some View {
        if self.hasCurrentQuestionDesktop, let viewerID = self.desktopViewerID,
           let sourceID = self.desktopCommand?.sourceID ?? self.desktopHandoff?.sourceID,
           let sessionKey = self.desktopCommand?.sessionKey ?? self.desktopHandoff?.sessionKey
        {
            let page = ControlUIHubPage.desktop(source: sourceID, session: sessionKey)
            let compact = self.verticalSizeClass == .compact
            // Change only layout, retaining the authenticated web view across rotation.
            let layout = compact
                ? AnyLayout(HStackLayout(alignment: .top, spacing: 0))
                : AnyLayout(VStackLayout(spacing: 0))
            // Hide, rather than remove, this request's viewer when returning to chat.
            // This preserves page authentication and does not answer the question.
            NavigationStack {
                layout {
                    // A nested toolbar can disappear with Chat's navigation bar. Ordinary
                    // native content keeps the return action visible and accessible.
                    HStack(spacing: 16) {
                        OpenClawRoundNavigationButton {
                            self.hideQuestionDesktop()
                        } glyph: {
                            Image(systemName: "chevron.backward")
                                .font(.system(size: 18, weight: .semibold))
                                .foregroundStyle(.primary)
                        }
                        .accessibilityLabel("Return to Chat")
                        .accessibilityIdentifier("QuestionDesktop.ReturnToChat")
                        if !compact {
                            page.title
                                .font(OpenClawType.headline)
                                .frame(maxWidth: .infinity)
                        }
                    }
                    .padding(.horizontal, compact ? 4 : 16)
                    .padding(.vertical, 4)
                    .frame(width: compact ? 52 : nil)
                    .frame(maxHeight: compact ? .infinity : nil, alignment: .top)
                    .background { OpenClawProBackground() }
                    ControlUIHubScreen(page: page, isPresented: self.isQuestionDesktopVisible, onReturnToChat: {
                        guard self.desktopViewerID == viewerID else { return }
                        self.hideQuestionDesktop()
                    })
                }
            }
            // A new request for the same environment must still start a new, view-only viewer.
            .id(viewerID)
            .task(id: self.showsQuestionDesktop) {
                // Match the web panel's grace period for reopening a pending question.
                guard !self.showsQuestionDesktop, let handoff = self.desktopHandoff else { return }
                try? await Task.sleep(for: .seconds(30))
                guard !Task.isCancelled, !self.showsQuestionDesktop, self.desktopHandoff == handoff else { return }
                self.desktopHandoff = nil
            }
            .ignoresSafeArea(.container, edges: .bottom)
            .opacity(self.isQuestionDesktopVisible ? 1 : 0)
            .allowsHitTesting(self.isQuestionDesktopVisible)
            .accessibilityHidden(!self.isQuestionDesktopVisible)
        }
    }

    private var isGatewayTransitionPending: Bool {
        self.appModel.isGatewayPickerRequestInFlight ||
            self.gatewayController.hasPendingHandoff(awayFrom: self.appModel.chatTranscriptCacheGatewayID) ||
            // Route commitment precedes SwiftUI applying the new presentation.
            // A deliberately pinned attachment owner keeps its existing controls
            // so the user can remove/finish it rather than becoming stuck.
            (!self.isAttachmentOwnerPinned && self.appModel.chatPresentation.ownerID != self.appModel
                .chatViewModelOwnerID)
    }

    /// Session actions write through the chat owner, so they wait out a gateway handoff
    /// even though the toolbar that offers them stays enabled.
    private var areSessionActionsDisabled: Bool {
        self.viewModel == nil || !self.gatewayConnected || self.isAttachmentOwnerPinned ||
            self.isGatewayTransitionPending
    }

    private var canStartNewChat: Bool {
        self.viewModel != nil && self.appModel.canStartNewChat && !self.isAttachmentOwnerPinned &&
            !self.isGatewayTransitionPending
    }

    private var forwardedSessionAccess: OpenClawForwardedSessionAccess? {
        guard self.selectLinkedSession != nil, !self.areSessionActionsDisabled, let model = self.viewModel else {
            return nil
        }
        let authority = self.appModel.operatorAuthorityGeneration
        return OpenClawForwardedSessionAccess(
            generation: authority,
            missing: self.$unavailableSessionLinks,
            readSend: { await self.appModel.readSentMessage(sessionKey: $0, runID: $1, authority: authority) },
            resender: self.appModel.sentMessageResender,
            read: { try await self.appModel.readLinkedSession($0, model: model) })
    }

    private var usesVerticalToolbar: Bool {
        self.hasVerticalToolbar == true
    }

    /// Phones use the system bars when the window is short, when the system shows its vertical bar, or when
    /// the window is regular in both dimensions (the open iPhone Duo), where controls share the status bar's
    /// region.
    private var usesNativeToolbar: Bool {
        if #available(iOS 27.1, *) {
            return UIDevice.current.userInterfaceIdiom == .phone &&
                (self.verticalSizeClass == .compact || self.usesVerticalToolbar ||
                    self.horizontalSizeClass == .regular)
        }
        return false
    }

    /// The short landscape bar and the vertical bar float over the transcript. The open iPhone Duo's top bar
    /// shares the status bar's row, so the transcript starts below it.
    private var extendsUnderNativeToolbar: Bool {
        self.usesNativeToolbar && (self.verticalSizeClass == .compact || self.usesVerticalToolbar)
    }

    /// Beside the system's vertical bar, the navigation bar draws the title and the agent's avatar leads it.
    private var showsTitleInNavigationBar: Bool {
        !self.isWaitingForAlertChat && self.usesVerticalToolbar && self.childKey == nil &&
            self.viewModel?.isNewChatDraft != true
    }

    /// The floating header centers the main chat's agent. System bars show every chat's agent beside its title.
    private var showsMainChatIdentity: Bool {
        self.isMainChat && !self.usesNativeToolbar
    }

    private var sessionLinkAvailability: OpenClawChatSessionLinkAvailability? {
        guard self.selectLinkedSession != nil else { return nil }
        return .init(unavailable: self.unavailableSessionLinks) { [unavailable = self.unavailableSessionLinks] url in
            self.appModel.transcriptSessionLink(url).map { !unavailable.contains($0) }
        }
    }

    private func openLinkedSession() async {
        guard let link = self.linkedSession, let model = self.viewModel else { return }
        let source = model.currentSessionTarget
        let gatewayID = self.appModel.chatTranscriptCacheGatewayID
        let result: Result<OpenClawChatSessionEntry?, Error>
        do {
            result = try await .success(self.appModel.readLinkedSession(link, model: model))
        } catch {
            result = .failure(error)
        }
        guard !Task.isCancelled else { return }
        self.linkedSession = nil
        guard self.viewModel === model, model.currentSessionTarget == source,
              self.appModel.chatTranscriptCacheGatewayID == gatewayID else { return }
        switch result {
        case let .success(entry?):
            self.unavailableSessionLinks.remove(link)
            if !self.isAttachmentOwnerPinned, !self.isGatewayTransitionPending {
                switch link.destination {
                case .chat: self.selectLinkedSession?(entry)
                case .dashboard: self.openSessionDashboard?(.init(
                        sessionKey: entry.key,
                        agentID: entry.agentId ?? link.agentID))
                }
                return
            }
        case .success(nil):
            self.unavailableSessionLinks.insert(link)
        case .failure:
            break
        }
        self.appModel.toasts.post(.failure(String(localized: "Couldn’t open this session.")))
    }

    private var content: some View {
        self.chatSurface
            .background {
                if self.childKey != nil {
                    ChatNativeEdgeBack(
                        usesFloatingHeader: !self.usesNativeToolbar,
                        isBlocked: self.isAttachmentOwnerPinned || self.isQuestionDesktopVisible)
                }
            }
            .ignoresSafeArea(.container, edges: self.extendsUnderNativeToolbar ? .top : [])
            // In landscape the keyboard can leave less than the bars' minimum height. Anchor the overflow above it.
            .frame(
                minHeight: self.usesNativeToolbar ? 0 : nil,
                maxHeight: self.usesNativeToolbar ? .infinity : nil,
                alignment: .bottom)
            // The compact toolbar stays native; reserve its actual inset at the start of the transcript.
            .onGeometryChange(for: CGFloat.self) { geometry in
                self.extendsUnderNativeToolbar ? max(0, geometry.frame(in: .global).minY) : 0
            } action: { self.compactToolbarInset = $0 }
            .scrollEdgeEffectStyle(.soft, for: .vertical)
            .navigationTitle(self.showsTitleInNavigationBar
                ? Text(verbatim: self.headerSessionTitle ?? self.agentDisplayName) : Text(verbatim: ""))
            .navigationSubtitle(self.showsTitleInNavigationBar
                ? Text(verbatim: self.headerProjectName ?? "") : Text(verbatim: ""))
            .navigationBarTitleDisplayMode(.inline)
            .navigationBarBackButtonHidden(
                self.childKey != nil && self.usesNativeToolbar && self.isAttachmentOwnerPinned)
            .toolbar(self.usesNativeToolbar && !self.isQuestionDesktopVisible ? .visible : .hidden, for: .navigationBar)
            .toolbar {
                if #available(iOS 27.1, *), self.usesNativeToolbar {
                    self.chatToolbar
                }
            }
            .environment(\.openClawChatUsesFloatingComposer, true)
            .environment(\.openClawCreatedAutomations) { jobs in
                let gatewayID = self.appModel.isLocalChatFixtureEnabled
                    ? ScreenshotFixtureMode.gatewayID : self.appModel.chatTranscriptCacheGatewayID
                return AnyView(TranscriptAutomationCard(
                    jobs: jobs,
                    gatewayID: gatewayID,
                    presentingDetail: self.linkedAutomation != nil,
                    open: { self.linkedAutomation = .init(id: $0, gatewayID: gatewayID) }))
            }
            .environment(\.openClawAutomationName) { id in
                let gatewayID = self.appModel.chatTranscriptCacheGatewayID
                guard let client = await AutomationGateway.connected(self.appModel, gatewayID: gatewayID),
                      let job = try? await client.read(ChatInfoAutomation.self, "cron.get", ["id": .init(id)]),
                      job.id == id else { return nil }
                return job.displayName ?? job.name
            }
            .environment(\.openClawForwardedSessionAccess, self.forwardedSessionAccess)
            .environment(
                \.openClawForwardedSession,
                self.selectLinkedSession == nil ? nil : { self.linkedSession = $0 })
            .environment(\.openClawChatSessionLinkAvailable, self.sessionLinkAvailability)
            .environment(\.openURL, self.transcriptLinks.action(
                app: self.appModel,
                session: self.selectLinkedSession == nil ? nil : self.$linkedSession,
                automation: self.$linkedAutomation))
            .task(id: self.linkedSession) { await self.openLinkedSession() }
            .sheet(item: self.$linkedAutomation) { link in
                NavigationStack {
                    AutomationsScreen(gatewayID: link.gatewayID, initialJobID: link.id)
                        .id(self.appModel.operatorAuthorityGeneration)
                }
            }
            .navigationDestination(item: self.$infoVisit) { visit in
                let catalog = self.appModel.chatPresentation.infoCatalog(
                    for: visit,
                    profileID: self.appModel.sidebarProfileID)
                ChatInfoPage(visit: visit, writesDisabled: self.areSessionActionsDisabled) { target in
                    guard !self.isGatewayTransitionPending, let openSessionDashboard else { return }
                    self.infoVisit = nil
                    openSessionDashboard(target)
                }
                .environment(catalog)
                .id(catalog.id)
                .chatEndPullHandoffLift()
                .chatEndPullArrival()
            }
            .task(id: self.viewModel.map(ObjectIdentifier.init)) {
                // Screenshots start with text in the composer: `--openclaw-composer-text <text>`.
                let arguments = ProcessInfo.processInfo.arguments
                guard let flag = arguments.firstIndex(of: "--openclaw-composer-text"), flag + 1 < arguments.count
                else { return }
                try? await Task.sleep(for: .seconds(3))
                self.viewModel?.input = arguments[flag + 1]
            }
            .task(id: ChatInfoCheckoutRefresh(read: self.checkoutRead, hasActiveRun: self.checkoutHasActiveRun)) {
                let read = self.checkoutRead
                if self.checkoutChanges?.read != read { self.checkoutChanges = nil }
                guard let read, self.checkoutChanges == nil || !self.checkoutHasActiveRun else { return }
                guard let summary = await read.summary(in: self.appModel), !Task.isCancelled else { return }
                self.checkoutChanges = (read, ChatInfoCheckoutChanges(summary: summary))
            }
            .task(id: self.changesAvailability) {
                self.changesAvailable = nil
                guard let availability = self.changesAvailability, await availability.check(in: self.appModel),
                      !Task.isCancelled else { return }
                self.changesAvailable = availability
            }
            .onChange(of: self.appModel.chatTranscriptCacheGatewayID) { _, _ in
                self.unavailableSessionLinks.removeAll()
            }
            .onChange(of: self.viewModel?.currentSessionTarget) { _, target in
                self.unavailableSessionLinks.removeAll()
                if let visit = self.infoVisit, target != visit.target { self.infoVisit = nil }
            }
            .onChange(of: self.appModel.chatPresentation.presentationID) { _, _ in
                self.artifactStage?.close()
                self.unavailableSessionLinks.removeAll()
                if let visit = self.infoVisit, self.viewModel !== visit.model { self.infoVisit = nil }
            }
            .sheet(isPresented: self.$showsPeople) {
                if let viewModel { ChatPeopleSheet(viewModel: viewModel) }
            }
            .task(id: self.viewModel?.sessionViewers.isEmpty) {
                // Screenshots open People without a tap once someone else has the chat open.
                guard ProcessInfo.processInfo.arguments.contains("--openclaw-open-people-sheet"),
                      self.viewModel?.sessionViewers.isEmpty == false else { return }
                self.showsPeople = true
            }
            .sheet(isPresented: self.$showsShare) {
                if let viewModel { ChatShareSheet(viewModel: viewModel) }
            }
            .sheet(isPresented: Binding(get: { self.sideChat != nil }, set: { if !$0 { self.sideChat = nil } })) {
                // Switching side chats replaces the content; the sheet itself stays up.
                if let visit = self.sideChat {
                    ChatSideChatSheet(
                        visit: visit,
                        assistantName: self.agentDisplayName,
                        userAccent: OpenClawBrand.accent,
                        options: self
                            .chatTraceDisplayOptions(reasoningVisible: visit.model.currentSessionReasoningVisible),
                        dictationControl: self.parentHoldsDictation ? nil : Self
                            .dictationControl(appModel: self.appModel),
                        voiceNoteControl: self.sideChatVoiceNoteControl,
                        onClose: { self.closeSideChat(visit) },
                        switcher: self.sideChatSwitcher)
                        .id(visit.id)
                        .environment(
                            \.openClawChatSessionLinkAvailable,
                            .init(unavailable: self.unavailableSessionLinks) { url in
                                self.sessionLinkAvailability?(url) == false ? false : nil
                            })
                }
            }
            .onChange(of: self.appModel.chatDictationPhase != .idle) { _, dictating in
                self.parentHoldsDictation = ChatSideChat.parentHoldsDictation(
                    dictating: dictating, sheetOpening: false, heldBefore: self.parentHoldsDictation)
            }
            .onChange(of: self.appModel.voiceNoteRecorder.ownsPendingChatAttachment) { _, owns in
                self.sideChatOwnsVoiceNote = ChatSideChat.ownsVoiceNote(
                    recorderBusy: owns, sheetOpen: self.sideChat != nil, ownedBefore: self.sideChatOwnsVoiceNote)
            }
            .onChange(of: self.appModel.operatorAuthorityGeneration) { _, _ in
                let owner = self.sideChatOwner
                if let draft = self.sideChatDraft, owner?.profileID != nil, draft.owner != owner {
                    self.discardSideChatDraft()
                }
                if let visit = self.sideChat, visit.owner != owner {
                    self.keepsSideChatDraft = self.sideChatDraft?.visit.id == visit.id
                    self.sideChat = nil
                }
            }
            .onDisappear {
                if let visit = self.sideChat {
                    self.sideChat = nil
                    self.closeSideChat(visit)
                }
                self.sideChatRequest = nil
                self.foundSideChats = nil
                // A kept draft and its voice note end with this presenter.
                self.discardSideChatDraft()
                self.discardSideChatVoiceNote()
            }
            .task(id: self.sideChatGeneration) {
                self.sideChatRequest = nil
                self.sideChatRoute = nil
                guard let generation = self.sideChatGeneration,
                      let gatewayID = self.appModel.chatTranscriptCacheGatewayID,
                      let route = await ChatSideChat.supportedRoute(
                          on: self.appModel.operatorSession, gatewayID: gatewayID),
                      !Task.isCancelled, generation == self.sideChatGeneration else { return }
                self.sideChatRoute = (generation, route)
            }
            .task(id: self.foundSideChats?.id) {
                guard let id = self.foundSideChats?.id else { return }
                let subscription = await ChatSideChatLookup.makeSessionEventSubscription(
                    gateway: self.appModel.operatorSession)
                defer { subscription.cancel() }
                for await frame in subscription.events {
                    guard self.foundSideChats?.id == id else { return }
                    if var lookup = self.foundSideChats, lookup.apply(frame) {
                        self.foundSideChats = lookup
                    }
                }
            }
            .task(id: self.viewModel?.gatewayHasMultiplePeople) {
                // Screenshots open Share without a tap: `--openclaw-open-share-sheet`.
                guard ProcessInfo.processInfo.arguments.contains("--openclaw-open-share-sheet"),
                      self.viewModel?.gatewayHasMultiplePeople == true else { return }
                self.showsShare = true
            }
            .onChange(of: self.viewModel?.currentSessionTarget) { _, _ in
                self.linkedSession = nil
                self.showsPeople = false
                self.showsShare = false
                self.discardSideChatDraft()
                self.sideChat = nil
                self.sideChatRequest = nil
                self.foundSideChats = nil
            }
    }

    /// The header opens the info page only for a saved chat that is not mid-handoff.
    private var canOpenInfo: Bool {
        self.viewModel != nil && self.childKey == nil && self.viewModel?.isNewChatDraft == false &&
            !self.isGatewayTransitionPending &&
            !(self.isAttachmentOwnerPinned && self.appModel.chatPresentation.ownerID != self.appModel
                .chatViewModelOwnerID)
    }

    private func openInfo() {
        guard let viewModel, self.canOpenInfo else { return }
        // Media and Automations load inside the page; opening never waits on the Gateway.
        self.infoVisit = ChatInfoVisit(
            model: viewModel,
            kind: self.isMainChat ? .mainProfile : .chat,
            agentName: self.agentDisplayName,
            badge: self.agentBadge,
            avatar: self.agentAvatarImage,
            gatewayID: self.appModel.chatTranscriptCacheGatewayID,
            agentID: self.currentAgentID,
            uncommittedChanges: self.checkoutChanges.flatMap { $0.read == self.checkoutRead ? $0.value : nil },
            reviewsChanges: self.changesAvailable != nil && self.changesAvailable == self.changesAvailability)
    }

    /// Pulling up past the end of the chat is off until it is turned on in Settings > Chat; then it goes
    /// where the setting says. A choice with nothing to open from here falls back to Sessions.
    private var endPull: OpenClawChatEndPull? {
        guard self.endPullEnabled, let sessions = self.sessionsEndPull else { return nil }
        let shortcut = ChatEndPullShortcut.destination(
            stored: self.endPullShortcut,
            isMainChat: self.isMainChat,
            hasInfoPage: self.canOpenInfo,
            canStartNewChat: self.viewModel?.isNewChatDraft == false && self.canStartNewChat)
        switch shortcut {
        case .sessions:
            return sessions
        case .mainChat:
            return OpenClawChatEndPull(title: shortcut.title) {
                self.handOff { self.appModel.openChat(sessionKey: nil) }
            }
        case .chatInfo:
            // The main chat's page is the agent's profile.
            let title = self.isMainChat ? String(localized: "Agent info") : shortcut.title
            return OpenClawChatEndPull(title: title) {
                self.handOff(waitsForArrival: true) { self.openInfo() }
            }
        case .newChat:
            // The same request as New Chat in the chat menu.
            return OpenClawChatEndPull(title: shortcut.title) {
                guard self.canStartNewChat else { return }
                self.handOff { self.appModel.requestNewChat() }
            }
        }
    }

    /// Lifts the chat out and brings the destination up, the way RootTabs opens Sessions.
    private func handOff(waitsForArrival: Bool = false, _ open: @escaping @MainActor () -> Void) {
        guard let handoff = self.endPullHandoff else {
            ChatEndPullShortcut.dismissPreview()
            return open()
        }
        handoff.open(reduceMotion: self.reduceMotion, waitsForArrival: waitsForArrival, open)
    }

    private var chatHeader: some View {
        GlassEffectContainer(spacing: 8) {
            HStack(alignment: self.isMainChat ? .top : .center, spacing: 8) {
                if self.childKey != nil {
                    ChatBackButton()
                        .disabled(self.isAttachmentOwnerPinned)
                } else if let headerSidebarAction {
                    OpenClawSidebarControlButton(action: headerSidebarAction)
                } else if self.isMainChat {
                    Color.clear
                        .frame(
                            width: OpenClawProMetric.compactControlSize,
                            height: OpenClawProMetric.compactControlSize)
                        .accessibilityHidden(true)
                }
                if self.isWaitingForAlertChat {
                    Spacer()
                } else {
                    self.headerAgentIdentity
                        .frame(maxWidth: .infinity, alignment: self.isMainChat ? .center : .leading)
                        // Over the identity's frame, so the main chat's agent stays centered.
                        .overlay(alignment: .topTrailing) { if self.isMainChat { self.peoplePill } }
                    if !self.isMainChat { self.peoplePill }
                    if self.offersChatActions { self.chatActionsMenu }
                }
            }
            .padding(.horizontal, OpenClawProMetric.pagePadding)
            .padding(.vertical, 4)
        }
    }

    @available(iOS 27.1, *)
    @ToolbarContentBuilder
    private var chatToolbar: some ToolbarContent {
        if let headerSidebarAction {
            OpenClawSidebarToolbarItem(action: headerSidebarAction, placement: .topBarLeading)
        }
        if !self.isWaitingForAlertChat {
            ToolbarItem(placement: self.showsTitleInNavigationBar ? .topBarLeading : .principal) {
                self.headerAgentIdentity.modifier(self.coveredBarItem)
            }
            .axisBehavior(.horizontalOnly)
            .sharedBackgroundVisibility(.hidden)
            if self.viewModel?.sessionViewers.isEmpty == false {
                ToolbarItem(placement: .topBarTrailing) {
                    self.peoplePill.modifier(self.coveredBarItem)
                }
                .sharedBackgroundVisibility(.hidden)
            }
            if self.offersChatActions {
                ToolbarItem(placement: .topBarTrailing) {
                    self.chatActionsMenu.modifier(self.coveredBarItem)
                }
                .axisBehavior(.verticalPreferred)
                .sharedBackgroundVisibility(.hidden)
            }
        }
    }

    private var coveredBarItem: RootSidebarCoveredBarItem {
        RootSidebarCoveredBarItem(
            presentation: self.usesVerticalToolbar ? self.headerSidebarAction?.drawerPresentation : nil)
    }

    private var chatTalkControl: OpenClawChatTalkControl {
        var control = Self.talkControl(appModel: self.appModel)
        if self.appModel.talkMode.isEnabled,
           self.hasOpenedVideoCall || self.appModel.talkMode.canShareCamera || self.appModel.talkMode.isCameraSharing
        {
            control.showCall = { self.showsVideoCall = true }
        }
        return control
    }

    @ViewBuilder
    private var chatSurface: some View {
        if let viewModel {
            let owner = self.appModel.chatPresentation
            let presentationID = owner.presentationID
            OpenClawChatView(
                viewModel: viewModel,
                resolveComposerModel: owner.composerModelResolver(),
                loadsOnAppear: false,
                drawsBackground: true,
                showsSessionSwitcher: false,
                userAccent: OpenClawBrand.accent,
                displayOptions: self.chatTraceDisplayOptions(
                    reasoningVisible: owner.activeSessionPresentation?.reasoningVisible == true),
                assistantName: self.agentDisplayName,
                assistantRecoveryName: self.appModel.chatAgentKnownName(for: self.isAttachmentOwnerPinned
                    ? self.appModel.chatPresentation.presentationAgentID : self.currentAgentID),
                assistantAvatarText: self.agentBadge,
                assistantAvatarTint: OpenClawBrand.accent,
                assistantAvatarImage: self.agentAvatarImage,
                composerChrome: .clean,
                isComposerEnabled: self.gatewayConnected || self.canQueueOffline,
                allowsOfflineDraft: self.appModel.chatTranscriptCacheGatewayID != nil,
                messagePlaceholder: self.messagePlaceholder,
                showsEmptyStateNotice: false,
                showsTurnRecap: false,
                talkControl: Self.shouldExposeCaptureControl(
                    isAttachmentOwnerPinned: viewModel.isAttachmentOwnerPinned,
                    isCaptureInFlight: self.appModel.talkMode.showsChatTalkBar)
                    ? self.chatTalkControl
                    : nil,
                dictationControl: Self.shouldExposeCaptureControl(
                    isAttachmentOwnerPinned: viewModel.isAttachmentOwnerPinned,
                    isCaptureInFlight: self.appModel.isChatDictationPending || self.appModel.isChatDictationActive)
                    ? Self.dictationControl(appModel: self.appModel)
                    : nil,
                voiceNoteControl: self.parentVoiceNoteControl,
                speech: self.speech,
                mediaPlaybackAllowed: {
                    !self.appModel.talkMode.isEnabled &&
                        !self.appModel.talkMode.hasActivePushToTalkSession &&
                        !self.appModel.voiceNoteRecorder.ownsPendingChatAttachment
                },
                firstConnectionNotice: self.startFirstGatewaySetup.map { start in
                    OpenClawChatFirstConnectionNotice(
                        title: String(localized: "Not connected yet"),
                        message: UIDevice.current.userInterfaceIdiom == .pad
                            ? String(localized: "Connect this iPad to OpenClaw on your computer.")
                            : String(localized: "Connect this iPhone to OpenClaw on your computer."),
                        actionTitle: String(localized: "Connect"),
                        action: start)
                })
                .environment(\.openClawChatPluginTile, OpenClawChatPluginTile { id, name in
                    AnyView(ChatPluginRecommendationTile(id: id, fallbackName: name))
                })
                .environment(
                    \.openClawEmbeddedBrowserUnavailableReason,
                    self.appModel.activeGatewayConnectConfig?.ingressAuthorization == nil ? nil :
                        "This widget needs browser access. Use native chat or open Gateway settings.")
                .environment(
                    \.openClawChatDraftIdentity,
                    viewModel.isNewChatDraft ? AnyView(self.newChatIdentity(viewModel: viewModel)) : nil)
                .environment(
                    \.openClawChatFloatingHeader,
                    self.usesNativeToolbar
                        ? AnyView(Color.clear.frame(height: self.compactToolbarInset).allowsHitTesting(false))
                        : AnyView(self.chatHeader.toastTopBar()))
                .environment(
                    \.openClawChatComposerAccessory,
                    viewModel.isNewChatDraft ? nil : AnyView(
                        ChatSessionApproval(
                            sessionKey: viewModel.sessionKey,
                            agentID: self.appModel.chatAgentId,
                            agentName: self.agentDisplayName)
                            .id(viewModel.sessionKey)))
                .environment(\.openClawChatShowsDisconnectNotice, self.startFirstGatewaySetup != nil)
                // A pending connection disables the transcript and composer, while the sidebar
                // stays usable so the person can get to Gateway settings.
                .environment(\.openClawChatInteractionsDisabled, self.isGatewayTransitionPending)
                .environment(\.openClawChatWrapCodeLines, self.wrapsCodeLines)
                .environment(\.openClawChatEndPull, self.endPull)
                .onChange(of: self.followUpMode, initial: true) { _, mode in
                    viewModel.defaultFollowUpMode = OpenClawChatQueueMode(rawValue: mode)
                }
                .openClawChatComposerPanels(viewModel: viewModel)
                .modifier(ChatConnectionStrip(strip: viewModel.statusStrip, input: self.connectionStripInput))
                .id(presentationID)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        } else {
            VStack(spacing: 0) {
                if !self.usesNativeToolbar {
                    self.chatHeader.toastTopBar().padding(.top, OpenClawChatView.headerTopPadding)
                }
                if self.isWaitingForAlertChat {
                    OpenClawChatView.loadingTranscript.padding(.top, self.compactToolbarInset)
                } else {
                    Color.clear
                }
            }
            .background(OpenClawProBackground())
        }
    }

    fileprivate static let headerAvatarSize: CGFloat = 38

    private func headerIdentityBadge(size: CGFloat = ChatProTab.headerAvatarSize) -> some View {
        let image = self.agentAvatarImage
        let showsInitials = !self.isHeaderTitlePending
        return ChatVoiceAvatar(talkMode: self.appModel.talkMode, avatarSize: size) {
            Group {
                if let image {
                    Image(uiImage: image).resizable().scaledToFill()
                } else if showsInitials {
                    Text(self.agentBadge)
                        .font(OpenClawType.avatar(size: self.agentBadge.count > 2 ? 12 : 16))
                        .foregroundStyle(.white)
                        .minimumScaleFactor(0.6)
                        .lineLimit(1)
                } else {
                    ChatHeaderTitlePlaceholder.ink
                }
            }
            .frame(width: size, height: size)
            .background {
                if image == nil, showsInitials {
                    Circle().fill(OpenClawBrand.carapaceElevated)
                }
            }
            .clipShape(Circle())
        }
        // Let the waveform draw beyond the badge without moving the toolbar or call status.
        .frame(width: size + 4, height: size + 4)
        .accessibilityElement(children: .ignore)
    }

    private var isMainChat: Bool {
        self.appModel.chatPresentation.activeSessionPresentation?.isMain == true ||
            OpenClawChatSessionKey.matchesIncludingDefaultMainAlias(
                self.viewModel?.sessionKey ?? self.appModel.chatSessionKey,
                self.appModel.mainSessionKey)
    }

    @ViewBuilder
    private func newChatIdentity(viewModel: OpenClawChatViewModel) -> some View {
        let agents = self.appModel.displayAgents
        let selectedAgent = agents.first { $0.id == self.currentAgentID }
        VStack(spacing: 10) {
            self.headerIdentityBadge(size: 80)
                .allowsHitTesting(false)
            if agents.count > 1 {
                Menu {
                    Picker(selection: Binding(
                        get: { self.currentAgentID },
                        set: { agentID in
                            guard agentID != self.currentAgentID else { return }
                            viewModel.startNewChatDraft(agentID: agentID)
                        })) {
                            ForEach(agents, id: \.id) { agent in
                                AgentMenuLabel(agent: agent)
                                    .font(OpenClawType.body)
                                    .tag(agent.id)
                            }
                        } label: {
                            Text("Agent").font(OpenClawType.body)
                        }
                        .pickerStyle(.inline)
                } label: {
                    HStack(spacing: 6) {
                        Text(verbatim: selectedAgent.map(AgentIdentityPresentation.displayName(for:))
                            ?? self.agentDisplayName)
                            .font(OpenClawType.title3SemiBold)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 10, weight: .semibold))
                    }
                    .foregroundStyle(.primary)
                    .frame(minHeight: 44)
                }
                .disabled(viewModel.hasProjectSelection)
                .accessibilityIdentifier("chat-draft-agent-picker")
            } else {
                Text(verbatim: self.agentDisplayName)
                    .font(OpenClawType.title3SemiBold)
                    .allowsHitTesting(false)
            }
        }
        .padding(.horizontal, OpenClawProMetric.pagePadding)
    }

    private var mainChatIdentity: some View {
        let avatarSize: CGFloat = 50
        let dockOverlap: CGFloat = 5
        return Text(verbatim: self.agentDisplayName)
            .font(OpenClawType.subheadSemiBold)
            .lineLimit(1)
            .padding(.horizontal, 12)
            .padding(.vertical, 4)
            .glassEffect(.regular, in: ChatAgentNameCapsule(avatarSize: avatarSize, overlap: dockOverlap))
            .padding(.top, avatarSize + 2 - dockOverlap)
            .overlay(alignment: .top) {
                self.headerIdentityBadge(size: avatarSize)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(verbatim: self.headerAgentAccessibilityLabel))
            .accessibilityIdentifier("chat-agent-identity")
    }

    @ViewBuilder
    private var headerAgentIdentity: some View {
        if let childKey, let childName {
            self.sessionHeaderText(title: childName, subtitle: self.viewModel?.subagentChatStatus(for: childKey))
        } else if self.viewModel?.isNewChatDraft == true {
            Color.clear.frame(width: 0, height: 0).accessibilityHidden(true)
        } else {
            Button {
                self.openInfo()
            } label: {
                if self.showsTitleInNavigationBar {
                    self.headerIdentityBadge()
                        .contentShape(Circle())
                } else if self.showsMainChatIdentity {
                    self.mainChatIdentity
                } else {
                    self.headerAgentIdentityLabel
                        .contentShape(Rectangle())
                }
            }
            .buttonStyle(ChatIdentityButtonStyle())
            .disabled(self.viewModel == nil || self.childKey != nil || self.isGatewayTransitionPending ||
                self.isAttachmentOwnerPinned && self.appModel.chatPresentation.ownerID != self.appModel
                .chatViewModelOwnerID)
            .accessibilityLabel(Text(verbatim: self.headerAgentAccessibilityLabel))
            .accessibilityIdentifier("chat-agent-identity")
        }
    }

    private var headerAgentIdentityLabel: some View {
        HStack(spacing: 4) {
            self.headerIdentityBadge()
            ZStack(alignment: .leading) {
                if self.isHeaderTitlePending {
                    ChatHeaderTitlePlaceholder()
                        .transition(.opacity)
                } else {
                    self.sessionHeaderText(
                        title: self.headerSessionTitle,
                        subtitle: self.headerProjectName)
                        .transition(.opacity)
                }
            }
            .animation(self.reduceMotion ? nil : .easeOut(duration: 0.2), value: self.isHeaderTitlePending)
        }
        .frame(maxWidth: self.usesNativeToolbar ? nil : .infinity, alignment: .leading)
    }

    /// An existing chat whose row has not arrived yet, while it connects and loads. Its title waits
    /// as a placeholder, like the transcript below it, rather than showing the agent's name in the
    /// title's place. Once history has loaded, the header shows what it has.
    private var isHeaderTitlePending: Bool {
        guard self.childKey == nil, !self.isMainChat, self.headerSessionTitle == nil else { return false }
        // A cold start opens the chat before the Gateway connects and the chat itself exists.
        guard let viewModel else { return true }
        // Offline, the chat reports the lost connection while it waits; the title is still unknown.
        return !viewModel.isNewChatDraft && !viewModel.hasLoadedLiveHistory
    }

    private func sessionHeaderText(title: String?, subtitle: String?) -> some View {
        let name = Text(verbatim: title ?? self.agentDisplayName)
            .font(title == nil ? OpenClawType.subheadSemiBold : OpenClawType.subheadSemiBold(growingBelowDefaultBy: 1))
        return ZStack(alignment: .leading) {
            if self.childKey != nil, !self.usesNativeToolbar {
                // At large text sizes the two-line name can be taller than either glass control.
                name.lineLimit(2, reservesSpace: true).hidden().accessibilityHidden(true)
            }
            VStack(alignment: self.usesNativeToolbar && self.childKey != nil ? .center : .leading, spacing: 0) {
                name.lineLimit(self.usesNativeToolbar || subtitle != nil ? 1 : 2)
                    .accessibilityIdentifier("chat-header-title")
                if let subtitle {
                    Text(verbatim: subtitle)
                        .font(OpenClawType.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .accessibilityIdentifier("chat-header-subtitle")
                }
            }
            .shadow(color: self.titleHalo, radius: 1.5)
            .shadow(color: self.titleHalo, radius: 4)
        }
        .multilineTextAlignment(.leading)
    }

    private var titleHalo: Color {
        self.usesNativeToolbar ? .clear : OpenClawBrand.canvas
    }

    /// Use the tapped row while the chat's own facts have no title yet.
    private var headerNonMainSession: IOSChatViewModelOwner.ActiveSessionPresentation.Header? {
        let key = self.viewModel?.sessionKey ?? self.appModel.chatSessionKey
        guard !OpenClawChatSessionKey.matchesIncludingDefaultMainAlias(key, self.appModel.mainSessionKey) else {
            return nil
        }
        let live = self.appModel.chatPresentation.activeSessionPresentation?.header
        let header = live?.title != nil ? live :
            self.appModel.chatSessionPreview(for: key)
            .map(IOSChatViewModelOwner.ActiveSessionPresentation.Header.init) ?? live
        return header?.isMain == true ? nil : header
    }

    private var headerSessionTitle: String? {
        let title = self.headerNonMainSession?.title
        return self.viewModel?.activeSessionEntry()?.createdSurface == "side-chat" ? ChatSideChat.title(title) : title
    }

    private var headerProjectName: String? {
        self.headerNonMainSession?.project
    }

    private var headerAgentAccessibilityLabel: String {
        let identity = "\(self.agentDisplayName), \(Self.voiceAccessibilityStatus(appModel: self.appModel))"
        guard let title = headerSessionTitle else { return identity }
        return [identity, title, self.headerProjectName].compactMap(\.self).joined(separator: ". ")
    }

    static func voiceAccessibilityStatus(appModel: NodeAppModel) -> String {
        appModel.talkMode.showsChatTalkBar
            ? self.talkControl(appModel: appModel).statusPhrase
            : String(localized: "Voice off")
    }

    static func talkControl(appModel: NodeAppModel) -> OpenClawChatTalkControl {
        let showsGatewayPushToTalk = !appModel.talkMode.isEnabled && appModel.talkMode.isGatewayPushToTalkRecording
        var control = OpenClawChatTalkControl(
            isEnabled: appModel.talkMode.showsChatTalkBar,
            isListening: appModel.talkMode.isListening,
            isSpeaking: appModel.talkMode.isSpeaking,
            isGatewayConnected: appModel.talkMode.isGatewayConnected,
            statusText: appModel.talkMode.statusText,
            phase: appModel.talkMode.chatPhase,
            providerLabel: appModel.talkMode.gatewayTalkProviderLabel,
            levelProvider: {
                if appModel.talkMode.isSpeaking {
                    return appModel.talkMode.playbackLevel ?? 0
                }
                if appModel.talkMode.isListening {
                    return appModel.talkMode.micLevel
                }
                return 0
            },
            isMicrophoneMuted: appModel.talkMode.isMicrophoneMuted,
            toggleMicrophone: {
                Task {
                    await appModel.talkMode.setMicrophoneMuted(!appModel.talkMode.isMicrophoneMuted)
                }
            },
            // The words heard so far, while the person speaks; empty in every other phase.
            partialTranscript: appModel.talkMode.isListening ? appModel.talkMode.lastTranscript : "",
            inputDevices: self.talkInputDevices,
            selectedInputDeviceID: self.selectedTalkInputDeviceID(appModel: appModel),
            selectInputDevice: { deviceID in
                appModel.talkMode.selectInputDevice(deviceID)
            },
            openSettings: {
                if let url = URL(string: UIApplication.openSettingsURLString) {
                    UIApplication.shared.open(url)
                }
            },
            toggle: { sessionKey in
                if showsGatewayPushToTalk {
                    appModel.cancelGatewayPushToTalk()
                    return
                }
                if !appModel.talkMode.isEnabled {
                    appModel.focusChatSession(sessionKey)
                }
                appModel.setTalkEnabled(!appModel.talkMode.isEnabled)
            })
        if appModel.talkMode.isRealtimeActive {
            control.audioMode = .live
        } else if appModel.talkMode.isUsingSpeechFallback {
            control.audioMode = .speechFallback
        }
        if !showsGatewayPushToTalk, appModel.talkMode.canRetryRealtime {
            control.retryLive = {
                Task { await appModel.talkMode.retryRealtime() }
            }
        }
        if showsGatewayPushToTalk {
            control.isMicrophoneMuted = false
            control.toggleMicrophone = nil
            control.endAccessibilityLabel = String(localized: "Cancel recording")
        } else if UIDevice.current.userInterfaceIdiom != .phone {
            control.cameraFacing = appModel.preferredCameraFacing == .front ? .front : .back
            control.flipCamera = { appModel.flipPreferredCameraFacing() }
        }
        return control
    }

    private static var talkInputDevices: [OpenClawChatAudioInputDevice] {
        (AVAudioSession.sharedInstance().availableInputs ?? []).map { input in
            OpenClawChatAudioInputDevice(id: input.uid, name: input.portName)
        }
    }

    private static func selectedTalkInputDeviceID(appModel: NodeAppModel) -> String? {
        guard let preferredID = appModel.talkMode.preferredInputDeviceID,
              talkInputDevices.contains(where: { $0.id == preferredID })
        else { return nil }
        return preferredID
    }

    static func dictationControl(appModel: NodeAppModel) -> OpenClawChatDictationControl {
        OpenClawChatDictationControl(
            phase: appModel.chatDictationPhase,
            isAvailable: !appModel.isTalkCaptureActive || appModel.chatDictationPhase != .idle,
            partialTranscript: appModel.chatDictationPartialTranscript,
            level: 0,
            levelProvider: { appModel.chatDictationLevel },
            start: {
                try await appModel.transcribeChatDraft()
            },
            finish: {
                appModel.finishChatDictation()
            },
            cancel: {
                appModel.cancelChatDictation()
            })
    }

    private var voiceNoteControl: OpenClawChatVoiceNoteControl {
        OpenClawChatVoiceNoteControl(
            recorder: self.appModel.voiceNoteRecorder,
            isTalkActive: self.appModel.isTalkCaptureActive)
    }

    /// Who else has this chat open; nothing on a Gateway only one person signs in to.
    @ViewBuilder
    private var peoplePill: some View {
        if let viewers = self.viewModel?.sessionViewers, !viewers.isEmpty {
            Button { self.showsPeople = true } label: { ChatPeoplePill(viewers: viewers) }
                .buttonStyle(.plain)
                .accessibilityHint(Text("Shows everyone in this chat"))
        }
    }

    private var offersChatActions: Bool {
        self.viewModel?.isNewChatDraft != true
    }

    private var chatActionsMenu: some View {
        ChatActionsMenu(
            viewModel: self.viewModel,
            isMainChat: self.isMainChat,
            // The button that opens the page needs a horizontal bar.
            hasInfoPage: self.childKey == nil && self.viewModel?.isNewChatDraft == false && !self.usesVerticalToolbar,
            isDisabled: self.areSessionActionsDisabled,
            canStartNewChat: self.canStartNewChat,
            newChat: {
                guard self.canStartNewChat else { return }
                self.appModel.requestNewChat()
            },
            // Sharing needs someone to share with: a Gateway several people sign in to.
            share: self.viewModel?.gatewayHasMultiplePeople == true ? { self.showsShare = true } : nil,
            sideChat: self.openSideChat,
            sideRail: self.headerSidebarAction?.sideRail)
    }

    /// Chat follows the operator session; buildChat reports connected only when it can serve chat.
    private var gatewayConnected: Bool {
        self.gatewayDisplayState == .connected
    }

    private var gatewayDisplayState: GatewayDisplayState {
        Self.presentationGatewayState(
            current: GatewayStatusBuilder.buildChat(appModel: self.appModel),
            isAttachmentOwnerPinned: self.isAttachmentOwnerPinned,
            capturedOwnerID: self.appModel.chatPresentation.ownerID,
            currentOwnerID: self.appModel.chatViewModelOwnerID)
    }

    nonisolated static func presentationGatewayState(
        current: GatewayDisplayState,
        isAttachmentOwnerPinned: Bool,
        capturedOwnerID: String,
        currentOwnerID: String) -> GatewayDisplayState
    {
        if isAttachmentOwnerPinned, capturedOwnerID != currentOwnerID {
            return .disconnected
        }
        return current
    }

    /// Attachment pinning blocks new capture, but starting or active capture must keep its stop control.
    nonisolated static func shouldExposeCaptureControl(
        isAttachmentOwnerPinned: Bool,
        isCaptureInFlight: Bool) -> Bool
    {
        !isAttachmentOwnerPinned || isCaptureInFlight
    }

    /// The strip above the composer says why it can't send, so the field keeps its usual prompt.
    private var messagePlaceholder: String {
        if self.childKey != nil { return String(localized: "Message subagent") }
        return String(format: String(localized: "Message %@"), self.agentDisplayName)
    }

    private var connectionStripInput: ChatConnectionStatus.Input {
        ChatConnectionStatus.Input(
            state: self.gatewayDisplayState,
            problem: self.appModel.lastGatewayProblem,
            approvalFailedUnreachable: self.appModel.pendingExecApprovalFailedUnreachable,
            isFirstSetup: self.startFirstGatewaySetup != nil,
            isTalkActive: self.appModel.talkMode.isEnabled)
    }

    private var canQueueOffline: Bool {
        self.viewModel?.supportsOfflineTextOutbox == true &&
            (self.isAttachmentOwnerPinned
                ? self.appModel.chatPresentation.hasVerifiedOfflineRoutingIdentity
                : self.appModel.hasVerifiedChatOfflineRoutingIdentity)
    }

    private var isAttachmentOwnerPinned: Bool {
        self.viewModel?.isAttachmentOwnerPinned == true
    }

    private var currentAgentID: String {
        self.appModel.chatAgentId.trimmedNonEmpty ?? "main"
    }

    private var currentActiveAgent: AgentSummary? {
        self.appModel.displayAgents.first { $0.id == self.currentAgentID }
    }

    /// Identity name first (`NodeAppModel.chatAgentName`), then the roster name or id.
    private var currentAgentDisplayName: String {
        self.appModel.chatAgentName
    }

    private var agentDisplayName: String {
        self.isAttachmentOwnerPinned ? self.appModel.chatPresentation.presentationAgentName : self
            .currentAgentDisplayName
    }

    private var currentAgentBadge: String {
        AgentIdentityPresentation.badge(
            avatarText: self.currentActiveAgent?.identity?["emoji"]?.value as? String,
            displayName: self.currentAgentDisplayName)
    }

    private var agentBadge: String {
        self.isAttachmentOwnerPinned ? self.appModel.chatPresentation.presentationAgentBadge : self.currentAgentBadge
    }

    private var agentAvatarImage: UIImage? {
        self.isAttachmentOwnerPinned
            ? self.appModel.chatPresentation.presentationAgentAvatar
            : self.appModel.agentAvatarImage(for: self.currentActiveAgent?.id ?? self.appModel.chatAgentId)
    }
}

/// The session title's place while an existing chat loads: one still bar on the title's baseline,
/// as tall as its capitals, in the transcript skeleton's tone. No motion and no label; the title
/// fades in over it.
private struct ChatHeaderTitlePlaceholder: View {
    static let ink = Color.primary.opacity(0.07)

    /// Cap height of the title's 15-point face, scaled with Dynamic Type.
    @ScaledMetric(relativeTo: .subheadline) private var capHeight: CGFloat = 11
    @ScaledMetric(relativeTo: .subheadline) private var width: CGFloat = 132

    var body: some View {
        // A blank title in the title's font gives the bar the title's line box and baseline.
        Text(verbatim: " ")
            .font(OpenClawType.subheadSemiBold)
            .frame(width: self.width, alignment: .leading)
            .overlay(alignment: Alignment(horizontal: .leading, vertical: .firstTextBaseline)) {
                RoundedRectangle(cornerRadius: self.capHeight / 2.5, style: .continuous)
                    .fill(Self.ink)
                    .frame(width: self.width, height: self.capHeight)
                    .alignmentGuide(.firstTextBaseline) { $0[.bottom] }
            }
            .accessibilityHidden(true)
    }
}

/// UIKit normally gates its interactive pop on a visible navigation bar. The floating header
/// replaces that bar, not the navigation stack or its edge-driven transition.
private struct ChatNativeEdgeBack: UIViewControllerRepresentable {
    let usesFloatingHeader: Bool
    let isBlocked: Bool

    func makeUIViewController(context _: Context) -> Controller {
        Controller()
    }

    func updateUIViewController(_ controller: Controller, context _: Context) {
        controller.update(usesFloatingHeader: self.usesFloatingHeader, isBlocked: self.isBlocked)
    }

    static func dismantleUIViewController(_ controller: Controller, coordinator _: ()) {
        controller.restore()
    }

    final class Controller: UIViewController {
        private weak var edge: UIGestureRecognizer?
        private weak var contentPop: UIGestureRecognizer?
        private weak var previousDelegate: UIGestureRecognizerDelegate?
        private var wasEnabled = false
        private var wasContentPopEnabled = false
        private var usesFloatingHeader = false
        private var isBlocked = false

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            guard self.edge == nil, let navigationController, navigationController.viewControllers.count > 1,
                  let edge = navigationController.interactivePopGestureRecognizer else { return }
            self.edge = edge
            self.previousDelegate = edge.delegate
            self.wasEnabled = edge.isEnabled
            self.contentPop = navigationController.interactiveContentPopGestureRecognizer
            self.wasContentPopEnabled = self.contentPop?.isEnabled == true
            self.applyGestureState()
        }

        func update(usesFloatingHeader: Bool, isBlocked: Bool) {
            guard self.usesFloatingHeader != usesFloatingHeader || self.isBlocked != isBlocked else { return }
            self.usesFloatingHeader = usesFloatingHeader
            self.isBlocked = isBlocked
            self.applyGestureState()
        }

        private func applyGestureState() {
            // A pop must not remove the route while the chat owner refuses to switch sessions.
            self.edge?.delegate = self.usesFloatingHeader ? nil : self.previousDelegate
            self.edge?.isEnabled = !self.isBlocked && (self.usesFloatingHeader || self.wasEnabled)
            self.contentPop?.isEnabled = !self.isBlocked && self.wasContentPopEnabled
        }

        override func viewDidDisappear(_ animated: Bool) {
            super.viewDidDisappear(animated)
            self.restore()
        }

        func restore() {
            guard let edge else { return }
            edge.delegate = self.previousDelegate
            edge.isEnabled = self.wasEnabled
            self.contentPop?.isEnabled = self.wasContentPopEnabled
            self.contentPop = nil
            self.edge = nil
        }
    }
}

private struct ChatAgentNameCapsule: Shape {
    let avatarSize: CGFloat
    let overlap: CGFloat

    func path(in rect: CGRect) -> Path {
        // Liquid Glass can render above sibling views. Keep its edge just inside the avatar.
        let avatarBounds = CGRect(
            x: rect.midX - self.avatarSize / 2,
            y: rect.minY + self.overlap - self.avatarSize,
            width: self.avatarSize,
            height: self.avatarSize)
        return Capsule().path(in: rect).subtracting(Path(ellipseIn: avatarBounds.insetBy(dx: 0.5, dy: 0.5)))
    }
}

/// Keep live metering inside the avatar rather than observing it while building the chat surface.
struct ChatVoiceAvatar<Avatar: View>: View {
    let talkMode: TalkModeManager
    private let avatar: Avatar
    private let avatarSize: CGFloat

    init(
        talkMode: TalkModeManager,
        avatarSize: CGFloat = ChatProTab.headerAvatarSize,
        @ViewBuilder avatar: () -> Avatar)
    {
        self.talkMode = talkMode
        self.avatarSize = avatarSize
        self.avatar = avatar()
    }

    var body: TalkAvatarWaveformView<Avatar> {
        TalkAvatarWaveformView(
            phase: self.phase,
            palette: .openClawBrand,
            diameter: max(self.avatarSize + 8, self.avatarSize * 1.2),
            avatarDiameter: self.avatarSize)
        {
            self.avatar
        }
    }

    private var phase: TalkWaveformPhase {
        guard self.talkMode.isEnabled else { return .idle }
        if self.talkMode.isSpeaking {
            return .speaking(level: self.talkMode.playbackLevel)
        }
        if self.talkMode.isListening {
            return .listening(
                level: self.talkMode.micLevel,
                speechActive: self.talkMode.isUserSpeechDetected)
        }
        return .idle
    }
}

/// RootTabs rebuilds the chat tab with fresh closures on every sidebar open and close.
/// Compare header controls and first-run action availability, not closure identity.
/// The closures call RootTabs methods that read its live state.
/// The tab's own model, environment, and state reads still invalidate it directly.
extension ChatProTab: @MainActor Equatable {
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.isCurrentRoute == rhs.isCurrentRoute &&
            lhs.childKey == rhs.childKey && lhs.childName == rhs.childName &&
            lhs.hasVerticalToolbar == rhs.hasVerticalToolbar &&
            lhs.headerSidebarAction?.systemName == rhs.headerSidebarAction?.systemName &&
            lhs.headerSidebarAction?.accessibilityIdentifier == rhs.headerSidebarAction?.accessibilityIdentifier &&
            lhs.headerSidebarAction?.drawerPresentation === rhs.headerSidebarAction?.drawerPresentation &&
            lhs.headerSidebarAction?.hasApprovalAttention == rhs.headerSidebarAction?.hasApprovalAttention &&
            (lhs.startFirstGatewaySetup != nil) == (rhs.startFirstGatewaySetup != nil)
    }
}
