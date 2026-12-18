import AppKit
import Foundation
import OpenClawKit

extension DashboardManager {
    static func websocketURLString(for dashboardURL: URL) -> String {
        guard var components = URLComponents(url: dashboardURL, resolvingAgainstBaseURL: false) else {
            return dashboardURL.absoluteString
        }
        switch components.scheme?.lowercased() {
        case "https":
            components.scheme = "wss"
        default:
            components.scheme = "ws"
        }
        components.queryItems = nil
        components.fragment = nil
        return components.url?.absoluteString ?? dashboardURL.absoluteString
    }

    static func notificationRoute(_ url: URL) -> URL? {
        // Retain only Gateway origin and mount. Authentication is supplied by
        // the current owner when a notification opens its session.
        guard let source = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        var route = URLComponents()
        route.scheme = source.scheme
        route.host = source.host
        route.port = source.port
        route.path = source.path
        return route.url
    }

    func primaryEndpoint(
        mode: AppState.ConnectionMode) async throws -> GatewayConnection.EndpointSnapshot
    {
        #if DEBUG
        if let testPrimaryEndpointProvider {
            return try await testPrimaryEndpointProvider(mode)
        }
        #endif
        if let endpoint = Self.immediateDashboardEndpoint(mode: mode) {
            return endpoint
        }
        // requireEndpoint already refreshes. Await the actor directly so cancellation
        // reaches file resolution and one request does not read the provider twice.
        return try await GatewayEndpointStore.shared.requireEndpoint()
    }

    func profileEndpoint(profileID: String) async throws -> GatewayConnection.EndpointSnapshot {
        #if DEBUG
        if let testProfileEndpointProvider {
            return try await testProfileEndpointProvider(profileID)
        }
        #endif
        return try await MacGatewayProfileStore.shared.dashboardEndpoint(profileID: profileID)
    }

    static func gatewayConnection(for target: DashboardGatewayTarget) async -> GatewayConnection {
        switch target {
        case .primary: GatewayConnection.shared
        case .local: await MacGatewayConnectionFleet.shared.localConnection()
        case let .profile(id): await MacGatewayConnectionFleet.shared.connection(profileID: id)
        }
    }

    func loadGatewayEntries() async throws -> [DashboardGatewayEntry] {
        #if DEBUG
        if let testGatewayEntriesProvider {
            return try await testGatewayEntriesProvider()
        }
        #endif
        return try await DashboardGatewayCatalog.loadEntries()
    }

    static func immediateDashboardEndpoint(
        mode: AppState.ConnectionMode) -> GatewayConnection.EndpointSnapshot?
    {
        let root = OpenClawConfigFile.loadDict()
        let resolution = GatewayRemoteConfig.resolveTransportResolution(root: root)
        // An OpenClaw ID claw resolves through the endpoint store, which owns its tunnel route.
        if mode == .remote,
           resolution.transport == .direct,
           let url = resolution.directURL,
           !MacOpenClawIDOperatorRoute.shared.serves(url)
        {
            return GatewayConnection.EndpointSnapshot(
                config: (
                    url,
                    GatewayRemoteConfig.resolveTokenString(root: root),
                    GatewayRemoteConfig.resolvePasswordString(root: root)),
                tls: GatewayTLSRoute.resolve(
                    url: url,
                    connectionMode: mode,
                    configuredFingerprint: GatewayRemoteConfig.resolveTLSFingerprint(root: root)),
                routeAuthority: nil)
        }

        // Local credentials may require asynchronous file resolution. The endpoint store
        // supplies them through primaryEndpoint, with its routing-generation checks.
        return nil
    }

    /// The card's native update path only makes sense when the app owns the
    /// local gateway and the post-relaunch repair is allowed to run; otherwise
    /// (external CLI, write-disabled launchd, extended-stable pin) the card
    /// must keep the direct gateway `update.run` flow, so no bridge is exposed.
    static func updateBridgeEnabled(mode: AppState.ConnectionMode) -> Bool {
        guard mode == .local else { return false }
        return CLIInstallPrompter.managedRepairGatesOpen(
            launchAgentUsesManagedCLI: CLIInstallPrompter.launchAgentUsesManagedCLI(
                programArguments: GatewayLaunchAgentManager.launchdConfigSnapshot()?.programArguments ?? []),
            gatewayUpdateChannel: OpenClawConfigFile.gatewayUpdateChannel(),
            installPolicy: CLIInstallPolicy.storedPolicy(),
            launchAgentWriteDisabled: GatewayLaunchAgentManager.isLaunchAgentWriteDisabled())
    }

    func presentGatewayError(title: String, message: String, over window: NSWindow? = nil) {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: String(localized: "OK"))
        self.alertPresenter.present(alert, over: window ?? self.frontmostDashboard()?.controller.window)
    }

    /// An ended OpenClaw ID sign-in offers Sign In, then runs `retry` once it succeeds.
    func presentGatewayError(
        _ error: Error,
        title: String,
        over window: NSWindow? = nil,
        retry: (@MainActor () -> Void)? = nil)
    {
        guard let issue = MacOpenClawIDConnectionIssue.current(error) else {
            self.presentGatewayError(title: title, message: error.localizedDescription, over: window)
            return
        }
        guard issue.offersSignIn else {
            self.presentGatewayError(title: title, message: issue.message, over: window)
            return
        }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = title
        alert.informativeText = issue.message
        alert.addButton(withTitle: String(localized: "Sign In…"))
        alert.addButton(withTitle: String(localized: "Cancel"))
        let host = window ?? self.frontmostDashboard()?.controller.window
        self.alertPresenter.present(alert, over: host) { [weak self] response in
            guard response == .alertFirstButtonReturn else { return }
            Task { @MainActor [weak self] in
                do {
                    try await MacOpenClawIDDeviceStore.shared.signInAgain()
                    retry?()
                } catch {
                    guard let message = MacOpenClawIDConnectionIssue.signInFailure(error) else { return }
                    self?.presentGatewayError(
                        title: String(localized: "Couldn’t Sign In"),
                        message: message,
                        over: host)
                }
            }
        }
    }

    func immediateWindowConfiguration()
        -> (configuration: WindowConfiguration, endpoint: GatewayConnection.EndpointSnapshot)?
    {
        let mode = AppStateStore.shared.connectionMode
        guard mode == .local,
              let endpoint = Self.immediateDashboardEndpoint(mode: mode),
              let url = try? GatewayEndpointStore.dashboardURL(
                  for: (url: endpoint.config.url, token: nil, password: nil),
                  mode: mode)
        else { return nil }
        // Hidden preload may create a credential-free document. Visible fast
        // presentation requires hasAcceptedNativeBinding; fresh presentation
        // waits for native hello in dashboardConfiguration instead.
        let auth = self.immediateResolvedDashboardAuth(url: url, endpoint: endpoint) ?? .nativeDevice(
            gatewayUrl: Self.websocketURLString(for: url),
            token: endpoint.config.token,
            password: endpoint.config.password?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty)
        guard auth.hasCredential || auth.hasAcceptedNativeBinding else { return nil }
        return (WindowConfiguration(
            url: url,
            auth: auth,
            tlsParams: endpoint.tls?.params,
            mode: mode,
            displayName: "OpenClaw",
            legacyNativeCredentials: self.currentNativeStartupCredentials,
            nativeAuthProvider: self.nativeAuthProvider(target: .primary, endpoint: endpoint)), endpoint)
    }

    func navigateBack() {
        guard let controller = frontmostDashboard()?.controller,
              controller.window?.isKeyWindow == true else { return }
        controller.navigateBack()
    }

    func reloadDashboard() {
        guard let controller = frontmostDashboard()?.controller,
              controller.window?.isKeyWindow == true else { return }
        controller.reloadDashboard()
    }

    func navigateForward() {
        guard let controller = frontmostDashboard()?.controller,
              controller.window?.isKeyWindow == true else { return }
        controller.navigateForward()
    }

    func confirmSetPrimary(_ target: DashboardGatewayTarget) {
        self.presentSetPrimaryConfirmation(target, source: nil)
    }

    func frontmostDashboard()
        -> (target: DashboardGatewayTarget, controller: DashboardWindowController)?
    {
        let controllers = self.dashboardControllers().filter(\.controller.isWindowOpen)
        guard !controllers.isEmpty else { return nil }
        if let key = controllers.first(where: { $0.controller.window?.isKeyWindow == true }) {
            return key
        }
        for window in NSApp.orderedWindows {
            if let match = controllers.first(where: { $0.controller.window === window }) {
                return match
            }
        }
        return controllers.last
    }

    func presentSetPrimaryConfirmation(
        _ target: DashboardGatewayTarget,
        source: DashboardWindowController?)
    {
        if target == .local {
            self.presentGatewayError(
                DashboardPrimaryGatewayError.notPromotable,
                title: String(localized: "Could Not Set Primary Gateway"),
                over: source?.window)
            return
        }
        guard case let .profile(profileID) = target,
              let entry = gatewayEntries.first(where: { $0.id == target.bridgeID }),
              entry.canPromote
        else {
            return
        }
        let alert = DashboardWindowController.makeSetPrimaryAlert(gatewayName: entry.name)
        let apply: (NSApplication.ModalResponse) -> Void = { [weak self, weak source] response in
            guard response == .alertFirstButtonReturn, let self else { return }
            Task { @MainActor in
                do {
                    try await DashboardPrimaryGatewayAdapter(state: AppStateStore.shared).apply(profileID: profileID)
                    self.recordSelection(.primary)
                    if let source, self.target(for: source) != nil {
                        await self.switchTarget(.primary, in: source)?.value
                    } else {
                        await self.refreshGatewaySnapshots()
                    }
                } catch {
                    self.presentGatewayError(
                        error,
                        title: String(localized: "Could Not Set Primary Gateway"),
                        over: source?.window)
                }
            }
        }
        self.alertPresenter.present(
            alert,
            over: source?.window ?? self.frontmostDashboard()?.controller.window,
            completion: apply)
    }

    func handleGatewayRequest(_ request: DashboardGatewaysRequest, from source: DashboardWindowController) {
        // Retained WebViews may still emit callbacks after their window closes or document is replaced.
        guard self.target(for: source) != nil, source.isWindowOpen else { return }
        switch request {
        case let .select(target):
            self.switchTarget(target, in: source)
        case let .openWindow(target):
            self.openNewDashboardWindow(for: target)
        case let .setPrimary(target):
            guard self.target(for: source) == target else { return }
            self.presentSetPrimaryConfirmation(target, source: source)
        case let .reconnect(target):
            guard self.target(for: source) == target else { return }
            source.reconnectGateway(target)
        case let .reconnectCancel(target):
            guard self.target(for: source) == target else { return }
            source.cancelGatewayReconnect(target)
        case let .reconnectBrowser(target, attempt):
            guard self.target(for: source) == target else { return }
            source.openGatewaySignInBrowser(target, attempt: attempt)
        case .openSettings:
            AppNavigationActions.openConnection(tab: .gateways)
        }
    }

    func handleGatewaySetup(_ link: GatewayConnectDeepLink) async {
        AppActivation.shared.activate()
        let coordinator = DashboardGatewaySetupCoordinator(
            adapter: DashboardPrimaryGatewayAdapter(state: AppStateStore.shared),
            confirm: { title, message in
                let alert = DashboardWindowController.makeGatewaySetupAlert(title: title, message: message)
                return await AppActivation.shared.response(to: alert) == .alertFirstButtonReturn
            },
            presentError: { [weak self] title, message in
                self?.presentGatewayError(title: title, message: message)
            },
            openConnectionSettings: {
                AppNavigationActions.openConnection()
            })
        await coordinator.handle(link)
    }
}
