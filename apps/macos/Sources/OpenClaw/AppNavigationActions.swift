import AppKit
import OpenClawKit

@MainActor
enum AppNavigationActions {
    private(set) static var presentationGeneration: UInt64 = 0

    static var selectedGatewayTarget: DashboardGatewayTarget? {
        AppStateStore.shared.nativeExperienceEnabled
            ? WebChatManager.shared.frontmostGatewayTarget
            : DashboardManager.shared.frontmostDashboardTarget
    }

    static func openDashboard(userGesture: Bool = true) {
        if AppStateStore.shared.nativeExperienceEnabled {
            self.openGateway(self.selectedGatewayTarget ?? MacGatewaySelectionPreferences.shared.target)
        } else {
            DashboardManager.shared.presentDashboard(userGesture: userGesture)
        }
    }

    static func experienceDidChange(nativeEnabled: Bool) {
        self.presentationGeneration &+= 1
        let target: DashboardGatewayTarget?
        let wasVisible: Bool
        if nativeEnabled {
            target = DashboardManager.shared.frontmostDashboardTarget
            wasVisible = DashboardManager.shared.hasVisibleWindows
            DashboardManager.shared.hideWindows()
        } else {
            target = WebChatManager.shared.frontmostGatewayTarget
            wasVisible = WebChatManager.shared.hasVisibleWindows
            WebChatManager.shared.hideWindows()
        }
        if wasVisible { self.openGateway(target ?? MacGatewaySelectionPreferences.shared.target) }
    }

    @discardableResult
    static func openGateway(_ target: DashboardGatewayTarget, newWindow: Bool = false) -> Task<Void, Never> {
        if AppStateStore.shared.nativeExperienceEnabled {
            return WebChatManager.shared.openGatewayWindow(for: target, newWindow: newWindow)
        }
        return newWindow
            ? DashboardManager.shared.openNewDashboardWindow(for: target)
            : DashboardManager.shared.openOrFocusDashboard(for: target)
    }

    @discardableResult
    static func selectGateway(_ target: DashboardGatewayTarget, in window: NSWindow?) -> Task<Void, Never>? {
        if let source = window?.delegate as? WebChatSwiftUIWindowController {
            return source.gatewaySelection.select?(target)
        }
        if let source = window?.windowController as? DashboardWindowController {
            return DashboardManager.shared.switchTarget(target, in: source)
        }
        return self.openGateway(target)
    }

    static func openPrimaryWebRoute(_ path: String, search: String? = nil) {
        let generation = self.presentationGeneration
        Task {
            guard generation == self.presentationGeneration else { return }
            await DashboardManager.shared.show(atPath: path, search: search, target: .primary) {
                generation == self.presentationGeneration
            }
        }
    }

    static func openSelectedWebRoute(_ path: String, search: String? = nil) {
        let target = self.selectedGatewayTarget ?? MacGatewaySelectionPreferences.shared.target
        Task { await DashboardManager.shared.show(atPath: path, search: search, target: target) }
    }

    /// Gateway-owned onboarding has no native equivalent.
    static func openDashboardOnboarding() {
        self.openPrimaryWebRoute(
            DashboardRouteMap.custodianPagePath,
            search: DashboardRouteMap.custodianOnboardingSearch)
    }

    static func openFirstRunChat() {
        struct Welcome: Decodable {
            let sessionKey: String?
            let agentId: String?
        }
        let state = AppStateStore.shared
        let primary = state.primaryGatewaySnapshot()
        let generation = self.presentationGeneration
        Task {
            let connection = GatewayConnection.shared
            var lease: GatewayConnection.ServerLease?
            let isCurrent: @MainActor () -> Bool = {
                generation == self.presentationGeneration && state.isCurrentPrimaryGateway(primary) &&
                    (lease.map(connection.serverLeaseMatchesCurrentState) ?? true)
            }
            do {
                let source = try await connection.acquireServerLease()
                lease = source
                guard isCurrent() else { return }
                let supportsCards = !state.nativeExperienceEnabled ||
                    !AppDefaults.standard.bool(forKey: nativeConversationForcedKey)
                let localMacCards = supportsCards && source.route.url.host.map(LoopbackHost.isLoopbackHost) == true
                let data = try await connection.request(
                    method: "openclaw.setup.welcome",
                    params: localMacCards ? ["localMacCards": AnyCodable(true)] : [:],
                    ifCurrentServerLease: source)
                let welcome = try JSONDecoder().decode(Welcome.self, from: data)
                guard isCurrent() else { return }
                if let sessionKey = welcome.sessionKey, let agentId = welcome.agentId {
                    self.openChat(sessionKey: sessionKey, agentID: agentId, focusComposer: true)
                } else {
                    self.openChat(focusComposer: true)
                }
            } catch {
                guard isCurrent(), !(error is CancellationError) else { return }
                self.openChat(focusComposer: true)
            }
        }
    }

    /// Native chat focuses its composer on open; `focusComposer` asks the web chat to match.
    static func openChat(
        sessionKey: String? = nil,
        agentID: String? = nil,
        draft: String? = nil,
        focusComposer: Bool = false)
    {
        AppActivation.shared.activate()
        if AppStateStore.shared.nativeExperienceEnabled {
            WebChatManager.shared.show(sessionKey: sessionKey, agentID: agentID, draft: draft)
            return
        }
        let generation = self.presentationGeneration
        let primary = AppStateStore.shared.primaryGatewaySnapshot()
        Task { @MainActor in
            let connection = GatewayConnection.shared
            var lease: GatewayConnection.ServerLease?
            let isCurrent: @MainActor () -> Bool = {
                generation == self.presentationGeneration && AppStateStore.shared.isCurrentPrimaryGateway(primary) &&
                    (lease.map { connection.serverLeaseMatchesCurrentState($0) } ?? true)
            }
            do {
                guard isCurrent() else { return }
                var path = sessionKey.flatMap { WebChatRoute.dashboardPath(sessionKey: $0, agentID: agentID) }
                if path == nil {
                    let sourceLease = try await connection.acquireServerLease()
                    lease = sourceLease
                    guard isCurrent() else { return }
                    let key: String = if let sessionKey {
                        sessionKey
                    } else {
                        try await connection.mainSessionKey(ifCurrentServerLease: sourceLease)
                    }
                    let defaults = await connection.lastSnapshot?.snapshot.sessiondefaults
                    path = WebChatRoute.dashboardPath(
                        sessionKey: key, agentID: agentID ?? (defaults?["defaultAgentId"]?.value as? String))
                }
                guard isCurrent() else { return }
                guard let path else { throw URLError(.badURL) }
                // Endpoint lookup may suspend again. Keep the originating primary
                // and any server-derived defaults fenced through actual draft dispatch.
                await DashboardManager.shared.show(
                    atPath: path,
                    search: WebChatRoute.dashboardSearch(draft: draft, focusComposer: focusComposer),
                    target: .primary,
                    ifCurrent: isCurrent)
            } catch {
                guard isCurrent(), !(error is CancellationError) else { return }
                let alert = NSAlert()
                alert.messageText = "Could Not Open Chat"
                alert.informativeText = "Connect to the Gateway, then select this conversation in OpenClaw."
                AppActivation.shared.presentAlert(alert)
            }
        }
    }

    static func openSettings() {
        self.openSelectedWebRoute(DashboardRouteMap.appearanceSettingsPath)
    }

    static func openConnection(tab: ConnectionTab = .connection) {
        AppActivation.shared.activate()
        ConnectionWindowOpener.shared.open(tab: tab, debugEnabled: AppStateStore.shared.debugPaneEnabled)
    }

    static func openAbout() {
        self.openConnection(tab: .about)
    }
}
