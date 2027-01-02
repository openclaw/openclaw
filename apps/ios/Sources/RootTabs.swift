import OpenClawChatUI
import OpenClawKit
import SwiftUI
import UIKit

private struct RootSidebarDeferredLayer: View {
    let presentation: RootSidebarPresentation
    let isDrawerLayout: Bool
    let makeSidebar: () -> AnyView
    @State private var hasMounted = false

    private var shouldMount: Bool {
        self.hasMounted || !self.isDrawerLayout || self.presentation.isPresented ||
            self.presentation.isTracking || self.presentation.isSettledPresented
    }

    var body: some View {
        Group {
            if self.shouldMount {
                self.makeSidebar()
            } else {
                Color.clear
            }
        }
        .onChange(of: self.shouldMount, initial: true) { _, mounted in
            if mounted, !self.hasMounted { self.hasMounted = true }
        }
        .task(id: self.isDrawerLayout) {
            guard self.isDrawerLayout, !self.hasMounted else { return }
            do {
                try await Task.sleep(for: .milliseconds(750))
            } catch {
                return
            }
            guard !Task.isCancelled else { return }
            self.hasMounted = true
        }
    }
}

/// Re-evaluates only `content` when the settled visibility changes.
private struct RootSidebarSettledReader<Content: View>: View {
    let presentation: RootSidebarPresentation
    @ViewBuilder let content: (Bool) -> Content

    var body: some View {
        self.content(self.presentation.isSettledPresented)
    }
}

/// Applies the settled drawer coverage to the chat. Reading it here keeps a toggle from
/// re-evaluating the destination views that RootTabs builds.
struct RootSidebarObscuredEnvironment: ViewModifier {
    let presentation: RootSidebarPresentation
    let isDrawerLayout: Bool
    let isRootCovered: Bool
    @State private var cover = OpenClawChatCover()

    func body(content: Content) -> some View {
        content
            .environment(\.openClawChatCover, self.cover)
            .onChange(
                of: self.isRootCovered || (self.isDrawerLayout && self.presentation.isSettledPresented),
                initial: true)
            { _, isCovered in
                self.cover.isCovered = isCovered
            }
    }
}

struct RootTabs: View {
    struct SessionObserverTaskIdentity: Equatable {
        let sidebarRefreshID: String
        let isSceneActive: Bool
        let isSidebarVisible: Bool

        var isObserverVisible: Bool {
            self.isSceneActive && self.isSidebarVisible
        }
    }

    private struct ChatOwnerTaskIdentity: Equatable {
        let route: String
        let sessionKey: String
        let routingContract: String?
        let isConnected: Bool
        let isSceneActive: Bool
        let isRecording: Bool
        let isAttachmentOwnerPinned: Bool
        let newChatRequestID: Int
        let authority: GatewayConnectConfig.ControlUIInputs?
    }

    @Environment(NodeAppModel.self) private var appModel
    @Environment(VoiceWakeManager.self) private var voiceWake
    @Environment(GatewayConnectionController.self) private var gatewayController
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.openClawHasVerticalToolbar) private var hasVerticalToolbar
    @Environment(\.openClawVerticalToolbarEdge) private var verticalToolbarEdge
    @StoredPreference("screen.preventSleep") private var preventSleep: Bool = true
    @StoredPreference("onboarding.requestID") private var onboardingRequestID: Int = 0
    @StoredPreference("gateway.onboardingComplete") private var onboardingComplete: Bool = false
    @StoredPreference("gateway.hasConnectedOnce") private var hasConnectedOnce: Bool = false
    @StoredPreference("gateway.preferredStableID") private var preferredGatewayStableID: String = ""
    @StoredPreference("gateway.manual.enabled") private var manualGatewayEnabled: Bool = false
    @StoredPreference("gateway.manual.host") private var manualGatewayHost: String = ""
    @StoredPreference("onboarding.quickSetupDismissed") private var quickSetupDismissed: Bool = false
    @State private var selectedSidebarDestination: SidebarDestination = Self.initialSidebarDestination
    @State private var endPullHandoff = ChatEndPullHandoff()
    @State private var sidebarModel = RootSidebarModel()
    @State private var isSearchPresented = false
    /// What a search result opens once the cover is gone, so a Settings sheet never races its dismissal.
    @State private var pendingSearchTarget: RootSearchTarget?
    @State private var sidebarNavigationPath: [SettingsRoute] = []
    private struct SubagentChatRoute: Hashable {
        let parent: String
        let key: String
        let name: String
    }

    @State private var subagentChat: SubagentChatRoute?
    @State private var isSidebarDetailRootVisible: Bool = true
    @State private var isChatDesktopVisible = false
    @State private var sidebarPresentation: RootSidebarPresentation
    @State private var initialSidebarVisibilityOverride: Bool?
    @State private var splitSidebarVisibility: Bool?
    @State private var artifactStage = OpenClawChatArtifactStage()
    @State private var panelStage = OpenClawChatPanelStage()
    @State private var fitsSidebarAndArtifact = false
    @State private var isSidebarDrawerLayout = UIDevice.current.userInterfaceIdiom == .phone
    @State private var didResolveSidebarLayout: Bool = false
    @State private var presentedSheet: PresentedSheet?
    @State private var settingsSheetPath: [SettingsRoute] = []
    @State private var settingsToolQuery = ""
    @State private var showGatewayProblemDetails: Bool = false
    @State private var gatewayToastDragOffset: CGFloat = 0
    @State private var gatewayRetryFailure: String?
    // Swipe-up hides the current problem until it changes or resolves.
    @State private var isGatewayToastSwipeDismissed: Bool = false
    @State private var showOnboarding: Bool = false
    @State private var hasSavedGateway: Bool?
    @State private var gatewayRegistryRefreshID = UUID()
    @State private var didEvaluateOnboarding: Bool = false
    @State private var didAutoOpenSettings: Bool = false
    @State private var didApplyInitialChatSession: Bool = false
    @State private var gatewaySetupRequest: GatewaySetupRequest?

    init(initialSidebarVisibility: Bool? = nil) {
        let resolvedVisibility = initialSidebarVisibility ?? Self.initialSidebarVisibility
        _sidebarPresentation = State(initialValue: RootSidebarPresentation(isPresented: resolvedVisibility ?? false))
        _initialSidebarVisibilityOverride = State(initialValue: resolvedVisibility)
        _splitSidebarVisibility = State(initialValue: resolvedVisibility)
        if let path = Self.initialSidebarDestination.settingsSheetPath {
            _selectedSidebarDestination = State(initialValue: .chat)
            _settingsSheetPath = State(initialValue: path)
            _presentedSheet = State(initialValue: .settings)
        }
    }

    private static var initialSidebarDestination: SidebarDestination {
        initialDestination(arguments: ProcessInfo.processInfo.arguments)
    }

    static func initialDestination(arguments: [String]) -> SidebarDestination {
        if let requested = self.requestedInitialSidebarDestination(arguments: arguments) {
            return requested
        }
        guard let value = arguments.drop(while: { $0 != "--openclaw-initial-tab" }).dropFirst().first
        else { return .chat }
        return switch value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "control", "overview": .chat
        case "chat", "talk", "voice": .chat
        case "settings": .settings
        default: .chat
        }
    }

    static func requestedInitialSidebarDestination(arguments: [String]) -> SidebarDestination? {
        guard let value = arguments.drop(while: { $0 != "--openclaw-initial-destination" }).dropFirst().first
        else { return nil }
        let requested = value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return SidebarDestination.allCases.first { $0.rawValue.lowercased() == requested }
    }

    private static var initialSidebarVisibility: Bool? {
        requestedInitialSidebarVisibility(arguments: ProcessInfo.processInfo.arguments)
    }

    private static var initialChatSessionKey: String? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let value = arguments.drop(while: { $0 != "--openclaw-chat-session" }).dropFirst().first
        else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private enum PresentedSheet: Identifiable {
        case quickSetup
        case settings
        case sidebarPages
        case sessionDashboard(sessionKey: String, agentId: String?)

        var id: String {
            switch self {
            case .quickSetup: "quick-setup"
            case .settings: "settings"
            case .sidebarPages: "sidebar-pages"
            case let .sessionDashboard(sessionKey, agentId):
                "session-dashboard:\(agentId ?? ""):\(sessionKey)"
            }
        }
    }

    var body: some View {
        self.rootPresentation(
            self.rootLifecycle(
                self.rootOverlays(self.sidebarSplitContent)))
            .onChange(of: self.completionLaunchResult, initial: true) { _, result in
                guard let result else { return }
                if result != .ready { self.showSidebarDestination(.sessions) }
                self.appModel.finishCompletionLaunch(result)
            }
            .overlay(alignment: .topLeading) {
                self.uiTestReadinessMarker
            }
            #if DEBUG
            .task { self.presentRootSheetFixtureIfRequested() }
            #endif
            .task(id: self.appModel.agentAvatarRequest) {
                await self.appModel.refreshAgentAvatars(self.appModel.agentAvatarRequest)
            }
            .task(id: self.appModel.chatViewModelIdentityID) {
                await self.appModel.sessionGroups.refresh(appModel: self.appModel)
            }
            .task(id: self.chatOwnerTaskIdentity) {
                await self.appModel.restoreChatSessionRoutingIdentityIfNeeded()
                guard !Task.isCancelled else { return }
                self.appModel.chatPresentation.sync(appModel: self.appModel)
                if let viewModel = self.appModel.chatPresentation.viewModel,
                   self.appModel.consumeNewChatRequest(self.appModel.newChatRequestID)
                {
                    viewModel.startNewChatDraft(focusComposer: UIDevice.current.userInterfaceIdiom == .phone)
                }
            }
            // Pages that can't reach the Gateway, sheets included, offer the same recovery as the chat.
            .environment(\.gatewayPageRecovery, self.gatewayPageRecovery)
    }

    private var completionLaunchResult: NodeAppModel.CompletionLaunchResult? {
        self.appModel.completionLaunch.flatMap { self.appModel.completionLaunchResult(for: $0) }
    }

    private var chatOwnerTaskIdentity: ChatOwnerTaskIdentity {
        ChatOwnerTaskIdentity(
            route: self.appModel.chatViewModelIdentityID,
            sessionKey: self.appModel.chatSessionKey,
            routingContract: self.appModel.chatSessionRoutingContract,
            isConnected: self.appModel.isOperatorGatewayConnected,
            isSceneActive: self.appModel.isSceneActive,
            isRecording: self.appModel.voiceNoteRecorder.ownsPendingChatAttachment,
            isAttachmentOwnerPinned: self.appModel.chatPresentation.viewModel?.isAttachmentOwnerPinned == true,
            newChatRequestID: self.appModel.newChatRequestID,
            authority: self.appModel.activeGatewayConnectConfig?.controlUIInputs)
    }

    @ViewBuilder
    private var uiTestReadinessMarker: some View {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--openclaw-ui-test-readiness") {
            let destination: SidebarDestination = if self.showsSettingsSheet {
                self.settingsSheetPath.last == .gateway ? .gateway : .settings
            } else {
                self.selectedSidebarDestination
            }
            Color.clear
                .frame(width: 1, height: 1)
                .allowsHitTesting(false)
                .accessibilityElement(children: .ignore)
                .accessibilityIdentifier("RootTabs.Ready")
                .accessibilityLabel(Text(verbatim: "OpenClaw test readiness"))
                .accessibilityValue(
                    "\(self.scenePhase == .active ? "ready" : "inactive"):\(destination.rawValue)")
        }
        #endif
    }

    private var sidebarOpeningRegion: SidebarDrawerGesturePolicy.OpeningRegion {
        guard self.isPageRootUncovered else { return .disabled }
        return switch self.selectedSidebarDestination {
        // Beside a leading bar the drawer opens toward the leading edge, the swipe that shows message times in Chat.
        case .chat: self.verticalToolbarEdge == .leading ? .edge : .content
        case .usage: .content
        default: .edge
        }
    }

    private var sidebarSplitContent: some View {
        GeometryReader { proxy in
            let layoutMode = self.sidebarLayoutMode(containerSize: proxy.size)
            let isDrawerLayout = layoutMode == .drawer
            let leadingStrip = isDrawerLayout ? RootSideRail.leadingStripInset(
                edge: self.verticalToolbarEdge,
                safeAreaLeading: proxy.safeAreaInsets.leading) : 0
            let chatTrailingInset = isDrawerLayout && self.selectedSidebarDestination == .chat
                ? proxy.safeAreaInsets.trailing : 0
            let sidebarWidth = Self.sidebarWidth(
                containerWidth: proxy.size.width - leadingStrip,
                isDrawerLayout: isDrawerLayout,
                fillsWindow: self.hasVerticalToolbar)
            let artifactLayout = RootArtifactLayout(
                containerWidth: proxy.size.width,
                sidebarWidth: sidebarWidth,
                layoutMode: layoutMode)
            RootSidebarShell(
                sidebarWidth: sidebarWidth,
                isDrawerLayout: isDrawerLayout,
                presentation: self.sidebarPresentation,
                openingRegion: self.sidebarOpeningRegion,
                reduceMotion: self.reduceMotion,
                animation: self.sidebarAnimation,
                slidesPage: !isDrawerLayout && self.selectedSidebarDestination == .chat &&
                    self.isPageRootUncovered && !self.artifactStage.isPresented && !self.reduceMotion,
                onShow: self.showSidebar,
                onHide: self.hideSidebar,
                sidebar: RootSidebarDeferredLayer(
                    presentation: self.sidebarPresentation,
                    isDrawerLayout: isDrawerLayout)
                {
                    AnyView(self.sidebarColumn(drawerSafeAreaInsets: isDrawerLayout ? proxy.safeAreaInsets : nil))
                },
                detail: self.sidebarDetailNavigationShell
                    .environment(\.openClawChatArtifactStage, self.artifactStage)
                    .environment(\.openClawChatPanelStage, self.panelStage)
                    .modifier(RootArtifactPane(
                        stage: self.artifactStage,
                        presentation: self.sidebarPresentation,
                        layout: artifactLayout,
                        animation: self.sidebarAnimation,
                        reduceMotion: self.reduceMotion,
                        onOpen: { self.yieldSidebar(to: artifactLayout) },
                        onClose: self.restoreSidebar))
                    .environment(\.openClawChatPane, isDrawerLayout ? nil : self.sidebarPresentation.chatPane)
                    .padding(.trailing, -chatTrailingInset)
                    .environment(\.openClawChatStatusBarInset, isDrawerLayout ? proxy.safeAreaInsets.top : 0)
                    .environment(\.openClawChatDrawerTrailingInset, isDrawerLayout ? chatTrailingInset : nil)
                    .modifier(RootSidebarObscuredEnvironment(
                        presentation: self.sidebarPresentation,
                        isDrawerLayout: isDrawerLayout,
                        isRootCovered: self.presentedSheet != nil || self.showGatewayProblemDetails ||
                            self.showOnboarding || self.isSearchPresented)),
                contentSafeAreaInsets: proxy.safeAreaInsets)
                .openClawChatPanelStage(self.panelStage)
                .onGeometryChange(for: CGFloat.self) { geometry in
                    geometry.frame(in: .global).maxY
                } action: { self.sidebarPresentation.contentBottom = $0 }
                .overlay(alignment: .bottomTrailing) {
                    if let edge = self.verticalToolbarEdge {
                        RootSideRail(
                            presentation: self.sidebarPresentation,
                            selectedDestination: self.selectedSidebarDestination,
                            isDrawerLayout: isDrawerLayout,
                            showsPages: self.isPageRootUncovered,
                            animation: self.sidebarAnimation,
                            selectDestination: self.selectSidebarDestination,
                            openSearch: { self.setSearchPresented(true) })
                            .frame(maxWidth: .infinity, alignment: edge == .leading ? .leading : .trailing)
                            .padding(
                                edge == .leading ? .leading : .trailing,
                                RootSideRail.edgeInset -
                                    (edge == .leading ? proxy.safeAreaInsets.leading : proxy.safeAreaInsets.trailing))
                    }
                }
                .onChange(of: layoutMode, initial: true) { _, mode in
                    self.updateSidebarLayout(mode)
                    self.yieldSidebar(to: artifactLayout)
                }
                .onChange(of: self.fitsSidebar(beside: artifactLayout), initial: true) { _, fits in
                    self.fitsSidebarAndArtifact = fits
                    self.yieldSidebar(to: artifactLayout)
                    if fits, self.artifactStage.isPresented { self.restoreSidebar() }
                }
                // Single refresh owner: Gateway or agent changes, return from the background,
                // and the periodic attention refresh all land here.
                .task(id: self.sidebarRefreshID) {
                    guard !self.appModel.isBackgrounded else { return }
                    repeat {
                        await self.sidebarModel.refresh(appModel: self.appModel)
                        await self.appModel.refreshPendingApprovalInbox()
                        guard !Task.isCancelled else { return }
                        try? await Task.sleep(for: .seconds(600))
                    } while !Task.isCancelled
                }
                .task(id: "\(self.sidebarRefreshID):events") {
                    guard !self.appModel.isBackgrounded else { return }
                    await self.sidebarModel.observeSessionEvents(appModel: self.appModel)
                }
                .task(id: self.appModel.chatViewModelIdentityID) {
                    await self.sidebarModel.observePendingChats(appModel: self.appModel)
                }
                .background {
                    IOSRecentChats(app: self.appModel, drawer: self.sidebarModel)
                        .frame(width: 0, height: 0)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                    self.sessionObserverVisibilityTask
                        // Observation-only content must not cover native accessibility hit targets.
                            .frame(width: 0, height: 0)
                }
                .fullScreenCover(isPresented: self.$isSearchPresented, onDismiss: self.openPendingSearchTarget) {
                    // Search replaces the sidebar while it is open, bottom bar included. A cover owns its
                    // keyboard inset, which the drawer layers do not pass down.
                    AnyView(RootSearchScreen(
                        sidebarModel: self.sidebarModel,
                        open: self.openSearchResult,
                        close: { self.setSearchPresented(false) }))
                }
        }
    }

    private var sessionObserverVisibilityTask: some View {
        let sidebarRefreshID = self.sidebarRefreshID
        let isSceneActive = self.scenePhase == .active
        return RootSidebarSettledReader(presentation: self.sidebarPresentation) { isSidebarVisible in
            let identity = SessionObserverTaskIdentity(
                sidebarRefreshID: sidebarRefreshID,
                isSceneActive: isSceneActive,
                isSidebarVisible: isSidebarVisible)
            Color.clear
                .allowsHitTesting(false)
                .accessibilityHidden(true)
                .task(id: identity) {
                    await self.sidebarModel.setSessionObserverVisibility(
                        appModel: self.appModel,
                        visible: identity.isObserverVisible)
                }
        }
    }

    private var sidebarRefreshID: String {
        [
            self.appModel.chatViewModelIdentityID,
            String(self.appModel.operatorAuthorityGeneration),
            self.appModel.isBackgrounded ? "background" : "foreground",
        ].joined(separator: ":")
    }

    private var isPageRootUncovered: Bool {
        self.isSidebarDetailRootVisible && self.sidebarNavigationPath.isEmpty &&
            !(self.selectedSidebarDestination == .chat && self.isChatDesktopVisible)
    }

    private var sidebarDetailShell: some View {
        let shellID = self.selectedSidebarDestination.id
        return self.sidebarDetail
            .id(shellID)
            .chatEndPullHandoffLift()
            // Destination-style links replace this root inside the shared stack.
            .onAppear {
                guard self.selectedSidebarDestination.id == shellID else { return }
                self.isSidebarDetailRootVisible = true
            }
            .onDisappear {
                guard self.selectedSidebarDestination.id == shellID else { return }
                self.isSidebarDetailRootVisible = false
            }
    }

    /// Restore the drawer's top inset here. The footer owns the bottom inset so
    /// the native scroll edge effect reaches the screen edge with the bar.
    private func sidebarColumn(drawerSafeAreaInsets: EdgeInsets? = nil) -> some View {
        RootSidebarSettledReader(presentation: self.sidebarPresentation) { isSidebarVisible in
            RootSidebar(
                model: self.sidebarModel,
                selectedDestination: self.selectedSidebarDestination,
                isSidebarVisible: isSidebarVisible,
                selectDestination: self.selectSidebarDestination,
                selectSession: self.selectSidebarSession,
                openPagesEditor: self.openSidebarPagesEditor,
                openSearch: { self.setSearchPresented(true) },
                showsFooter: !self.hasVerticalToolbar,
                drawerFooterBottomInset: drawerSafeAreaInsets.map { $0.bottom + 8 } ?? 0)
        }
        .padding(.top, drawerSafeAreaInsets.map {
            $0.top + (self.hasVerticalToolbar ? RootSideRail.sidebarHeaderInset : 0)
        } ?? 0)
        .safeAreaPadding(.top, drawerSafeAreaInsets == nil ? 8 : 0)
        .safeAreaPadding(.bottom, drawerSafeAreaInsets == nil ? 8 : 0)
        // Paints the wrapper's inset strips; RootSidebar's own background
        // stops at its bounds.
        .background(OpenClawSidebarPalette.background)
    }

    @ViewBuilder
    private var sidebarDetail: some View {
        switch self.selectedSidebarDestination.rootScreen {
        case .chat:
            // Agent identity pill owns the chat header (prototype parity).
            ChatProTab(
                selectLinkedSession: self.selectSidebarSession,
                openSessionDashboard: self.openSessionDashboard,
                onDesktopVisibilityChange: { self.isChatDesktopVisible = $0 },
                isCurrentRoute: self.subagentChat == nil,
                hasVerticalToolbar: self.hasVerticalToolbar,
                headerSidebarAction: self.sidebarHeaderAction,
                startFirstGatewaySetup: self.hasNeverHadGateway
                    ? { self.evaluateOnboardingPresentation(force: true) }
                    : nil)
                // Sidebar open/close rebuilds this branch with fresh closures; the gate keeps
                // that from re-running the chat tab and its transcript (see `ChatProTab ==`).
                    .equatable()
                    // Once turned on in Settings > Chat, pulling past the end opens Sessions or the chosen page.
                    .environment(
                        \.openClawChatEndPull,
                        OpenClawChatEndPull(title: SidebarDestination.sessions.title) {
                            self.endPullHandoff.open(reduceMotion: self.reduceMotion) {
                                self.selectSidebarDestination(.sessions)
                            }
                        })
                    .environment(\.openClawOpenChildChat) { key, name in
                        guard let chat = self.appModel.chatPresentation.viewModel else { return }
                        let parent = chat.sessionKey
                        chat.switchSession(to: key)
                        guard chat.sessionKey == key else { return }
                        self.subagentChat = SubagentChatRoute(parent: parent, key: key, name: name)
                    }
                    .navigationDestination(item: self.$subagentChat) { child in
                        AnyView(ChatProTab(
                            selectLinkedSession: self.selectSidebarSession,
                            openSessionDashboard: self.openSessionDashboard,
                            childKey: child.key,
                            childName: child.name,
                            headerSidebarAction: nil,
                            startFirstGatewaySetup: nil)
                            .tint(.primary)
                            // A subagent's chat goes back to its parent, not to the session list.
                            .environment(\.openClawChatEndPull, nil))
                    }
                    .onChange(of: self.appModel.chatPresentation.viewModel?.sessionKey) { _, key in
                        if let child = self.subagentChat, key != child.key { self.subagentChat = nil }
                    }
                    .onChange(of: self.subagentChat) { previous, current in
                        guard current == nil, let previous, let chat = self.appModel.chatPresentation.viewModel,
                              chat.sessionKey == previous.key else { return }
                        chat.switchSession(to: previous.parent)
                    }
                    // The strip above the composer offers the same recovery as the top banner.
                    .environment(\.gatewayProblemRecovery, GatewayProblemRecovery(
                        perform: { self.handleGatewayProblemPrimaryAction($0, reportsRetryFailure: false) },
                        showDetails: { self.showGatewayProblemDetails = true }))
        default:
            AnyView(self.secondarySidebarDetail)
        }
    }

    @ViewBuilder
    private var secondarySidebarDetail: some View {
        switch self.selectedSidebarDestination.rootScreen {
        case .chat:
            EmptyView()
        case .automations:
            AutomationsScreen(header: self.sidebarHeaderAction, gatewayID: self.appModel.chatTranscriptCacheGatewayID)
                .id("automations:\(self.appModel.operatorAuthorityGeneration):\(self.appModel.chatViewModelIdentityID)")
        case let .dashboard(path):
            let destination = self.selectedSidebarDestination
            DashboardPageScreen(
                path: path,
                title: self.selectedSidebarDestination.title,
                headerSidebarAction: self.sidebarHeaderAction,
                // Dashboard pages push onto their own stack, not `sidebarNavigationPath`.
                onRootVisibilityChange: { isVisible in
                    guard self.selectedSidebarDestination == destination else { return }
                    self.isSidebarDetailRootVisible = isVisible
                },
                onApprovalNotificationsRoute: self.openNotificationSettings)
                .id(path)
        case .usage:
            NativeUsageScreen(headerSidebarAction: self.sidebarHeaderAction)
                .id(self.appModel.operatorAuthorityGeneration)
        case .sessions:
            CommandSessionsScreen(
                sidebarModel: self.sidebarModel,
                headerSidebarAction: self.sidebarHeaderAction,
                usesSideRail: self.hasVerticalToolbar,
                openChat: { self.selectSidebarDestination(.chat) },
                openSearch: { self.setSearchPresented(true) })
        case .files:
            AgentWorkspaceFilesTab(
                headerSidebarAction: self.sidebarHeaderAction,
                usesSideRail: self.hasVerticalToolbar)
                .id(self.selectedSidebarDestination.id)
        case .desktop:
            ControlUIHubScreen(
                page: .desktop(source: nil, session: nil),
                headerSidebarAction: self.sidebarHeaderAction)
        case .terminal:
            ControlUIHubScreen(
                page: .terminal,
                headerSidebarAction: self.sidebarHeaderAction)
        }
    }

    private var sidebarDetailNavigationShell: some View {
        Group {
            if case .dashboard = self.selectedSidebarDestination.rootScreen {
                self.sidebarDetailShell
            } else {
                NavigationStack(path: self.$sidebarNavigationPath) {
                    self.sidebarDetailShell
                        .modifier(RootSidebarBarStrip(
                            presentation: self.sidebarPresentation,
                            isEnabled: self.isSidebarDrawerLayout && self.hasVerticalToolbar,
                            animation: self.sidebarAnimation))
                        .background(SidebarNavigationMarginAnchor())
                        // Every page starts on the chat's background, not the system's black or white.
                        // Lists draw their own; they use `OpenClawPageList` to show this one.
                        .containerBackground(OpenClawBrand.canvas, for: .navigation)
                }
            }
        }
        // Every destination's content fades under its bar instead of meeting an opaque band and a hard line.
        // Screens that choose their own edge style (Chat, Sessions) keep it; the nearer modifier wins.
        .scrollEdgeEffectStyle(.soft, for: .top)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .environment(self.endPullHandoff)
    }

    private var hasApprovalInAnotherSession: Bool {
        let chat = self.appModel.chatPresentation.viewModel
        return self.appModel.pendingApprovalAttentionRequests.contains { request in
            guard request.sessionKey != nil else { return false }
            guard self.selectedSidebarDestination == .chat, let chat, !chat.isNewChatDraft else { return true }
            return !self.appModel.approvalTargetsSession(
                sourceSessionKey: request.sessionKey,
                sourceAgentID: request.agentID,
                sessionKey: chat.sessionKey,
                agentID: self.appModel.chatAgentId)
        }
    }

    /// Every destination header keeps this item; only split mode turns it into Hide.
    /// In drawer mode it stays a constant Show item while the drawer covers the card.
    /// The button observes presentation itself so opening never restructures the toolbar.
    private var sidebarHeaderAction: OpenClawSidebarHeaderAction {
        let hidesSidebar = Self.sidebarHeaderControlHidesSidebar(
            isSidebarVisible: !self.isSidebarDrawerLayout && self.sidebarPresentation.isSettledPresented,
            layoutMode: self.isSidebarDrawerLayout ? .drawer : .split)
        return OpenClawSidebarHeaderAction(
            systemName: "line.3.horizontal",
            accessibilityLabel: hidesSidebar ? Self.sidebarHideLabel : .localized("Show Sidebar"),
            accessibilityIdentifier: hidesSidebar
                ? Self.sidebarHideButtonAccessibilityIdentifier
                : Self.sidebarShowButtonAccessibilityIdentifier,
            drawerPresentation: self.isSidebarDrawerLayout ? self.sidebarPresentation : nil,
            sideRail: self.hasVerticalToolbar ? self.sidebarPresentation : nil,
            newChat: {
                self.appModel.requestNewChat()
                self.selectSidebarDestination(.chat)
            },
            hasApprovalAttention: self.hasApprovalInAnotherSession,
            action: { self.sidebarPresentation.isPresented ? self.hideSidebar() : self.showSidebar() })
    }

    static var sidebarHideLabel: OpenClawTextValue {
        .localized("Hide Sidebar")
    }

    private var sidebarAnimation: Animation? {
        self.reduceMotion ? .easeOut(duration: 0.16) : .spring(response: 0.35, dampingFraction: 0.86)
    }

    private func sidebarLayoutMode(containerSize: CGSize) -> SidebarLayoutMode {
        // RootTabs owns navigation; descendant chat views may override size classes.
        Self.sidebarLayoutMode(
            containerSize: containerSize,
            horizontalSizeClass: self.horizontalSizeClass,
            verticalSizeClass: self.verticalSizeClass,
            usesAccessibilityText: self.dynamicTypeSize.isAccessibilitySize)
    }

    private func rootOverlays(_ content: some View) -> some View {
        content
            .overlay(alignment: .top) {
                // Stable container so the toast's move/opacity transition animates
                // when the gateway problem appears or clears outside withAnimation.
                ZStack(alignment: .top) {
                    if let gatewayRetryFailure {
                        OpenClawNoticeBanner(
                            icon: "wifi.exclamationmark",
                            title: "Gateway reconnect failed",
                            message: .verbatim(gatewayRetryFailure),
                            ownerLabel: "Needs attention",
                            tint: OpenClawBrand.warn,
                            secondaryActionTitle: "Dismiss",
                            onSecondaryAction: { self.gatewayRetryFailure = nil })
                            .padding(.horizontal, 12)
                            .safeAreaPadding(.top, 10)
                            .transition(.move(edge: .top).combined(with: .opacity))
                    } else if let gatewayProblem = self.activeGatewayProblemToast {
                        self.gatewayProblemToast(gatewayProblem)
                    }
                }
                .animation(self.gatewayToastAnimation, value: self.gatewayRetryFailure)
                .animation(self.gatewayToastAnimation, value: self.activeGatewayProblemToast)
            }
            .overlay {
                // Keep the observer mounted so the first 0 -> 1 capture transition
                // flashes without treating a later remount as a new capture.
                RootCameraFlashOverlay(nonce: self.appModel.cameraFlashNonce)
            }
    }

    private var activeGatewayProblemToast: GatewayConnectionProblem? {
        // Auth and pairing failures remain actionable even if another route is connected.
        guard let problem = appModel.gatewayProblemForToast,
              !self.isGatewayToastSwipeDismissed
        else { return nil }
        // In a chat, the strip above the composer carries the problem and its action; one place, not two.
        if self.selectedSidebarDestination == .chat, !self.hasNeverHadGateway,
           ChatConnectionStatus.carries(problem, chatState: GatewayStatusBuilder.buildChat(appModel: self.appModel))
        {
            return nil
        }
        return problem
    }

    private var gatewayToastAnimation: Animation? {
        self.reduceMotion ? nil : .spring(response: 0.35, dampingFraction: 0.85)
    }

    private func gatewayProblemToast(_ problem: GatewayConnectionProblem) -> some View {
        GatewayProblemBanner(
            problem: problem,
            primaryActionTitle: gatewayProblemPrimaryActionTitle(problem),
            onPrimaryAction: {
                self.handleGatewayProblemPrimaryAction(problem)
            },
            onShowDetails: {
                self.showGatewayProblemDetails = true
            })
            .padding(.horizontal, 12)
            .safeAreaPadding(.top, 10)
            .offset(y: min(self.gatewayToastDragOffset, 0))
            .gesture(self.gatewayToastSwipeGesture)
            // A drag cancelled by toast removal never fires onEnded; clear the
            // offset so the next toast doesn't render shifted up.
            .onDisappear { self.gatewayToastDragOffset = 0 }
            .transition(.move(edge: .top).combined(with: .opacity))
    }

    private var gatewayToastSwipeGesture: some Gesture {
        DragGesture(minimumDistance: 12)
            .onChanged { value in
                self.gatewayToastDragOffset = value.translation.height
            }
            .onEnded { value in
                let swipedUp = value.translation.height < -32 || value.predictedEndTranslation.height < -80
                withAnimation(self.gatewayToastAnimation) {
                    if swipedUp {
                        self.isGatewayToastSwipeDismissed = true
                    }
                    self.gatewayToastDragOffset = 0
                }
            }
    }

    private func rootLifecycle(_ content: some View) -> some View {
        self.rootRequestLifecycle(
            self.rootGatewayLifecycle(
                self.rootAppearLifecycle(
                    self.rootVoiceWakeLifecycle(content))))
    }

    private func rootVoiceWakeLifecycle(_ content: some View) -> some View {
        content
            .onChange(of: self.voiceWake.lastTriggeredCommand) { _, newValue in
                guard let newValue else { return }
                let trimmed = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty else { return }
                // Shows over any sheet, since the command was heard wherever the person is.
                self.appModel.toasts.post(OpenClawToast(
                    String(format: String(localized: "“%@”"), trimmed),
                    systemImage: "mic.fill",
                    announcement: String(format: String(localized: "Voice Wake heard “%@”."), trimmed)))
            }
    }

    private func rootAppearLifecycle(_ content: some View) -> some View {
        content
            .onAppear {
                self.sidebarModel.setSnoozeWakeUpdatesActive(self.scenePhase == .active)
                self.updateIdleTimer()
                self.evaluateOnboardingPresentation(force: false)
                self.maybeAutoOpenSettings()
                self.maybeOpenSettingsForGatewaySetup()
                self.maybeShowQuickSetup()
                self.applyInitialChatSessionIfNeeded()
                self.handleLiveVoiceStartRequest()
                self.handleOpenChatRequest(self.appModel.openChatRequestID)
            }
            .onChange(of: self.preventSleep) { _, _ in self.updateIdleTimer() }
            .onChange(of: self.appModel.talkMode.isEnabled) { _, _ in self.updateIdleTimer() }
            .onChange(of: self.scenePhase) { _, newValue in
                self.sidebarModel.setSnoozeWakeUpdatesActive(newValue == .active)
                self.updateIdleTimer()
                guard newValue == .active else { return }
                self.handleLiveVoiceStartRequest()
                self.maybeRequestLocalNetworkAccess(reason: "scene_active")
                guard self.appModel.isGatewayOverviewStale else { return }
                Task { await self.appModel.refreshGatewayOverviewIfConnected() }
            }
            .onDisappear {
                self.sidebarModel.setSnoozeWakeUpdatesActive(false)
                UIApplication.shared.isIdleTimerDisabled = false
            }
    }

    private func rootGatewayProblemLifecycle(_ content: some View) -> some View {
        content
            .onChange(of: self.appModel.gatewayProblemForToast) { _, _ in
                self.isGatewayToastSwipeDismissed = false
            }
    }

    private func rootGatewayLifecycle(_ content: some View) -> some View {
        let refreshID: UUID? = self.hasConnectedOnce || self.appModel.isLocalGatewayFixtureEnabled
            ? nil : self.gatewayRegistryRefreshID
        let registryChanges = NotificationCenter.default.publisher(for: GatewaySettingsStore.gatewayRegistryDidChange)
            .receive(on: DispatchQueue.main)
        return self.rootGatewayProblemLifecycle(content)
            .task(id: refreshID) {
                guard let refreshID else { return }
                // Keychain lookup and registry decoding must not run during view evaluation.
                let hasSavedGateway = await Task.detached(priority: .userInitiated) {
                    !GatewaySettingsStore.loadGatewayRegistry().entries.isEmpty
                }.value
                guard !Task.isCancelled, refreshID == self.gatewayRegistryRefreshID else { return }
                self.hasSavedGateway = hasSavedGateway
            }
            .onReceive(registryChanges) { _ in
                self.hasSavedGateway = nil
                self.gatewayRegistryRefreshID = UUID()
            }
            .onChange(of: self.gatewayController.gateways.count) { _, _ in self.maybeShowQuickSetup() }
            .onChange(of: self.appModel.gatewayServerName) { _, newValue in
                if newValue != nil {
                    self.onboardingComplete = true
                    self.hasConnectedOnce = true
                    OnboardingStateStore.markCompleted(mode: nil)
                }
                self.maybeAutoOpenSettings()
                self.maybeShowQuickSetup()
            }
    }

    private func rootRequestLifecycle(_ content: some View) -> some View {
        content
            .onAppear {
                self.handleDashboardNavigationRequest(self.appModel.dashboardNavigationRequestID)
            }
            .onChange(of: self.onboardingRequestID) { _, _ in
                self.evaluateOnboardingPresentation(force: true)
            }
            .onChange(of: self.showOnboarding) { _, newValue in
                guard !newValue else { return }
                self.maybeRequestLocalNetworkAccess(reason: "onboarding_dismissed")
            }
            .onChange(of: self.appModel.pendingLiveVoiceStart) { _, _ in
                self.handleLiveVoiceStartRequest()
            }
            .onChange(of: self.appModel.openChatRequestID) { _, newValue in
                self.handleOpenChatRequest(newValue)
            }
            .onChange(of: self.appModel.archivedOpenChatCount) { _, _ in
                guard self.selectedSidebarDestination == .chat else { return }
                self.showSidebarDestination(.sessions, hidesSidebar: false)
            }
            .onChange(of: self.appModel.approvalInboxNavigationRequestID, initial: true) { _, newValue in
                guard newValue != 0 else { return }
                self.selectSettingsRoute(.approvals)
            }
            .onChange(of: self.appModel.dashboardNavigationRequestID) { _, requestID in
                self.handleDashboardNavigationRequest(requestID)
            }
            .onChange(of: self.appModel.gatewaySetupRequestID) { _, _ in
                self.maybeOpenSettingsForGatewaySetup()
            }
    }

    private func handleDashboardNavigationRequest(_ requestID: Int) {
        guard self.appModel.consumeDashboardNavigationRequest(requestID) else { return }
        self.selectSidebarDestination(.chat)
    }

    private var showsSettingsSheet: Bool {
        if case .settings = self.presentedSheet { return true }
        return false
    }

    private func rootPresentation(_ content: some View) -> some View {
        let offersNewUserGuide = self.hasNeverHadGateway
        return content
            .sheet(isPresented: self.$showGatewayProblemDetails) {
                AnyView(self.gatewayProblemDetailsSheetContent)
            }
            .sheet(item: self.$presentedSheet) { sheet in
                AnyView(self.presentedSheetContent(sheet))
            }
            .fullScreenCover(isPresented: self.$showOnboarding) {
                AnyView(OnboardingWizardView(
                    allowSkip: true,
                    offersNewUserGuide: offersNewUserGuide,
                    onRequestLocalNetworkAccess: { reason in
                        self.requestLocalNetworkAccess(reason: reason)
                    },
                    onClose: {
                        self.showOnboarding = false
                    },
                    onComplete: {
                        self.showOnboarding = false
                        self.selectSidebarDestination(.chat)
                    })
                    .environment(self.appModel)
                    .environment(self.voiceWake)
                    .environment(self.gatewayController))
            }
            .gatewayTrustPromptAlert(isEnabled: !self.showOnboarding && !self.showsSettingsSheet)
            .deepLinkAgentPromptAlert()
            .notificationPermissionGuidanceDialog(openNotifications: self.openNotificationSettings)
    }

    @ViewBuilder
    private var gatewayProblemDetailsSheetContent: some View {
        if let gatewayProblem = self.appModel.lastGatewayProblem {
            GatewayProblemDetailsSheet(
                problem: gatewayProblem,
                primaryActionTitle: self.gatewayProblemPrimaryActionTitle(gatewayProblem),
                onPrimaryAction: {
                    self.handleGatewayProblemPrimaryAction(gatewayProblem)
                })
        }
    }

    @ViewBuilder
    private func presentedSheetContent(_ sheet: PresentedSheet) -> some View {
        switch sheet {
        case .quickSetup:
            GatewayQuickSetupSheet(onUseManualSetup: {
                self.presentedSheet = nil
                self.selectSettingsRoute(.gateway)
            })
            .environment(self.appModel)
            .environment(self.gatewayController)
            .openClawSheetChrome()
        case .settings:
            // Keep an open sheet in the root's resolved mode when returning to System.
            SettingsHubScreen(
                navigationPath: self.$settingsSheetPath,
                onClose: { self.presentedSheet = nil },
                onSelectPage: { destination in
                    self.presentedSheet = nil
                    self.selectSidebarDestination(destination)
                },
                onTrySkill: self.trySkillAction,
                toolQuery: self.settingsToolQuery,
                gatewaySetupRequest: self.gatewaySetupRequest,
                onGatewaySetupRequestHandled: self.handleGatewaySetupRequest)
                .preferredColorScheme(self.colorScheme)
                .presentationDragIndicator(.visible)
                .gatewayTrustPromptAlert()
                .openClawSheetChrome()
        case .sidebarPages:
            RootSidebarPagesEditor(onSelect: { destination in
                self.presentedSheet = nil
                self.selectSidebarDestination(destination)
            })
        case let .sessionDashboard(sessionKey, agentId):
            NavigationStack {
                SessionDashboardScreen(sessionKey: sessionKey, agentId: agentId)
            }
            .openClawSheetHeaderEdge()
        }
    }

    private func updateIdleTimer() {
        UIApplication.shared.isIdleTimerDisabled =
            self.scenePhase == .active && (self.preventSleep || self.appModel.talkMode.isEnabled)
    }
}

extension RootTabs {
    #if DEBUG
    /// Screenshot mode only: `--openclaw-root-sheet-fixture connection-problem|session-dashboard` opens that sheet;
    /// `connection-problem-banner` shows the same problem in its banner.
    private func presentRootSheetFixtureIfRequested() {
        let arguments = ProcessInfo.processInfo.arguments
        guard arguments.contains("--openclaw-screenshot-mode"),
              let index = arguments.firstIndex(of: "--openclaw-root-sheet-fixture"),
              arguments.indices.contains(index + 1)
        else { return }
        switch arguments[index + 1] {
        case "connection-problem":
            self.appModel._debug_presentGatewayProblemForScreenshot()
            self.showGatewayProblemDetails = self.appModel.lastGatewayProblem != nil
        case "connection-problem-banner":
            self.appModel._debug_presentGatewayProblemForScreenshot()
        case "session-dashboard":
            self.presentedSheet = .sessionDashboard(sessionKey: "main", agentId: nil)
        default:
            break
        }
    }
    #endif

    private func openSessionDashboard(_ target: OpenClawChatSessionTarget) {
        self.presentedSheet = .sessionDashboard(sessionKey: target.sessionKey, agentId: target.agentID)
    }

    private func selectSidebarSession(_ session: OpenClawChatSessionEntry) {
        self.appModel.openChat(sessionKey: session.key, preview: session)
        self.selectSidebarDestination(.chat)
    }

    /// The cover appears in place, without the sheet slide: search takes the sidebar's spot, it is not a new layer.
    private func setSearchPresented(_ isPresented: Bool) {
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            self.isSearchPresented = isPresented
        }
    }

    private func openSearchResult(_ target: RootSearchTarget) {
        self.pendingSearchTarget = target
        self.setSearchPresented(false)
    }

    private func openPendingSearchTarget() {
        guard let target = self.pendingSearchTarget else { return }
        self.pendingSearchTarget = nil
        switch target {
        case let .destination(destination):
            self.selectSidebarDestination(destination)
        case let .settings(route, query):
            self.showSettings(path: [route], toolQuery: query)
        case .newChat:
            self.appModel.requestNewChat()
            self.selectSidebarDestination(.chat)
        case let .session(session, messageID):
            self.appModel.openChat(sessionKey: session.key, preview: session, messageID: messageID)
            self.selectSidebarDestination(.chat)
        }
    }

    private func openSidebarPagesEditor() {
        self.presentedSheet = .sidebarPages
    }

    private func selectSidebarDestination(_ destination: SidebarDestination) {
        if let path = destination.settingsSheetPath {
            self.showSettings(path: path)
            return
        }
        self.appModel.cancelCompletionLaunch()
        self.showSidebarDestination(destination)
    }

    private func showSidebarDestination(_ destination: SidebarDestination, hidesSidebar: Bool = true) {
        self.sidebarNavigationPath.removeAll()
        self.selectedSidebarDestination = destination
        if destination != .chat { self.artifactStage.close() }
        guard hidesSidebar, self.isSidebarDrawerLayout else { return }
        self.hideSidebar()
    }

    private func handleOpenChatRequest(_ requestID: Int) {
        guard self.appModel.consumeOpenChatRequest(requestID) else { return }
        self.showSidebarDestination(.chat)
    }

    private func handleLiveVoiceStartRequest() {
        guard self.didApplyInitialChatSession, self.didEvaluateOnboarding,
              self.scenePhase == .active, self.appModel.pendingLiveVoiceStart
        else { return }
        if !self.showOnboarding {
            self.presentedSheet = nil
            self.showGatewayProblemDetails = false
        }
        self.appModel.consumeLiveVoiceStartRequest(
            isSceneActive: true,
            isOnboardingPresented: self.showOnboarding,
            hasGatewayConfiguration: self.hasExistingGatewayConfig() || self.appModel.gatewayServerName != nil)
    }

    private var trySkillAction: ((String) -> Void)? {
        guard let viewModel = self.appModel.chatPresentation.viewModel else { return nil }
        return { draft in
            guard self.appModel.chatPresentation.viewModel === viewModel else { return }
            viewModel.input = viewModel.input.isEmpty ? draft : viewModel.input + "\n\n" + draft
            self.presentedSheet = nil
            self.selectSidebarDestination(.chat)
        }
    }

    private func showSettings(path: [SettingsRoute] = [], toolQuery: String = "") {
        self.settingsSheetPath = path
        self.settingsToolQuery = toolQuery
        self.presentedSheet = .settings
    }

    private var gatewayPageRecovery: GatewayPageRecovery {
        var recovery = GatewayPageRecovery()
        recovery.openConnectionSettings = { self.selectSettingsRoute(.gateway) }
        if self.hasNeverHadGateway {
            recovery.startFirstGatewaySetup = { self.evaluateOnboardingPresentation(force: true) }
        }
        return recovery
    }

    private func selectSettingsRoute(_ route: SettingsRoute) {
        self.showSettings(path: [route])
    }

    private func openNotificationSettings(_: String?) {
        self.selectSettingsRoute(.notifications)
    }

    private func showSidebar() {
        self.rememberSidebar(isVisible: true)
        self.setSidebarPresented(true)
    }

    private func hideSidebar() {
        self.rememberSidebar(isVisible: false)
        self.setSidebarPresented(false)
    }

    private func rememberSidebar(isVisible: Bool) {
        guard !self.isSidebarDrawerLayout,
              self.fitsSidebarAndArtifact || !self.artifactStage.isPresented else { return }
        self.splitSidebarVisibility = isVisible
    }

    private func fitsSidebar(beside layout: RootArtifactLayout) -> Bool {
        layout.fitsSidebarAndPane && !self.artifactStage.fillsWindow
    }

    private func yieldSidebar(to layout: RootArtifactLayout) {
        guard self.artifactStage.isPresented, layout.opensBeside, !self.fitsSidebar(beside: layout),
              self.sidebarPresentation.isPresented else { return }
        self.setSidebarPresented(false)
    }

    private func restoreSidebar() {
        guard !self.isSidebarDrawerLayout else { return }
        let isVisible = Self.sidebarVisibility(layoutMode: .split, splitPreference: self.splitSidebarVisibility)
        guard isVisible != self.sidebarPresentation.isPresented else { return }
        self.setSidebarPresented(isVisible)
    }

    private func setSidebarPresented(_ isPresented: Bool) {
        // An open drawer covers the composer. Beside a vertical bar the card stays interactive and keeps its focus.
        if isPresented, self.isSidebarDrawerLayout {
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        }
        withAnimation(self.sidebarAnimation) {
            self.sidebarPresentation.isPresented = isPresented
        }
    }

    private func updateSidebarLayout(_ layoutMode: SidebarLayoutMode) {
        let previousLayoutMode: SidebarLayoutMode = self.isSidebarDrawerLayout ? .drawer : .split
        guard !self.didResolveSidebarLayout || layoutMode != previousLayoutMode else { return }
        let initialVisibility = self.didResolveSidebarLayout ? nil : self.initialSidebarVisibilityOverride
        self.didResolveSidebarLayout = true
        self.isSidebarDrawerLayout = layoutMode == .drawer
        self.sidebarPresentation.updateLayout(isDrawerLayout: layoutMode == .drawer)
        // A drawer never opens just because the window narrowed. The user's split
        // preference survives the compact interval, including an explicitly hidden sidebar.
        let isVisible = initialVisibility ?? Self.sidebarVisibility(
            layoutMode: layoutMode,
            splitPreference: self.splitSidebarVisibility)
        var transaction = Transaction()
        transaction.disablesAnimations = layoutMode == .drawer && self.hasVerticalToolbar
        withTransaction(transaction) {
            self.sidebarPresentation.place(isPresented: isVisible)
        }
    }

    private func gatewayProblemPrimaryActionTitle(_ problem: GatewayConnectionProblem) -> String? {
        GatewayProblemPrimaryAction.title(
            for: problem,
            retryTitle: "Retry",
            resetTitle: "Reset onboarding",
            nonRetryableTitle: "Open Settings")
    }

    /// `reportsRetryFailure` is off for the chat's strip, which keeps showing the problem itself.
    private func handleGatewayProblemPrimaryAction(
        _ problem: GatewayConnectionProblem,
        reportsRetryFailure: Bool = true)
    {
        if problem.suggestsOnboardingReset {
            // Reset bumps onboarding.requestID, which re-presents the wizard.
            let instanceId = UserDefaults.standard.string(forKey: "node.instanceId") ?? ""
            Task {
                await GatewayOnboardingReset.reset(appModel: self.appModel, instanceId: instanceId)
            }
        } else if problem.canTrustRotatedCertificate {
            Task { await self.gatewayController.trustRotatedGatewayCertificate(from: problem) }
        } else if GatewayProblemPrimaryAction.handleProtocolMismatchIfNeeded(problem, toasts: self.appModel.toasts) {
            return
        } else if problem.retryable {
            self.gatewayRetryFailure = nil
            Task {
                if case let .failed(message) = await self.gatewayController.retryGatewayConnection(),
                   reportsRetryFailure
                {
                    self.gatewayRetryFailure = message
                }
            }
        } else {
            self.selectSidebarDestination(.gateway)
        }
    }

    private func evaluateOnboardingPresentation(force: Bool) {
        if force {
            self.showOnboarding = true
            return
        }

        guard !self.didEvaluateOnboarding else { return }
        self.didEvaluateOnboarding = true
        let route = Self.startupPresentationRoute(
            gatewayConnected: self.appModel.gatewayServerName != nil,
            hasConnectedOnce: self.hasConnectedOnce,
            onboardingComplete: self.onboardingComplete,
            hasExistingGatewayConfig: self.hasExistingGatewayConfig(),
            shouldPresentOnLaunch: OnboardingStateStore.shouldPresentOnLaunch(appModel: self.appModel))
        switch route {
        case .none:
            self.maybeRequestLocalNetworkAccess(reason: "root_appear")
        case .onboarding:
            self.showOnboarding = true
        case .settings:
            self.didAutoOpenSettings = true
            self.selectSidebarDestination(.gateway)
            self.maybeRequestLocalNetworkAccess(reason: "root_appear")
        }
    }

    private var hasNeverHadGateway: Bool {
        !self.appModel.isLocalGatewayFixtureEnabled && Self.shouldOfferFirstGatewaySetup(
            hasConnectedOnce: self.hasConnectedOnce,
            hasSavedGateway: self.hasSavedGateway,
            hasRuntimeOrLegacyGatewayConfig: self.hasRuntimeOrLegacyGatewayConfig)
    }

    private func hasExistingGatewayConfig() -> Bool {
        self.hasRuntimeOrLegacyGatewayConfig || self.appModel.hasSavedActiveGateway
    }

    private var hasRuntimeOrLegacyGatewayConfig: Bool {
        if self.appModel.activeGatewayConnectConfig != nil { return true }
        let preferredStableID = self.preferredGatewayStableID.trimmingCharacters(in: .whitespacesAndNewlines)
        if !preferredStableID.isEmpty { return true }

        let manualHost = self.manualGatewayHost.trimmingCharacters(in: .whitespacesAndNewlines)
        return self.manualGatewayEnabled && !manualHost.isEmpty
    }

    private func maybeAutoOpenSettings() {
        guard !self.didAutoOpenSettings else { return }
        guard !self.showOnboarding else { return }
        let route = Self.startupPresentationRoute(
            gatewayConnected: self.appModel.gatewayServerName != nil,
            hasConnectedOnce: self.hasConnectedOnce,
            onboardingComplete: self.onboardingComplete,
            hasExistingGatewayConfig: self.hasExistingGatewayConfig(),
            shouldPresentOnLaunch: false)
        guard route == .settings else { return }
        self.didAutoOpenSettings = true
        self.selectSidebarDestination(.gateway)
        self.maybeRequestLocalNetworkAccess(reason: "auto_open_settings")
    }

    private func maybeOpenSettingsForGatewaySetup() {
        let requestID = self.appModel.gatewaySetupRequestID
        guard requestID != 0, requestID != self.gatewaySetupRequest?.id else { return }
        // The presented onboarding flow owns setup-link staging until it dismisses.
        guard !self.showOnboarding else { return }
        guard let link = appModel.consumePendingGatewaySetupLink() else { return }
        self.showOnboarding = false
        self.presentedSheet = nil
        self.didAutoOpenSettings = true
        self.selectSidebarDestination(.gateway)
        // Root owns delivery so embedded Settings views cannot consume the one-shot link.
        self.gatewaySetupRequest = GatewaySetupRequest(id: requestID, link: link)
        self.requestLocalNetworkAccess(reason: "gateway_setup_deeplink")
    }

    private func handleGatewaySetupRequest(_ requestID: Int) {
        guard self.gatewaySetupRequest?.id == requestID else { return }
        self.gatewaySetupRequest = nil
    }

    private func maybeRequestLocalNetworkAccess(reason: String) {
        guard self.didEvaluateOnboarding else { return }
        guard self.scenePhase == .active else { return }
        guard !self.showOnboarding else { return }
        self.requestLocalNetworkAccess(reason: reason)
    }

    private func requestLocalNetworkAccess(reason: String) {
        guard !self.appModel.isAppleReviewDemoModeEnabled else { return }
        self.gatewayController.requestLocalNetworkAccess(reason: reason)
    }

    private func applyInitialChatSessionIfNeeded() {
        guard !self.didApplyInitialChatSession else { return }
        self.didApplyInitialChatSession = true
        guard let initialChatSessionKey = Self.initialChatSessionKey else { return }
        self.appModel.focusChatSession(initialChatSessionKey)
    }

    private func maybeShowQuickSetup() {
        let shouldPresent = Self.shouldPresentQuickSetup(
            quickSetupDismissed: self.quickSetupDismissed,
            showOnboarding: self.showOnboarding,
            hasPresentedSheet: self.presentedSheet != nil,
            gatewayConnected: self.appModel.gatewayServerName != nil,
            hasExistingGatewayConfig: self.hasExistingGatewayConfig(),
            discoveredGatewayCount: self.gatewayController.gateways.count)
        guard shouldPresent else { return }
        self.presentedSheet = .quickSetup
    }
}

private struct RootCameraFlashOverlay: View {
    @Environment(\.scenePhase) private var scenePhase

    var nonce: Int

    @State private var opacity: CGFloat = 0
    @State private var dismissGate = DelayedActionGate()

    var body: some View {
        Color.white
            .opacity(self.opacity)
            .ignoresSafeArea()
            .allowsHitTesting(false)
            .onChange(of: self.nonce) { _, _ in
                guard self.scenePhase == .active else {
                    self.clearFlash()
                    return
                }
                self.showFlash()
            }
            .onChange(of: self.scenePhase) { _, newValue in
                guard newValue != .active else { return }
                self.clearFlash()
            }
            .onDisappear { self.clearFlash() }
    }

    private func showFlash() {
        withAnimation(.easeOut(duration: 0.08)) {
            self.opacity = 0.85
        }
        self.dismissGate.schedule(after: .milliseconds(110)) {
            withAnimation(.easeOut(duration: 0.32)) {
                self.opacity = 0
            }
        }
    }

    private func clearFlash() {
        self.opacity = 0
        self.dismissGate.cancel()
    }
}

#if DEBUG
#Preview(
    "Shell iPhone portrait",
    traits: .fixedLayout(width: 393, height: 852),
    .portrait)
{
    RootTabsPreviewHost()
}

#Preview(
    "Shell iPhone drawer open",
    traits: .fixedLayout(width: 393, height: 852),
    .portrait)
{
    RootTabsPreviewHost(sidebarVisible: true)
}

#Preview(
    "Shell iPhone connected",
    traits: .fixedLayout(width: 393, height: 852),
    .portrait)
{
    RootTabsPreviewHost(gatewayState: .connected)
}

#Preview(
    "Shell iPhone gateway error",
    traits: .fixedLayout(width: 393, height: 852),
    .portrait)
{
    RootTabsPreviewHost(gatewayState: .error)
}

#Preview(
    "Shell iPhone landscape",
    traits: .fixedLayout(width: 852, height: 393),
    .landscapeLeft)
{
    RootTabsPreviewHost()
        .environment(\.horizontalSizeClass, .regular)
        .environment(\.verticalSizeClass, .compact)
}

#Preview(
    "Shell iPad portrait drawer",
    traits: .fixedLayout(width: 1024, height: 1366),
    .portrait)
{
    RootTabsPreviewHost()
}

#Preview(
    "Shell iPad landscape split",
    traits: .fixedLayout(width: 1366, height: 1024),
    .landscapeLeft)
{
    RootTabsPreviewHost(gatewayState: .connected)
}

#Preview(
    "Shell iPad connecting",
    traits: .fixedLayout(width: 1366, height: 1024),
    .landscapeLeft)
{
    RootTabsPreviewHost(gatewayState: .connecting)
}

#Preview(
    "Shell iPad gateway error",
    traits: .fixedLayout(width: 1366, height: 1024),
    .landscapeLeft)
{
    RootTabsPreviewHost(gatewayState: .error)
}

private struct RootTabsPreviewHost: View {
    @State private var appearanceModel = AppAppearanceModel()
    @State private var appModel: NodeAppModel
    @State private var gatewayController: GatewayConnectionController
    private let sidebarVisible: Bool?

    init(
        gatewayState: RootTabsPreviewGatewayState = .offline,
        sidebarVisible: Bool? = nil)
    {
        let appModel = NodeAppModel()
        gatewayState.apply(to: appModel)
        self.sidebarVisible = sidebarVisible
        _appModel = State(initialValue: appModel)
        _gatewayController = State(
            initialValue: GatewayConnectionController(appModel: appModel, startDiscovery: false))
    }

    var body: some View {
        RootTabs(initialSidebarVisibility: self.sidebarVisible)
            .environment(self.appearanceModel)
            .environment(self.appModel)
            .environment(self.appModel.voiceWake)
            .environment(self.gatewayController)
    }
}

private enum RootTabsPreviewGatewayState {
    case offline
    case connecting
    case connected
    case error

    @MainActor
    func apply(to appModel: NodeAppModel) {
        switch self {
        case .offline:
            break
        case .connecting:
            appModel.setGatewayConnectionProgress(.connecting)
        case .connected:
            appModel.enterAppleReviewDemoMode()
        case .error:
            guard let problem = GatewayConnectionProblemMapper.map(error: URLError(.cannotConnectToHost))
            else { return }
            appModel.failGatewayPreconnectVerification(
                problem,
                stableID: "preview",
                host: nil,
                expectedGeneration: appModel.gatewayConnectGeneration)
        }
    }
}

#endif
