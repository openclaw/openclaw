import AppKit
import Foundation
import Observation
import OpenClawKit
import OSLog
import WebKit

private let dashboardManagerLogger = Logger(subsystem: "ai.openclaw", category: "DashboardManager")

@MainActor
@Observable
final class DashboardManager {
    @ObservationIgnored private(set) var controller: DashboardWindowController?
    @ObservationIgnored let alertPresenter = DashboardAlertPresenter()
    @ObservationIgnored private(set) var mainTarget: DashboardGatewayTarget
    @ObservationIgnored private let selection: MacGatewaySelectionPreferences
    @ObservationIgnored private var pendingInitialSelection: String?
    @ObservationIgnored private(set) var auxiliaryWindows: [UUID: AuxiliaryWindowInstance] = [:]
    @ObservationIgnored private(set) var auxiliaryWindowOrder: [UUID] = []
    @ObservationIgnored private var endpointTask: Task<Void, Never>?
    @ObservationIgnored private var presentationTask: (task: Task<Void, Error>, userGesture: Bool)?
    @ObservationIgnored private var remotePreloadPending = false
    @ObservationIgnored private var mainOpensInFlight = 0
    @ObservationIgnored private var pendingOpenCommands: [DashboardNativeCommand] = []
    @ObservationIgnored private var openForCommandTask: Task<Void, Never>?
    @ObservationIgnored private var navigationIntents: [DashboardGatewayTarget: NavigationIntent] = [:]
    @ObservationIgnored private var updater: UpdaterProviding?
    @ObservationIgnored var primaryClawIssue: @MainActor () -> MacOpenClawIDConnectionIssue? = {
        MacOpenClawIDConnectionIssue.ofPrimary()
    }

    @ObservationIgnored private var displayedPrimaryRoutes:
        [ObjectIdentifier: (revision: UInt64?, authority: UInt64?)] = [:]
    @ObservationIgnored private(set) var endpointGeneration: UInt64 = 0
    @ObservationIgnored private var presentationGeneration: UInt64 = 0
    @ObservationIgnored private var windowLifetime: UInt64 = 0
    @ObservationIgnored private(set) weak var lastFrontmostWindow: NSWindow?
    @ObservationIgnored private var gatewaySnapshotGeneration: UInt64 = 0
    @ObservationIgnored private var profileCredentialsNeedRefresh = false
    @ObservationIgnored private var profileObservations: [DashboardGatewayTarget: ProfileObservation] = [:]
    @ObservationIgnored let authTokenProvider: @Sendable (GatewayConnection.Config) async -> String?
    @ObservationIgnored let connectionProvider: @Sendable (DashboardGatewayTarget) async -> GatewayConnection
    @ObservationIgnored let browserIdentityURLProvider:
        @Sendable (DashboardGatewayTarget, GatewayConnection.Config) async throws -> URL?
    @ObservationIgnored let controlUiBasePathProvider:
        @Sendable (DashboardGatewayTarget, GatewayConnection.Config) async throws -> String?
    @ObservationIgnored let legacyCredentialsProvider:
        @Sendable (DashboardGatewayTarget, GatewayConnection.EndpointSnapshot) async throws
        -> DashboardNativeGatewayAuth.LegacyCredentials
    @ObservationIgnored var isNativeExperienceSelected: @MainActor () -> Bool = {
        AppStateStore.shared.nativeExperienceEnabled
    }

    @ObservationIgnored var publishUnreadSessions: @MainActor (Int) -> Void = DockIconManager.setUnreadSessions
    @ObservationIgnored private let routeProbe: @Sendable (DashboardRouteProbePurpose) async -> Void
    @ObservationIgnored private let endpointStateProvider: @Sendable () async -> GatewayEndpointState
    @ObservationIgnored let mainWindowAutosaveName: String
    @ObservationIgnored private let websiteDataStore: WKWebsiteDataStore
    /// In-memory store for the OpenClaw ID operator dashboard, separate from every other page.
    @ObservationIgnored private(set) lazy var operatorDashboardStore = WKWebsiteDataStore.nonPersistent()
    @ObservationIgnored private var profileBrowserStores: [String: DashboardBrowserSessionStore] = [:]
    @ObservationIgnored private(set) var profileCredentialRevisions: [String: UInt64] = [:]
    @ObservationIgnored private(set) var unavailableProfileIDs: Set<String> = []
    @ObservationIgnored private var profileRemovalTasks: [String: (id: UUID, task: Task<Void, Error>)] = [:]
    @ObservationIgnored private let observesGatewayChanges: Bool
    @ObservationIgnored private let automaticGatewayProfileRefreshEnabled: Bool
    @ObservationIgnored private var gatewayCatalogEntries: [DashboardGatewayEntry] = []
    private(set) var gatewayEntries: [DashboardGatewayEntry] = []
    private(set) var frontmostDashboardTarget: DashboardGatewayTarget?

    @ObservationIgnored private var gatewayRefreshObservers: [NSObjectProtocol] = []
    #if DEBUG
    var testPrimaryEndpointProvider:
        (@Sendable (AppState.ConnectionMode) async throws -> GatewayConnection.EndpointSnapshot)?
    var testProfileEndpointProvider: (@Sendable (String) async throws
        -> GatewayConnection.EndpointSnapshot)?
    var testGatewayEntriesProvider: (@MainActor () async throws -> [DashboardGatewayEntry])?
    var testControlChannelConnected: Bool?
    #endif

    init(
        websiteDataStore: WKWebsiteDataStore,
        selection: MacGatewaySelectionPreferences,
        authTokenProvider: @escaping @Sendable (GatewayConnection.Config) async -> String? = { config in
            await GatewayConnection.shared.controlUiAutoAuthToken(config: config)
        },
        connectionProvider: @escaping @Sendable (DashboardGatewayTarget) async -> GatewayConnection = {
            await DashboardManager.gatewayConnection(for: $0)
        },
        browserIdentityURLProvider: (@Sendable (DashboardGatewayTarget, GatewayConnection.Config) async throws
            -> URL?)? = nil,
        controlUiBasePathProvider: (@Sendable (DashboardGatewayTarget, GatewayConnection.Config) async throws
            -> String?)? = nil,
        legacyCredentialsProvider: (@Sendable (DashboardGatewayTarget, GatewayConnection.EndpointSnapshot) async throws
            -> DashboardNativeGatewayAuth.LegacyCredentials)? = nil,
        routeProbe: @escaping @Sendable (DashboardRouteProbePurpose) async -> Void = { purpose in
            switch purpose {
            case .authentication:
                // Missing credentials must not start recovery or mark the channel degraded.
                _ = try? await GatewayConnection.shared.request(
                    method: "health",
                    params: nil,
                    timeoutMs: 3000,
                    retryTransportFailures: false)
            case .presentation:
                _ = try? await ControlChannel.shared.health(timeout: 3)
            }
        },
        endpointStateProvider: @escaping @Sendable () async -> GatewayEndpointState = {
            await GatewayEndpointStore.shared.currentState()
        },
        observeGatewayChanges: Bool = true,
        automaticGatewayProfileRefreshEnabled: Bool = true,
        mainWindowAutosaveName: String = DashboardWindowLayout.windowFrameAutosaveName)
    {
        self.websiteDataStore = websiteDataStore
        self.selection = selection
        self.mainTarget = selection.target
        self.pendingInitialSelection = selection.profileID
        self.authTokenProvider = authTokenProvider
        self.connectionProvider = connectionProvider
        self.browserIdentityURLProvider = browserIdentityURLProvider ?? { target, config in
            let connection = await connectionProvider(target)
            return try await connection.controlUiBrowserIdentityURL(config: config)
        }
        self.controlUiBasePathProvider = controlUiBasePathProvider ?? { target, config in
            let connection = await connectionProvider(target)
            return try await connection.controlUiBasePath(config: config)
        }
        self.legacyCredentialsProvider = legacyCredentialsProvider ?? { target, endpoint in
            let connection = await connectionProvider(target)
            return try await connection.controlUiLegacyCredentials(endpoint: endpoint)
        }
        self.routeProbe = routeProbe
        self.endpointStateProvider = endpointStateProvider
        self.mainWindowAutosaveName = mainWindowAutosaveName
        self.observesGatewayChanges = observeGatewayChanges
        self.automaticGatewayProfileRefreshEnabled = automaticGatewayProfileRefreshEnabled
        if observeGatewayChanges, automaticGatewayProfileRefreshEnabled {
            let names: [Notification.Name] = [
                MacGatewayProfileStore.willChangePrincipalNotification,
                MacGatewayProfileStore.didChangeNotification,
                .openclawConfigDidChange,
                .controlChannelStateDidChange,
            ]
            self.gatewayRefreshObservers = names.map { name in
                NotificationCenter.default.addObserver(
                    forName: name,
                    object: nil,
                    queue: .main)
                { [weak self] notification in
                    if name == MacGatewayProfileStore.willChangePrincipalNotification,
                       let profileID = notification.userInfo?[MacGatewayProfileStore.changedProfileIDKey] as? String
                    {
                        MainActor.assumeIsolated {
                            guard let self else { return }
                            let target = DashboardGatewayTarget.profile(profileID)
                            self.retireNavigation(for: target)
                            for instance in self.dashboardControllers() where instance.target == target {
                                self.retireNavigation(for: target, from: instance.controller)
                                instance.controller.retirePendingSessionCommands()
                            }
                            if self.mainTarget == target {
                                self.retirePresentation()
                                self.pendingOpenCommands.removeAll()
                                self.openForCommandTask?.cancel()
                                self.openForCommandTask = nil
                            }
                            self.invalidateProfileDocument(profileID: profileID, retireManualDocuments: true)
                            self.profileObservations.removeValue(forKey: target)?.task?.cancel()
                        }
                        return
                    }
                    if name == MacGatewayProfileStore.didChangeNotification,
                       let profileID = notification.userInfo?[MacGatewayProfileStore.changedProfileIDKey] as? String
                    {
                        let removed = notification
                            .userInfo?[MacGatewayProfileStore.removedProfileKey] as? Bool == true
                        let renewed = notification
                            .userInfo?[MacGatewayProfileStore.renewedBrowserSessionKey] as? Bool == true
                        let changeID = notification.userInfo?[MacGatewayProfileStore.changeIDKey] as? UUID
                        MainActor.assumeIsolated {
                            if removed, let changeID {
                                self?.selection.forget(profileID: profileID)
                                self?.retireRemovedProfile(profileID, removalID: changeID)
                            } else {
                                self?.unavailableProfileIDs.remove(profileID)
                                if renewed {
                                    self?.profileCredentialRevisions[profileID, default: 0] &+= 1
                                } else {
                                    self?.profileBrowserStores[profileID]?.invalidate()
                                    self?.invalidateProfileDocument(profileID: profileID)
                                }
                            }
                        }
                    }
                    Task { @MainActor [weak self] in
                        guard let self else { return }
                        if name == .controlChannelStateDidChange {
                            await self.handleControlChannelStateChange(ControlChannel.shared.state)
                        }
                        if name == MacGatewayProfileStore.didChangeNotification {
                            // Retain the invalidation until the latest catalog refresh finishes.
                            self.profileCredentialsNeedRefresh = true
                        }
                        await self.refreshGatewaySnapshots()
                    }
                }
            }
        }
        // Window focus is local UI state, independent of automatic profile and Keychain access.
        if observeGatewayChanges {
            // The shared stores this reads may still be initializing.
            Task { @MainActor [weak self] in self?.observeClawIssue() }
            self.gatewayRefreshObservers += [
                NSWindow.didBecomeKeyNotification,
                NSWindow.willCloseNotification,
            ].map { name in
                NotificationCenter.default.addObserver(
                    forName: name,
                    object: nil,
                    queue: .main)
                { [weak self] _ in
                    Task { @MainActor [weak self] in self?.updateFrontmostDashboardTarget() }
                }
            }
        }
    }

    isolated deinit {
        for observation in self.profileObservations.values {
            observation.task?.cancel()
        }
    }

    private func handleControlChannelStateChange(_ state: ControlChannel.ConnectionState) async {
        guard state == .connected else { return }
        // Endpoint readiness can precede device authentication. Reconcile the
        // existing document after auth arrives without inventing a route change.
        let endpointState = await endpointStateProvider()
        await handleEndpointState(endpointState)
        self.preloadRemoteIfReady()
    }

    @discardableResult
    private func retireRemovedProfile(_ profileID: String, removalID: UUID? = nil) -> Task<Void, Error> {
        if removalID == nil, self.unavailableProfileIDs.contains(profileID),
           let removal = self.profileRemovalTasks[profileID] { return removal.task }
        self.unavailableProfileIDs.insert(profileID)
        self.profileCredentialRevisions[profileID, default: 0] &+= 1
        self.navigationIntents[.profile(profileID)] = nil
        let cleanup = self.browserStore(profileID: profileID).removeData()
        self.profileRemovalTasks[profileID] = (removalID ?? UUID(), cleanup)
        if self.mainTarget == .primary, AppStateStore.shared.connectionMode == .unconfigured {
            retirePresentation()
        }
        let windows = self.auxiliaryWindows.values.filter { $0.target == .profile(profileID) }.map(\.controller)
        for controller in windows {
            controller.invalidateBrowserSession()
            controller.closeDashboard()
        }
        if self.mainTarget == .profile(profileID) {
            retirePresentation()
            self.controller?.invalidateBrowserSession()
            self.controller?.closeDashboard()
            self.controller = nil
            self.mainTarget = .primary
        }
        return cleanup
    }

    func finishGatewayRemoval(profileID: String, removalID: UUID) async throws {
        // A completion from an older delete must never close a re-added profile
        // or consume the browser cleanup receipt belonging to its successor.
        if let removal = profileRemovalTasks[profileID], removal.id == removalID {
            self.profileRemovalTasks.removeValue(forKey: profileID)
            do {
                try await removal.task.value
            } catch GatewayBrowserSessionError.superseded {
                // A later explicit sign-in owns the successor cookie and waits
                // for this clear; removal must not erase that newer session.
            }
        }
    }

    /// The remote SSH tunnel can be recreated on a new ephemeral local port while
    /// the dashboard stays open; without following endpoint changes the WebView
    /// keeps reconnecting to the dead old port forever.
    private func observeEndpointChanges() {
        guard self.observesGatewayChanges, self.endpointTask == nil else { return }
        self.endpointTask = Task { [weak self] in
            let stream = await GatewayEndpointStore.shared.subscribe()
            for await state in stream {
                guard let self else { return }
                await self.handleEndpointState(state)
            }
        }
    }

    func handleEndpointState(_ state: GatewayEndpointState) async {
        // Primary is a route role, independent of which native window displays it.
        // Saved-profile documents keep their own endpoint and credentials.
        self.endpointGeneration &+= 1
        let generation = self.endpointGeneration
        let controllers = dashboardControllers().filter { $0.target == .primary }.map(\.controller)
        guard !controllers.isEmpty else { return }
        guard case let .ready(mode, url, token, password, routeRevision) = state else {
            for controller in controllers {
                self.replaceWithRouteFailure(controller)
            }
            return
        }
        let windows = controllers.map { ($0, $0.windowLifetimeRevision) }
        // A reopened shell starts a new lifetime even when it retains its controller.
        // Other primary windows still receive this endpoint's result.
        let currentControllers = {
            windows.compactMap { controller, lifetime -> DashboardWindowController? in
                guard self.target(for: controller) == .primary, controller.hasRetainedWindow,
                      controller.windowLifetimeRevision == lifetime else { return nil }
                return controller
            }
        }
        let config: GatewayConnection.Config = (url, token, password)
        let endpoint = GatewayConnection.EndpointSnapshot(
            config: config,
            tls: GatewayTLSRoute.resolve(
                url: url,
                connectionMode: mode,
                configuredFingerprint: mode == .remote
                    ? GatewayRemoteConfig.resolveTLSFingerprint(root: OpenClawConfigFile.loadDict())
                    : nil),
            routeAuthority: nil,
            revision: routeRevision)
        var authToken = await authTokenProvider(config)
        guard self.endpointGeneration == generation else { return }
        if authToken == nil, password?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty == nil {
            await self.routeProbe(.authentication)
            guard self.endpointGeneration == generation else { return }
            authToken = await self.authTokenProvider(config)
            guard self.endpointGeneration == generation else { return }
        }
        let configuration: WindowConfiguration
        do {
            configuration = try await dashboardConfiguration(
                endpoint: endpoint, mode: mode, target: .primary, token: authToken).configuration
        } catch {
            guard self.endpointGeneration == generation else { return }
            let issue = MacOpenClawIDConnectionIssue.current(error)
            for controller in currentControllers() {
                if let issue {
                    controller.showFailure(
                        title: issue.title,
                        message: issue.message,
                        detail: issue.details.joined(separator: " ").nonEmpty,
                        present: false,
                        issue: issue)
                } else {
                    controller.showFailure(
                        title: "OpenClaw unavailable",
                        message: error.localizedDescription,
                        detail: "Reconnect to the Gateway to verify its sign-in address.",
                        present: false)
                }
            }
            return
        }
        guard self.endpointGeneration == generation else { return }
        let auth = configuration.auth
        for controller in currentControllers() {
            let key = ObjectIdentifier(controller)
            let previousRoute = self.displayedPrimaryRoutes[key]
            let revisionChanged = (previousRoute?.revision).map { $0 != routeRevision } ?? (routeRevision > 0)
            let routeChanged = revisionChanged || controller.documentHost.tlsParams != configuration.tlsParams ||
                controller.auth.gatewayUrl != auth.gatewayUrl
            let credentialChanged = !controller.auth.hasSameDocumentIdentity(as: auth)
            if routeChanged || credentialChanged {
                guard auth.hasCredential || auth.hasAcceptedNativeBinding || auth.usesBrowserIdentity else {
                    self.replaceWithRouteFailure(controller)
                    continue
                }
                if let replacement = replaceWindowController(
                    controller,
                    configuration: configuration,
                    target: .primary,
                    present: false)
                {
                    self.displayedPrimaryRoutes[ObjectIdentifier(replacement)] = (routeRevision, nil)
                }
            } else {
                controller.documentHost.nativeGatewayAuthProvider = configuration.nativeAuthProvider
                controller.documentHost.legacyNativeCredentials = configuration.legacyNativeCredentials
                let updateBridgeEnabled = controller === self.controller && Self.updateBridgeEnabled(mode: mode)
                // Reconcile failed documents even when the route is unchanged;
                // update preserves live content and loads already in flight.
                if auth.hasCredential || auth.hasAcceptedNativeBinding || auth.usesBrowserIdentity {
                    controller.update(url: configuration.url, auth: auth, updateBridgeEnabled: updateBridgeEnabled)
                } else if configuration.url == controller.currentURL {
                    controller.setUpdateBridgeEnabled(updateBridgeEnabled)
                }
                self.displayedPrimaryRoutes[key] = (routeRevision, previousRoute?.authority)
            }
        }
    }

    /// Keeps a page that explains the claw's state current. A pending request or saved keys change
    /// that state without any endpoint change.
    func observeClawIssue() {
        let issue = withObservationTracking {
            self.primaryClawIssue()
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in self?.observeClawIssue() }
        }
        guard let issue else { return }
        for instance in self.dashboardControllers() where instance.target == .primary {
            guard let shown = instance.controller.failureIssue, shown != issue else { continue }
            instance.controller.showIssue(issue)
        }
    }

    private func replaceWithRouteFailure(_ current: DashboardWindowController) {
        if self.showRemovalIfNeeded(in: current, present: false) { return }
        let issue = self.primaryClawIssue()
        guard current.currentURL != Self.failureURL || current.auth.hasCredential else {
            // The page is already up: change it only when what it should say changed.
            guard current.failureIssue != issue else { return }
            if let issue { current.showIssue(issue) } else { self.showReconnecting(in: current) }
            return
        }
        let replacement = self.replaceWindowController(
            current,
            configuration: WindowConfiguration(
                url: Self.failureURL,
                auth: .unauthenticated,
                tlsParams: nil,
                mode: .unconfigured,
                displayName: "OpenClaw"),
            target: .primary,
            present: false)
        guard let replacement else { return }
        if let issue { replacement.showIssue(issue) } else { self.showReconnecting(in: replacement) }
    }

    private func showReconnecting(in controller: DashboardWindowController) {
        controller.showFailure(
            title: "Reconnecting",
            message: "The selected Gateway changed.",
            detail: "Waiting for a fresh authenticated connection.",
            present: false,
            preservingPendingCommands: true)
    }

    enum PresentationReason {
        case launch, userAction, reopen
    }

    private var reopenTarget: DashboardGatewayTarget {
        self.lastFocusedDashboardToReopen.flatMap { self.target(for: $0) } ?? self.mainTarget
    }

    func presentDashboard(_ reason: PresentationReason = .userAction) {
        if reason == .reopen {
            let target = self.reopenTarget
            if self.navigationIntents[target]?.opensBackgroundSession == true {
                if target == .primary { self.navigationIntents[target]?.pendingReopen = true }
                return
            }
        }
        if reason != .reopen || self.navigationIntents[self.mainTarget]?.opensBackgroundSession != true {
            self.retireNavigation(for: self.mainTarget)
        }
        let userGesture = reason != .launch
        if self.showConfiguredWindowIfPossible() {
            return
        }
        if let presentationTask, !userGesture || presentationTask.userGesture { return }
        let presentation = currentPresentationTask(userGesture: userGesture)
        Task { @MainActor [weak self] in
            do {
                try await presentation.value
            } catch {
                guard !Task.isCancelled, !presentation.isCancelled, let self else { return }
                self.showFailure(error)
            }
        }
    }

    @discardableResult
    func showConfiguredWindowIfPossible() -> Bool {
        if self.lastFocusedDashboardToReopen != nil { return false }
        guard self.mainTarget == .primary, self.controller?.pendingGatewaySwitch == nil else { return false }
        // Remote dashboards must resolve the server's sign-in route before any
        // document receives native credentials, including the synchronous fast path.
        guard let (configuration, endpoint) = self.immediateWindowConfiguration(),
              configuration.auth.hasAcceptedNativeBinding else { return false }
        let previousController = self.controller
        self.presentDashboard(
            configuration: configuration,
            endpoint: endpoint,
            target: .primary,
            source: previousController)
        // Synchronous presentation fences pending endpoint work before a newer
        // notification can be admitted; async recovery retires only its captured intent.
        if self.controller !== previousController {
            self.endpointGeneration &+= 1
        }
        Task { await self.refreshGatewaySnapshots() }
        Task { await self.routeProbe(.presentation) }
        return true
    }

    /// Preload failures stay invisible: navigation errors land in the
    /// controller's `showLoadFailure`, which never orders the window front, and
    /// local preload skips `observeEndpointChanges()` so no observer path can call
    /// `showFailure`. Remote preload follows endpoint changes, whose failures use
    /// `present: false`. The failure page is only seen on a later explicit show.
    @discardableResult
    func preloadIfConfigured() -> Task<Void, Never>? {
        guard self.mainTarget == .primary, self.controller == nil,
              AppStateStore.shared.onboardingSeen
        else { return nil }
        guard let (configuration, _) = immediateWindowConfiguration() else {
            // Remote dashboards learn their sign-in route from hello, so their
            // preload waits for the authenticated control channel instead.
            self.remotePreloadPending = AppStateStore.shared.connectionMode == .remote
            return self.preloadRemoteIfReady()
        }
        let controller = makeController(
            configuration: configuration,
            target: .primary,
            windowAutosaveName: self.mainWindowAutosaveName,
            auxiliary: false)
        self.installMainController(controller)
        controller.update(url: configuration.url, auth: configuration.auth)
        return nil
    }

    private func remotePreloadDecision(pending: Bool, channelConnected: Bool) -> DashboardRemotePreloadDecision {
        DashboardRemotePreloadDecision(
            pending: pending,
            mode: AppStateStore.shared.connectionMode,
            channelConnected: channelConnected,
            mainTargetIsPrimary: self.mainTarget == .primary,
            hasController: self.controller != nil,
            presentationInFlight: self.presentationTask != nil || self.mainOpensInFlight > 0)
    }

    private var controlChannelConnected: Bool {
        #if DEBUG
        if let testControlChannelConnected { return testControlChannelConnected }
        #endif
        return ControlChannel.shared.state == .connected
    }

    /// One hidden load through the hello-resolved route, so remote identity
    /// dashboards never receive pre-hello native credentials.
    @discardableResult
    private func preloadRemoteIfReady() -> Task<Void, Never>? {
        switch self.remotePreloadDecision(
            pending: self.remotePreloadPending,
            channelConnected: self.controlChannelConnected)
        {
        case .wait:
            return nil
        case .discard:
            self.remotePreloadPending = false
            return nil
        case .start:
            self.remotePreloadPending = false
        }
        let lifetime = self.windowLifetime
        return Task { @MainActor [weak self] in
            guard let self, let (configuration, endpoint) = try? await self.windowConfiguration(for: .primary)
            else { return }
            let auth = configuration.auth
            // An explicit open in flight on either side of the lookup owns the first document.
            guard self.windowLifetime == lifetime,
                  self.remotePreloadDecision(
                      pending: true, channelConnected: self.controlChannelConnected) == .start,
                  configuration.signedOut == nil,
                  auth.hasCredential || auth.hasAcceptedNativeBinding || auth.usesBrowserIdentity
            else { return }
            self.presentDashboard(
                configuration: configuration, endpoint: endpoint, target: .primary, source: nil, present: false)
        }
    }

    private func showResolvedPrimaryDashboard() async throws {
        let originalController = self.controller
        let resolved: (configuration: WindowConfiguration, endpoint: GatewayConnection.EndpointSnapshot)
        do {
            resolved = try await windowConfiguration(for: .primary)
        } catch {
            guard presentationIsCurrent(controller: originalController) else {
                throw SupersededDashboardPresentation()
            }
            throw error
        }
        guard presentationIsCurrent(controller: originalController) else {
            throw SupersededDashboardPresentation()
        }

        let creatingWindow = self.controller == nil
        self.presentDashboard(
            configuration: resolved.configuration,
            endpoint: resolved.endpoint,
            target: .primary,
            source: self.controller)
        await self.refreshGatewaySnapshots()
        if creatingWindow {
            Task { await self.routeProbe(.presentation) }
        }
    }

    private func beginNavigation(
        for target: DashboardGatewayTarget,
        source: DashboardWindowController?,
        opensBackgroundSession: Bool = false) -> UUID
    {
        // Pending lookup intent is target-owned even before a native window exists.
        let intent = NavigationIntent(
            windowID: source?.window.map(ObjectIdentifier.init), opensBackgroundSession: opensBackgroundSession)
        self.navigationIntents[target] = intent
        source?.retirePendingSessionCommands()
        if target == self.mainTarget, source == nil {
            self.pendingOpenCommands.removeAll(where: \.supersedesPendingNavigation)
        }
        return intent.id
    }

    private func finishNavigation(_ intent: UUID, for target: DashboardGatewayTarget) {
        if self.navigationIntents[target]?.id == intent {
            self.navigationIntents[target] = nil
        }
    }

    @discardableResult
    func show(
        atPath path: String,
        search: String? = nil,
        fragment: String? = nil,
        target requestedTarget: DashboardGatewayTarget? = nil,
        ifCurrent: @escaping @MainActor () -> Bool = { true },
        waitForLoad: Bool = false,
        reportErrors: Bool = true) async -> Result<Void, Error>
    {
        guard ifCurrent() else { return .failure(CancellationError()) }
        let target = requestedTarget ?? self.frontmostDashboard()?.target ?? self.mainTarget
        let source = self.dashboardController(for: target) ?? (self.mainTarget == target ? self.controller : nil)
        var windowIntent = WindowIntent(source)
        let lifetime = self.windowLifetime
        let intent = self.beginNavigation(for: target, source: source)
        defer { self.finishNavigation(intent, for: target) }
        let currentSource = {
            windowIntent.currentController(for: target, in: self)
        }
        let isCurrent = {
            guard ifCurrent(), !Task.isCancelled, self.windowLifetime == lifetime,
                  self.navigationIntents[target]?.id == intent else { return false }
            return windowIntent.window == nil || currentSource() != nil
        }
        do {
            let destination: DashboardWindowController?
            if requestedTarget == nil, source == nil {
                try await self.show()
                guard isCurrent(), self.mainTarget == target else { return .failure(CancellationError()) }
                destination = self.controller
            } else {
                let (configuration, endpoint) = try await self.windowConfiguration(for: target, userGesture: true)
                guard isCurrent() else { return .failure(CancellationError()) }
                destination = self.presentDashboard(
                    configuration: configuration, endpoint: endpoint, target: target, source: currentSource())
            }
            guard let destination, self.target(for: destination) == target,
                  let fallbackURL = DashboardRouteMap.dashboardURL(
                      byAppendingSameAppPath: path,
                      search: search,
                      fragment: fragment,
                      to: destination.currentURL)
            else { return .failure(CancellationError()) }
            destination.dispatchNativeNavigation(DashboardNativeNavigation(
                path: path,
                search: search,
                fragment: fragment,
                fallbackURL: fallbackURL))
            // Dispatch advances the window's intent; follow that intent through document replacement.
            windowIntent = WindowIntent(destination)
            if waitForLoad {
                do {
                    try await destination.waitForDocumentLoad()
                } catch {
                    guard self.navigationIntents[target]?.id == intent,
                          let current = windowIntent.currentController(for: target, in: self)
                    else { throw error }
                    // Retire the document too, so cancelled setup cannot continue behind native onboarding.
                    self.retireNavigation(for: target, from: current)
                    current.closeDashboard()
                    throw error
                }
            }
            guard isCurrent() else { return .failure(CancellationError()) }
            return .success(())
        } catch {
            if reportErrors, isCurrent(), !(error is CancellationError) {
                self.presentGatewayError(error, title: "Could Not Open OpenClaw", over: currentSource()?.window)
            }
            return .failure(error)
        }
    }

    func showFailure(_ error: Error) {
        let message = (error as NSError).localizedDescription
        dashboardManagerLogger.error("dashboard setup failed error=\(message, privacy: .public)")
        let copy = self.failureCopy(for: error)
        let controller = self.controller ?? makeController(
            configuration: WindowConfiguration(
                url: Self.failureURL,
                auth: .unauthenticated,
                tlsParams: nil,
                mode: .unconfigured,
                displayName: "OpenClaw"),
            target: .primary,
            windowAutosaveName: self.mainWindowAutosaveName,
            auxiliary: false)
        self.pendingOpenCommands.removeAll()
        self.installMainController(controller)
        // Keep observing while the failure page is up so a recovered tunnel
        // swaps the window back to the live dashboard.
        self.observeEndpointChanges()
        if self.showRemovalIfNeeded(in: controller, present: true) { return }
        controller.showFailure(
            title: copy.title, message: copy.message, detail: copy.detail, issue: copy.issue)
    }

    private func retireWindowPresentation() {
        self.alertPresenter.dismissAll()
        self.windowLifetime &+= 1
        self.gatewaySnapshotGeneration &+= 1
        self.endpointGeneration &+= 1
        retirePresentation()
        self.navigationIntents.removeAll()
        self.openForCommandTask?.cancel()
        self.openForCommandTask = nil
        self.pendingOpenCommands.removeAll()
    }

    func hideWindows() {
        self.updateFrontmostDashboardTarget()
        self.retireWindowPresentation()
        self.controller?.hideForExperience()
        for instance in self.auxiliaryWindows.values {
            instance.controller.hideForExperience()
        }
        self.frontmostDashboardTarget = nil
    }

    func close() {
        // Pending gateway alerts end before their host windows close; termination cleanup runs through here.
        self.retireWindowPresentation()
        self.lastFrontmostWindow = nil
        self.displayedPrimaryRoutes.removeAll()
        self.controller?.closeDashboard()
        let controllers = self.auxiliaryWindows.values.map(\.controller)
        self.auxiliaryWindows.removeAll()
        self.auxiliaryWindowOrder.removeAll()
        for controller in controllers {
            controller.closeDashboard()
        }
        // Auxiliary owners were removed before their close callbacks could project health.
        self.publishGatewaySnapshots()
        synchronizeProfileObservations()
        self.frontmostDashboardTarget = nil
    }

    func dispatchNativeCommand(_ command: DashboardNativeCommand) {
        let frontmost = frontmostDashboard()
        let source = frontmost?.controller ?? self.controller
        let target = source?.pendingGatewaySwitch?.target ?? frontmost?.target ?? self.mainTarget
        if command.supersedesPendingNavigation {
            // This also invalidates a handoff still suspended in show(atPath:).
            self.retireNavigation(for: target)
        }
        AppActivation.shared.activate()
        if let source {
            // Admit once to the native window; replacements transfer its ordered queue before loading.
            let needsRecovery = !source.isWindowOpen || !source.canDeliverNativeCommands
            source.dispatchNativeCommand(command)
            source.show()
            if needsRecovery { self.recoverDashboard(source) }
            return
        }
        self.pendingOpenCommands.append(command)
        if self.showConfiguredWindowIfPossible() {
            return
        }
        guard self.openForCommandTask == nil else { return }
        let lifetime = self.windowLifetime
        self.openForCommandTask = Task { @MainActor in
            defer {
                if self.windowLifetime == lifetime {
                    self.openForCommandTask = nil
                }
            }
            guard !Task.isCancelled, self.windowLifetime == lifetime else { return }
            do {
                try await self.show()
            } catch {
                guard !Task.isCancelled, self.windowLifetime == lifetime else { return }
                self.showFailure(error)
            }
        }
    }

    func recoverDashboard(_ source: DashboardWindowController) {
        guard source.pendingGatewaySwitch == nil else { return }
        let target = self.target(for: source) ?? self.mainTarget
        if source === self.controller, target == .primary, self.showConfiguredWindowIfPossible() {
            return
        }
        self.switchTarget(target, in: source, forceReload: true)
    }

    /// Settings reuses the main window while the Native experience is selected, so that window
    /// owns the badge, and keeps its session list current for it, only in the Web experience.
    func updateUnreadBadgeOwner() {
        let ownsBadge = !self.isNativeExperienceSelected()
        self.controller?.onUnreadSessionsChanged = ownsBadge ? { [weak self] in self?.publishUnreadSessions($0) } : nil
        if !ownsBadge { self.publishUnreadSessions(0) }
    }

    private func installMainController(_ controller: DashboardWindowController) {
        self.controller?.onUnreadSessionsChanged = nil
        self.controller = controller
        self.updateUnreadBadgeOwner()
        // The manager owns commands only until the first native window exists, including preload races.
        let commands = self.pendingOpenCommands
        self.pendingOpenCommands.removeAll()
        for command in commands {
            controller.dispatchNativeCommand(command)
        }
    }

    func refreshGatewaySnapshots() async {
        let state = AppStateStore.shared
        if state.connectionMode != .remote || !state.hostsLocalGatewayWithRemotePrimary {
            for instance in self.dashboardControllers() where instance.target == .local {
                self.retireNavigation(for: .local, from: instance.controller)
                instance.controller.invalidateBrowserSession()
                instance.controller.closeDashboard()
            }
            if self.mainTarget == .local {
                self.retirePresentation()
                self.controller = nil
                self.mainTarget = .primary
            }
        }
        synchronizeProfileObservations()
        self.gatewaySnapshotGeneration &+= 1
        let generation = self.gatewaySnapshotGeneration
        guard var entries = try? await loadGatewayEntries(),
              gatewaySnapshotGeneration == generation else { return }
        let previousEntries = self.gatewayEntries
        let profileTargets = Set(dashboardControllers().map(\.target).filter { $0 != .primary })
        for target in profileTargets.sorted(by: { $0.bridgeID < $1.bridgeID }) {
            let hasEntry = entries.contains { $0.id == target.bridgeID }
            let observation = self.profileObservations[target]
            let needsRefresh = self.profileCredentialsNeedRefresh || observation?.needsRefresh == true
            guard needsRefresh || !hasEntry else { continue }
            let snapshot = observation?.snapshot
            let revision = observation?.revision
            // Lookup may outlive a close or picker switch; only surviving shells
            // on this target may receive its refreshed document.
            let windows = dashboardControllers().filter { $0.target == target }.compactMap(\.controller.window)
            let resolved: (configuration: WindowConfiguration, endpoint: GatewayConnection.EndpointSnapshot)
            do {
                resolved = try await windowConfiguration(for: target)
            } catch {
                guard self.gatewaySnapshotGeneration == generation else { return }
                guard self.profileObservations[target] === observation, observation?.revision == revision,
                      snapshot?.isCurrent != false else { continue }
                if error as? MacGatewayProfileError == .profileNotFound, case let .profile(profileID) = target {
                    self.retireRemovedProfile(profileID)
                }
                continue
            }
            guard self.gatewaySnapshotGeneration == generation else { return }
            guard self.profileObservations[target] === observation, observation?.revision == revision,
                  snapshot?.isCurrent != false else { continue }
            let (configuration, endpoint) = resolved
            if !hasEntry {
                // Primary-row deduplication is display policy, not profile removal.
                // A saved window keeps its fixed route until the profile owner removes it.
                entries.append(DashboardGatewayEntry(
                    id: target.bridgeID,
                    name: previousEntries.first { $0.id == target.bridgeID }?.name ?? configuration.displayName,
                    kind: "remote",
                    isPrimary: false,
                    canPromote: endpoint.config.token?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty != nil,
                    health: .unknown))
            }
            for window in windows {
                guard let controller = controller(in: window, for: target),
                      controller.hasRetainedWindow else { continue }
                if let page = controller.signedOut,
                   configuration.signedOut != nil ||
                   (!controller.signedOutNeedsRefresh && configuration.browserSession?.expiresAt == page.expiresAt)
                { continue }
                if needsRefresh, Self.requiresIsolatedDashboardDocument(
                    controller,
                    configuration: configuration,
                    endpoint: endpoint,
                    displayedRoute: nil,
                    comparePrimaryRoute: false)
                {
                    self.replaceWindowController(
                        controller,
                        configuration: configuration,
                        target: target,
                        present: false)
                } else if needsRefresh, controller.documentHost.legacyNativeCredentials?.isCurrent() != true {
                    // Same-principal reconnects retain the page but replace its
                    // socket-owned projections before an old observer can retire them.
                    // A catalog refresh on the current socket keeps them, so it cannot
                    // refuse that document's native challenges in flight.
                    controller.documentHost.nativeGatewayAuthProvider = configuration.nativeAuthProvider
                    controller.documentHost.legacyNativeCredentials = configuration.legacyNativeCredentials
                    controller.auth = configuration.auth
                }
            }
            observation?.needsRefresh = false
        }
        self.gatewayCatalogEntries = entries
        self.profileCredentialsNeedRefresh = false
        self.publishGatewaySnapshots()
    }

    private func publishGatewaySnapshots() {
        self.gatewayEntries = self.applyingDashboardHealth(to: self.gatewayCatalogEntries)
        if let controller, let snapshot = snapshot(for: mainTarget), controller.gatewaySnapshot != snapshot {
            controller.updateGatewaySnapshot(snapshot)
        }
        for instance in self.auxiliaryWindows.values {
            if let snapshot = snapshot(for: instance.target), instance.controller.gatewaySnapshot != snapshot {
                instance.controller.updateGatewaySnapshot(snapshot)
            }
        }
    }
}

extension DashboardManager {
    @discardableResult
    func switchTarget(
        _ target: DashboardGatewayTarget,
        in source: DashboardWindowController,
        forceReload: Bool = false,
        present: Bool? = nil) -> Task<Void, Never>?
    {
        guard let currentTarget = self.target(for: source), let window = source.window else { return nil }
        guard !forceReload || source.pendingGatewaySwitch == nil else { return nil }
        if !forceReload {
            self.retireNavigation(for: target, from: source)
            if source === self.controller {
                retirePresentation()
            }
        }
        // User intent belongs to the native shell and survives background document replacement.
        let intent = DashboardGatewaySwitchIntent(target: target)
        let needsReplacement = forceReload || currentTarget != target || !source.canDeliverNativeCommands
        source.pendingGatewaySwitch = needsReplacement ? intent : nil
        guard source.pendingGatewaySwitch != nil else {
            if !forceReload { self.recordSelection(target) }
            return nil
        }
        let retiringNavigationIntent = self.navigationIntents[target]?.id
        return Task { @MainActor in
            if target == .primary, forceReload, source.isShowingFailurePage {
                await GatewayEndpointStore.shared.retryRemoteSignIn()
            }
            guard self.controller(in: window, for: currentTarget)?.pendingGatewaySwitch === intent else { return }
            do {
                let (configuration, endpoint) = try await self.windowConfiguration(
                    for: target,
                    userGesture: present != false)
                guard !Task.isCancelled, let current = self.controller(in: window, for: currentTarget),
                      current.pendingGatewaySwitch === intent else { return }
                current.pendingGatewaySwitch = nil
                self.presentDashboard(
                    configuration: configuration,
                    endpoint: endpoint,
                    target: target,
                    source: current,
                    forceReload: true,
                    present: present,
                    retiringNavigationIntent: retiringNavigationIntent)
                if !forceReload, let presented = window.windowController as? DashboardWindowController,
                   self.target(for: presented) == target { self.recordSelection(target) }
                await self.refreshGatewaySnapshots()
                self.updateFrontmostDashboardTarget()
            } catch {
                guard !Task.isCancelled, let current = self.controller(in: window, for: currentTarget),
                      current.pendingGatewaySwitch === intent else { return }
                current.pendingGatewaySwitch = nil
                _ = current.takePendingNativeActions()
                guard !(error is CancellationError) else { return }
                self.presentGatewayError(
                    error,
                    title: String(localized: "Could Not Switch Gateway"),
                    over: window,
                    retry: { [weak self, weak window] in
                        guard let self, let window, let source = self.controller(in: window, for: currentTarget)
                        else { return }
                        self.switchTarget(target, in: source, forceReload: forceReload, present: present)
                    })
            }
        }
    }

    @discardableResult
    private func replaceWindowController(
        _ source: DashboardWindowController,
        configuration: WindowConfiguration,
        target: DashboardGatewayTarget,
        present: Bool? = nil) -> DashboardWindowController?
    {
        let isMainWindow = self.controller === source
        let windowID = self.auxiliaryWindows.first { $0.value.controller === source }?.key
        guard isMainWindow || windowID != nil else { return nil }
        let preserveNavigation = self.target(for: source) == target &&
            Self.notificationRoute(source.currentURL) == Self.notificationRoute(configuration.url)
        let restoringRoute = source.browserSignInReturnURL(
            session: configuration.browserSession, dashboardURL: configuration.url) ??
            (preserveNavigation ? source.webView.url : nil)
        let pendingActions = source.takePendingNativeActions()
        self.displayedPrimaryRoutes[ObjectIdentifier(source)] = nil
        // Background reconciliation must not resurrect a window the user closed;
        // explicit show/open callers opt back into presentation.
        let shouldPresent = present ?? source.isWindowOpen
        let autosaveName = self.availableAutosaveName(for: target, replacing: source)
        let window = source.detachWindowForReplacement()
        let replacement = self.makeController(
            configuration: configuration,
            target: target,
            windowAutosaveName: autosaveName,
            auxiliary: !isMainWindow,
            reusingWindow: window)
        // Picker admission already retired older actions. Later commands follow this window's successor;
        // session navigation remains bound to its original gateway selection, origin, and mount.
        replacement.restorePendingNativeActions(pendingActions, preservingNavigation: preserveNavigation)
        if isMainWindow {
            self.mainTarget = target
            self.installMainController(replacement)
        } else if let windowID {
            self.auxiliaryWindows[windowID] = AuxiliaryWindowInstance(target: target, controller: replacement)
        }
        self.loadWindow(replacement, configuration: configuration, present: false, restoringRoute: restoringRoute)
        if shouldPresent, present == true || !replacement.isWindowOpen {
            replacement.show()
        }
        return replacement
    }

    @discardableResult
    private func openWindow(for target: DashboardGatewayTarget, reuseExisting: Bool = false) -> Task<Void, Never> {
        // Capture authority at the synchronous request boundary, before any menu/bridge task can outlive close().
        let lifetime = self.windowLifetime
        return Task { @MainActor in
            guard !Task.isCancelled, self.windowLifetime == lifetime else { return }
            if reuseExisting, let controller = self.dashboardController(for: target) {
                let sourceWindow = controller.window
                if controller.isHiddenForExperience {
                    let intent = WindowIntent(controller)
                    do {
                        let (configuration, endpoint) = try await self.windowConfiguration(
                            for: target,
                            userGesture: true)
                        guard !Task.isCancelled, self.windowLifetime == lifetime,
                              let current = intent.currentController(for: target, in: self) else { return }
                        self.presentDashboard(
                            configuration: configuration, endpoint: endpoint, target: target, source: current)
                    } catch {
                        guard !Task.isCancelled, !(error is CancellationError), self.windowLifetime == lifetime,
                              intent.currentController(for: target, in: self) != nil else { return }
                        self.presentGatewayError(
                            error,
                            title: "Could Not Open Gateway Window",
                            retry: { [weak self] in self?.openWindow(for: target, reuseExisting: reuseExisting) })
                        return
                    }
                } else if target == .primary || target == .local ||
                    self.canFocusWithoutReload(controller)
                {
                    controller.show()
                } else {
                    await self.switchTarget(target, in: controller, forceReload: true, present: true)?.value
                }
                guard !Task.isCancelled, self.windowLifetime == lifetime, let sourceWindow,
                      self.controller(in: sourceWindow, for: target)?.isWindowOpen == true else { return }
                self.recordSelection(target)
                self.updateFrontmostDashboardTarget()
                return
            }
            let opensMain = reuseExisting && self.mainTarget == target
            let mainController = self.controller
            if opensMain { self.mainOpensInFlight += 1 }
            defer { if opensMain { self.mainOpensInFlight -= 1 } }
            do {
                let (configuration, endpoint) = try await self.windowConfiguration(for: target, userGesture: true)
                guard !Task.isCancelled, self.windowLifetime == lifetime,
                      !opensMain || (self.mainTarget == target && self.controller === mainController) else { return }
                if opensMain {
                    guard self.presentDashboard(
                        configuration: configuration, endpoint: endpoint, target: target, source: mainController) != nil
                    else { return }
                } else {
                    let controller = self.openWindow(for: target, configuration: configuration)
                    if target == .primary { self.rememberPresentedEndpoint(endpoint, controller: controller) }
                }
                self.recordSelection(target)
                await self.refreshGatewaySnapshots()
                self.updateFrontmostDashboardTarget()
            } catch {
                guard !Task.isCancelled, !(error is CancellationError), self.windowLifetime == lifetime else { return }
                if opensMain {
                    self.showFailure(error)
                } else {
                    self.presentGatewayError(
                        error,
                        title: String(localized: "Could Not Open Gateway Window"),
                        retry: { [weak self] in self?.openWindow(for: target, reuseExisting: reuseExisting) })
                }
            }
        }
    }

    @discardableResult
    private func openWindow(
        for target: DashboardGatewayTarget,
        configuration: WindowConfiguration) -> DashboardWindowController
    {
        let windowID = UUID()
        let previous = self.auxiliaryWindowOrder.reversed().lazy
            .compactMap { self.auxiliaryWindows[$0] }
            .first { $0.target == target }?
            .controller
        let controller = self.makeController(
            configuration: configuration,
            target: target,
            windowAutosaveName: self.availableAutosaveName(for: target),
            auxiliary: true)
        self.auxiliaryWindows[windowID] = AuxiliaryWindowInstance(target: target, controller: controller)
        self.auxiliaryWindowOrder.append(windowID)
        if let previous {
            let origin = previous.window?.frame.origin ?? .zero
            controller.window?.setFrameOrigin(NSPoint(x: origin.x + 24, y: origin.y - 24))
        }
        self.loadWindow(controller, configuration: configuration, present: true)
        return controller
    }

    private func retireNavigation(
        for target: DashboardGatewayTarget,
        from source: DashboardWindowController? = nil)
    {
        if let source, let sourceTarget = self.target(for: source) {
            self.navigationIntents[sourceTarget] = nil
            _ = source.takePendingNativeActions()
        }
        self.navigationIntents[target] = nil
    }

    func recordSelection(_ target: DashboardGatewayTarget) {
        if self.pendingInitialSelection != nil, self.controller == nil { self.mainTarget = target }
        self.pendingInitialSelection = nil
        self.selection.select(target)
    }

    private func browserStore(
        profileID: String,
        currentSession: GatewayBrowserSession? = nil) -> DashboardBrowserSessionStore
    {
        if self.websiteDataStore.isPersistent {
            let store = DashboardBrowserSessionStore.persistent(
                profileID: profileID,
                registryNamespace: MacGatewayProfileStore.service,
                currentSession: currentSession)
            self.profileBrowserStores[profileID] = store
            return store
        }
        if let store = profileBrowserStores[profileID] {
            return store
        }
        let store = DashboardBrowserSessionStore(dataStore: .nonPersistent())
        self.profileBrowserStores[profileID] = store
        return store
    }

    private func invalidateProfileDocument(
        profileID: String,
        error: GatewayBrowserSessionError? = nil,
        retireManualDocuments: Bool = false)
    {
        self.profileCredentialRevisions[profileID, default: 0] &+= 1
        for instance in dashboardControllers() where instance.target == .profile(profileID) &&
            (instance.controller.documentHost.browserSession != nil || instance.controller
                .signedOut != nil || retireManualDocuments)
        {
            if error == .expired {
                guard let session = instance.controller.documentHost.browserSession,
                      session.expiresAt <= Date() else { continue }
                self.profileBrowserStores[profileID]?.expire(session)
            }
            instance.controller.invalidateBrowserSession(error: error)
        }
    }

    private func synchronizeProfileObservations() {
        guard self.observesGatewayChanges, self.automaticGatewayProfileRefreshEnabled else { return }
        let targets = Set(dashboardControllers().map(\.target).filter { $0 != .primary })
        for target in self.profileObservations.keys where !targets.contains(target) {
            self.profileObservations.removeValue(forKey: target)?.task?.cancel()
        }
        for target in targets where self.profileObservations[target] == nil {
            let observation = ProfileObservation()
            self.profileObservations[target] = observation
            let id = observation.id
            let provider = self.connectionProvider
            observation.task = Task { [weak self] in
                let connection = await provider(target)
                guard !Task.isCancelled, self?.profileObservations[target]?.id == id else { return }
                await GatewayPushSubscription.consume(connection: connection) { [weak self] delivery in
                    self?.handleProfilePush(delivery, target: target, observationID: id)
                }
            }
        }
    }

    private func handleProfilePush(
        _ delivery: GatewayConnection.PushDelivery,
        target: DashboardGatewayTarget,
        observationID: UUID)
    {
        guard let observation = profileObservations[target], observation.id == observationID else { return }
        if let push = delivery.push {
            guard case .snapshot = push else { return }
            observation.snapshot = delivery
            observation.needsRefresh = true
        } else {
            guard observation.snapshot.map({ $0.serverLease == delivery.serverLease }) != false else { return }
            observation.snapshot = nil
            observation.needsRefresh = false
            if case let .profile(profileID) = target,
               dashboardControllers().contains(where: {
                   $0.target == target && $0.controller.documentHost.browserSession
                       .map { $0.expiresAt <= Date() } == true
               })
            {
                self.invalidateProfileDocument(profileID: profileID, error: .expired)
            }
        }
        // Retire only this profile's awaited announcement. Another profile's
        // pending refresh must still finish while this connection is offline.
        observation.revision &+= 1
        guard delivery.push != nil else { return }
        Task { @MainActor [weak self] in
            guard self?.profileObservations[target]?.id == observationID, delivery.isCurrent else { return }
            await self?.refreshGatewaySnapshots()
        }
    }

    private func documentBrowserStore(
        configuration: WindowConfiguration, target: DashboardGatewayTarget) -> DashboardBrowserSessionStore?
    {
        guard case let .profile(profileID) = target,
              configuration.browserSession != nil || configuration.signedOut != nil
        else { return nil }
        return self.browserStore(profileID: profileID, currentSession: configuration.browserSession)
    }

    func conversationDocument(
        for target: DashboardGatewayTarget,
        installCapabilities: (WKUserContentController, URL) -> Void) async throws -> ControlUIDocumentHost
    {
        let (configuration, _) = try await self.windowConfiguration(for: target)
        if configuration.signedOut != nil { throw GatewayBrowserSessionError.expired }
        let store = self.documentBrowserStore(configuration: configuration, target: target)
        return ControlUIDocumentHost(
            url: configuration.url,
            auth: configuration.auth,
            websiteDataStore: configuration.operatorDataStore ?? store?.dataStore ?? self.websiteDataStore,
            tlsParams: configuration.tlsParams,
            browserSessionLease: store?.lease(for: configuration.browserSession),
            nativeAuthProvider: configuration.nativeAuthProvider,
            legacyNativeCredentials: configuration.legacyNativeCredentials)
        {
            if let rule = configuration.operatorCookieRule { $0.add(rule) }
            installCapabilities($0, configuration.url)
        }
    }

    private func makeController(
        configuration: WindowConfiguration,
        target: DashboardGatewayTarget,
        windowAutosaveName: String,
        auxiliary: Bool,
        reusingWindow: NSWindow? = nil) -> DashboardWindowController
    {
        let primaryLocal = !auxiliary && target == .primary && configuration.mode == .local
        let browserStore = self.documentBrowserStore(configuration: configuration, target: target)
        let controller = DashboardWindowController(
            url: configuration.url,
            auth: configuration.auth,
            websiteDataStore: configuration.operatorDataStore ?? browserStore?.dataStore ?? self.websiteDataStore,
            isolatesReadingTabs: configuration.operatorDataStore != nil,
            cookieRule: configuration.operatorCookieRule,
            membershipSigner: configuration.operatorCookieRule == nil ? nil :
                MacOpenClawIDOperatorRoute.shared.membershipSigner(for: configuration.url),
            updater: self.updater,
            updateBridgeEnabled: primaryLocal && Self.updateBridgeEnabled(mode: configuration.mode),
            tlsParams: configuration.tlsParams,
            browserSessionLease: browserStore?.lease(for: configuration.browserSession),
            gatewaySnapshot: self.snapshot(for: target),
            windowTitle: configuration.displayName,
            windowAutosaveName: windowAutosaveName,
            reusingWindow: reusingWindow,
            requestBrowserProfileImportOffer: { shouldApply in
                guard primaryLocal else { return false }
                return await BrowserProfileImportModel.shared.requestAutomaticOfferIfEligible(while: shouldApply)
            })
        controller.onBackgroundSessionOpen = { [weak self] completion, sourceURL in
            Task { @MainActor in
                await self?.openBackgroundSession(
                    completion, target: target, sourceURL: sourceURL)
            }
        }
        controller.documentHost.nativeGatewayAuthProvider = configuration.nativeAuthProvider
        controller.documentHost.legacyNativeCredentials = configuration.legacyNativeCredentials
        controller.onGatewayHealthChanged = { [weak self, weak controller] in
            guard let self, let controller, self.target(for: controller) != nil else { return }
            self.publishGatewaySnapshots()
        }
        controller.onClosed = { [weak self, weak controller] in
            guard let self, let controller else { return }
            self.handleWindowClosed(controller)
        }
        return controller
    }

    @discardableResult
    private func presentDashboard(
        configuration: WindowConfiguration,
        endpoint: GatewayConnection.EndpointSnapshot,
        target: DashboardGatewayTarget,
        source: DashboardWindowController?,
        forceReload: Bool = false,
        present: Bool? = true,
        retiringNavigationIntent: UUID? = nil) -> DashboardWindowController?
    {
        let requiresIsolation = configuration.signedOut != nil || (source.map {
            Self.requiresIsolatedDashboardDocument(
                $0,
                configuration: configuration,
                endpoint: endpoint,
                displayedRoute: self.displayedPrimaryRoutes[ObjectIdentifier($0)],
                comparePrimaryRoute: target == .primary)
        } ?? false)
        let documentChanged = source.flatMap { self.target(for: $0) } != target || requiresIsolation
        let presented: DashboardWindowController?
        if let source {
            if forceReload || requiresIsolation {
                presented = self.replaceWindowController(
                    source, configuration: configuration, target: target, present: present)
            } else {
                // The URL can be unchanged while the document is a failure page.
                source.documentHost.nativeGatewayAuthProvider = configuration.nativeAuthProvider
                source.documentHost.legacyNativeCredentials = configuration.legacyNativeCredentials
                source.show(
                    url: configuration.url,
                    auth: configuration.auth,
                    updateBridgeEnabled: source === self.controller && target == .primary &&
                        Self.updateBridgeEnabled(mode: configuration.mode))
                presented = source
            }
        } else if self.mainTarget == target, self.controller == nil {
            let controller = self.makeController(
                configuration: configuration,
                target: target,
                windowAutosaveName: self.mainWindowAutosaveName,
                auxiliary: false)
            self.installMainController(controller)
            // A hidden first document needs a retained window before it loads, so
            // native sign-in and endpoint changes reach it before the first show.
            if present == false { controller.retainHidden() }
            self.loadWindow(controller, configuration: configuration, present: present ?? true)
            presented = controller
        } else {
            presented = self.openWindow(for: target, configuration: configuration)
        }
        // A changed document retires only navigation older than this recovery.
        // Same-route reloads and notifications admitted during lookup keep their intent.
        if presented != nil, documentChanged, let retiringNavigationIntent,
           navigationIntents[target]?.id == retiringNavigationIntent
        {
            self.navigationIntents[target] = nil
        }
        if target == .primary, let presented {
            rememberPresentedEndpoint(endpoint, controller: presented)
        }
        updateFrontmostDashboardTarget()
        return presented
    }
}

extension DashboardManager {
    func openBackgroundSession(
        _ completion: DashboardBackgroundSessionCompletion,
        target: DashboardGatewayTarget,
        sourceURL: URL) async
    {
        let endpointGeneration = self.endpointGeneration
        let source = self.dashboardController(for: target) ?? (self.mainTarget == target ? self.controller : nil)
        let window = source?.window
        let currentController = {
            guard let window else {
                return self.dashboardController(for: target) ?? (self.mainTarget == target ? self.controller : nil)
            }
            // AppKit updates this owner when the privileged document is replaced;
            // changing focus must not retarget an already admitted click.
            guard let controller = window.windowController as? DashboardWindowController,
                  self.target(for: controller) == target else { return nil }
            return controller
        }
        let intent = self.beginNavigation(for: target, source: source, opensBackgroundSession: true)
        defer { self.finishNavigation(intent, for: target) }
        let sourceGeneration = source?.windowIntentGeneration
        let endpointChanged = { target == .primary && self.endpointGeneration != endpointGeneration }
        let isCurrent = {
            guard !Task.isCancelled, self.navigationIntents[target]?.id == intent else { return false }
            guard let window else { return source == nil }
            guard let current = currentController(), let sourceGeneration else { return false }
            return current.window === window && current.windowIntentGeneration == sourceGeneration
        }
        do {
            let (configuration, endpoint) = try await windowConfiguration(for: target, userGesture: true)
            guard isCurrent() else { return }
            if endpointChanged() {
                guard self.navigationIntents[target]?.pendingReopen == true, self.reopenTarget == target else { return }
                self.presentDashboard(
                    configuration: configuration, endpoint: endpoint, target: target, source: currentController())
                await self.refreshGatewaySnapshots()
                return
            }
            guard sourceURL == Self.notificationRoute(configuration.url) else {
                throw NSError(domain: "Dashboard", code: 1, userInfo: [
                    NSLocalizedDescriptionKey:
                        "This Gateway connection changed. Open the session from its Gateway's session list.",
                ])
            }
            // Configuration lookup is the only suspension: a newer navigation or
            // window close cannot interleave restoration and dispatch.
            guard let controller = presentDashboard(
                configuration: configuration, endpoint: endpoint, target: target, source: currentController()),
                let fallbackURL = DashboardRouteMap.dashboardURL(
                    byAppendingSameAppPath: completion.path,
                    search: completion.search,
                    to: configuration.url)
            else {
                throw NSError(domain: "Dashboard", code: 1, userInfo: [
                    NSLocalizedDescriptionKey:
                        "The originating Gateway window is no longer available. " +
                        "Open the session from its Gateway's session list.",
                ])
            }
            controller.dispatchNativeNavigation(DashboardNativeNavigation(
                path: completion.path, search: completion.search, fallbackURL: fallbackURL))
            Task { await self.refreshGatewaySnapshots() }
        } catch {
            guard isCurrent(), !endpointChanged() else { return }
            self.presentGatewayError(
                error,
                title: String(localized: "Could Not Open Background Session"),
                over: currentController()?.window)
        }
    }

    private func handleWindowClosed(_ controller: DashboardWindowController) {
        guard let target = target(for: controller) else { return }
        if let intent = navigationIntents[target],
           intent.windowID == nil || intent.windowID == controller.window.map(ObjectIdentifier.init)
        {
            self.navigationIntents[target] = nil
        }
        controller.pendingGatewaySwitch = nil
        _ = controller.takePendingNativeActions()
        self.displayedPrimaryRoutes[ObjectIdentifier(controller)] = nil
        // Auxiliary windows can share the primary target, but only the main window owns presentation.
        if self.controller === controller {
            self.retirePresentation()
        } else if let windowID = auxiliaryWindows.first(where: { $0.value.controller === controller })?.key {
            self.auxiliaryWindows.removeValue(forKey: windowID)
            self.auxiliaryWindowOrder.removeAll { $0 == windowID }
        }
        self.updateFrontmostDashboardTarget()
        if target != .primary {
            Task { await self.refreshGatewaySnapshots() }
        }
    }

    func show() async throws {
        try await self.currentPresentationTask().value
    }

    private func showResolvedDashboard(userGesture: Bool) async throws {
        try Task.checkCancellation()
        if let previous = self.lastFocusedDashboardToReopen, let target = self.target(for: previous) {
            await self.openWindow(for: target, reuseExisting: true).value
            return
        }
        if self.mainTarget == .local {
            let state = AppStateStore.shared
            if state.connectionMode != .remote || !state.hostsLocalGatewayWithRemotePrimary {
                await self.refreshGatewaySnapshots()
            }
        }
        if let profileID = self.pendingInitialSelection {
            let lifetime = self.windowLifetime
            let profiles = try await MacGatewayProfileStore.shared.profiles()
            guard !Task.isCancelled, self.windowLifetime == lifetime,
                  self.pendingInitialSelection == profileID else { return }
            self.pendingInitialSelection = nil
            if !profiles.contains(where: { $0.id == profileID }) {
                self.selection.forget(profileID: profileID)
                self.mainTarget = .primary
            }
        }
        if self.mainTarget == .primary, AppStateStore.shared.connectionMode == .unconfigured {
            let lifetime = self.windowLifetime
            let target = try await defaultSavedDashboardTarget()
            guard !Task.isCancelled, self.windowLifetime == lifetime, self.mainTarget == .primary else { return }
            guard let target else { return }
            self.mainTarget = target
        }
        if controller == nil, self.mainTarget != .primary,
           let existing = auxiliaryWindows.first(where: { $0.value.target == self.mainTarget })
        {
            self.auxiliaryWindows.removeValue(forKey: existing.key)
            self.auxiliaryWindowOrder.removeAll { $0 == existing.key }
            self.installMainController(existing.value.controller)
        }
        if let controller, mainTarget != .primary {
            if controller.isWindowOpen,
               self.mainTarget == .local || self.canFocusWithoutReload(controller)
            {
                controller.show()
                await self.refreshGatewaySnapshots()
                return
            }
            let lifetime = self.windowLifetime
            await self.switchTarget(
                self.mainTarget, in: controller, forceReload: true, present: userGesture)?.value
            guard !Task.isCancelled, self.windowLifetime == lifetime else { return }
            if !userGesture { self.controller?.show() }
            return
        }
        if self.mainTarget != .primary {
            let target = self.mainTarget
            let lifetime = self.windowLifetime
            let (configuration, endpoint) = try await windowConfiguration(for: target, userGesture: userGesture)
            guard !Task.isCancelled, self.windowLifetime == lifetime, self.mainTarget == target else { return }
            self.presentDashboard(configuration: configuration, endpoint: endpoint, target: target, source: nil)
            await self.refreshGatewaySnapshots()
            return
        }
        self.observeEndpointChanges()
        while true {
            do {
                try await self.showResolvedPrimaryDashboard()
                return
            } catch is SupersededDashboardPresentation {
                guard !Task.isCancelled, self.mainTarget == .primary else {
                    // Selection or close already retired this presentation; callers have no setup error to show.
                    return
                }
                if let controller, controller.isWindowOpen {
                    controller.show()
                    return
                }
            }
        }
    }

    private func defaultSavedDashboardTarget() async throws -> DashboardGatewayTarget? {
        if let frontmost = frontmostDashboard(), frontmost.target != .primary {
            return frontmost.target
        }
        let entries = try await loadGatewayEntries().filter { !$0.isPrimary }
        try Task.checkCancellation()
        if entries.isEmpty {
            return .primary
        }
        if entries.count == 1 {
            return DashboardGatewayTarget(bridgeID: entries[0].id)
        }
        let profiles = try await MacGatewayProfileStore.shared.profiles()
        try Task.checkCancellation()
        let available = profiles.filter { profile in
            !self.unavailableProfileIDs.contains(profile.id) &&
                entries.contains { $0.id == DashboardGatewayTarget.profile(profile.id).bridgeID }
        }
        guard !available.isEmpty else { return nil }
        if available.count == 1 {
            return .profile(available[0].id)
        }
        switch await WebChatManager.promptForGatewayProfile(profiles: available, preferredID: nil) {
        case let .profile(profile): return .profile(profile.id)
        case .local: return .local
        case .manage:
            AppNavigationActions.openConnection(tab: .gateways)
            return nil
        case nil:
            self.pendingOpenCommands.removeAll()
            return nil
        }
    }

    private func currentPresentationTask(userGesture: Bool = true) -> Task<Void, Error> {
        if let presentationTask {
            guard userGesture, !presentationTask.userGesture else { return presentationTask.task }
            self.retirePresentation()
        }
        self.presentationGeneration &+= 1
        let generation = self.presentationGeneration
        let presentationTask = Task<Void, Error> { @MainActor [weak self] in
            guard let self else { throw CancellationError() }
            defer {
                if self.presentationGeneration == generation {
                    self.presentationTask = nil
                }
            }
            try await self.showResolvedDashboard(userGesture: userGesture)
        }
        self.presentationTask = (presentationTask, userGesture)
        return presentationTask
    }

    private func retirePresentation() {
        self.presentationGeneration &+= 1
        self.presentationTask?.task.cancel()
        self.presentationTask = nil
    }

    private func presentationIsCurrent(controller originalController: DashboardWindowController?) -> Bool {
        guard !Task.isCancelled, self.mainTarget == .primary else {
            return false
        }
        return originalController.map { self.controller === $0 } ?? (self.controller == nil)
    }

    private func rememberPresentedEndpoint(
        _ endpoint: GatewayConnection.EndpointSnapshot,
        controller: DashboardWindowController)
    {
        let key = ObjectIdentifier(controller)
        self.displayedPrimaryRoutes[key] = (
            endpoint.revision ?? self.displayedPrimaryRoutes[key]?.revision,
            endpoint.routeAuthority)
        self.observeEndpointChanges()
    }

    func handleOnboardingCompletion() {
        self.controller?.handleOnboardingCompletion()
    }

    @discardableResult
    func openOrFocusDashboard(for target: DashboardGatewayTarget) -> Task<Void, Never> {
        self.retireNavigation(for: target)
        let opening = self.openWindow(for: target, reuseExisting: true)
        return Task {
            await opening.value
            if self.observesGatewayChanges, self.automaticGatewayProfileRefreshEnabled {
                await GatewayBrowserSignInCoordinator.shared.checkForRenewal()
            }
        }
    }

    @discardableResult
    func openNewDashboardWindow(for target: DashboardGatewayTarget) -> Task<Void, Never> {
        self.retireNavigation(for: target)
        return self.openWindow(for: target)
    }

    private func updateFrontmostDashboardTarget() {
        self.synchronizeProfileObservations()
        let frontmost = self.frontmostDashboard()
        self.frontmostDashboardTarget = frontmost?.target
        if let window = frontmost?.controller.window { self.lastFrontmostWindow = window }
    }

    /// False when this build has no updater.
    func checkForUpdates() -> Bool {
        guard let updater = self.updater, updater.isAvailable else { return false }
        updater.checkForUpdates(nil)
        return true
    }

    func configure(updater: UpdaterProviding) {
        self.updater = updater
        guard self.automaticGatewayProfileRefreshEnabled else { return }
        Task { await self.refreshGatewaySnapshots() }
    }
}

#if DEBUG
extension DashboardManager {
    func _testSetController(_ controller: DashboardWindowController) {
        self.installMainController(controller)
    }

    func _testController() -> DashboardWindowController? {
        self.controller
    }

    func _testMainTarget() -> DashboardGatewayTarget {
        self.mainTarget
    }

    func _testGatewayRefreshObserverCount() -> Int {
        self.gatewayRefreshObservers.count
    }

    func _testOpenWindow(for target: DashboardGatewayTarget) async {
        await self.openWindow(for: target).value
    }

    func _testHandleControlChannelStateChange(_ state: ControlChannel.ConnectionState) async {
        await self.handleControlChannelStateChange(state)
    }

    func _testWindowTLSParams(for target: DashboardGatewayTarget) async throws -> GatewayTLSParams? {
        try await self.windowConfiguration(for: target).configuration.tlsParams
    }

    func _testAuxiliaryWindows() -> [(target: DashboardGatewayTarget, controller: DashboardWindowController)] {
        self.auxiliaryWindows.values.map { ($0.target, $0.controller) }
    }

    func _testSetMainTarget(_ target: DashboardGatewayTarget) {
        self.mainTarget = target
        if target != .primary, let controller {
            self.displayedPrimaryRoutes[ObjectIdentifier(controller)] = nil
        }
    }
}
#endif
