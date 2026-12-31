import OpenClawKit
import SwiftUI

enum ControlUIHubPage {
    case desktop(source: String?, session: String?)
    case terminal

    var title: Text {
        switch self {
        case .desktop: Text("Desktop")
        case .terminal: Text("Terminal")
        }
    }

    var symbol: String {
        switch self {
        case .desktop: "display"
        case .terminal: "terminal"
        }
    }

    /// What the page is for, said before the first connection.
    var purpose: String {
        switch self {
        case .desktop: String(localized: "Desktop shows the computer screen your agent is using.")
        case .terminal: String(localized: "Terminal opens a shell in your agent’s workspace.")
        }
    }

    /// Connected, but the page itself didn't open.
    var failedTitle: String {
        switch self {
        case .desktop: String(localized: "Couldn’t open Desktop")
        case .terminal: String(localized: "Couldn’t open Terminal")
        }
    }

    func url(config: GatewayConnectConfig?) -> URL? {
        guard let path = self.path else { return nil }
        return AuthenticatedControlUI.pageURL(config: config, path: path, queryItems: [])
    }

    @MainActor
    func authUserScript(config: GatewayConnectConfig?, legacyCredentials: [String: String]? = nil) -> String? {
        AuthenticatedControlUI.authUserScript(
            config: config,
            pageURL: self.url(config: config),
            legacyCredentials: legacyCredentials)
    }

    @MainActor
    func authUserScript(config: GatewayConnectConfig?, storedOperatorToken: String?) -> String? {
        AuthenticatedControlUI.authUserScript(
            config: config,
            pageURL: self.url(config: config),
            storedOperatorToken: storedOperatorToken)
    }

    func webContentIdentity(config: GatewayConnectConfig?, storedOperatorToken: String?) -> Int {
        let identity = AuthenticatedControlUI.webContentIdentity(
            config: config,
            storedOperatorToken: storedOperatorToken,
            authorizationRevision: config?.ingressAuthorization?.revision)
        guard case .desktop = self else { return identity }
        var hasher = Hasher()
        hasher.combine(identity)
        hasher.combine(self.path)
        return hasher.finalize()
    }

    private var path: String? {
        switch self {
        case .terminal:
            return "/focus/terminal"
        case let .desktop(source, session):
            for (kind, value) in [("source", source), ("session", session)] {
                let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                guard !trimmed.isEmpty else { continue }
                guard let encoded = AuthenticatedControlUI.percentEncodedPathSegment(trimmed) else { return nil }
                return "/focus/desktop/\(kind)/\(encoded)"
            }
            return "/focus/desktop"
        }
    }
}

/// Authenticated, origin-locked Desktop and Terminal pages share native chrome
/// and the offline fallback; the page owns its route and reload identity.
struct ControlUIHubScreen: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.gatewayPageRecovery) private var recovery
    @State private var failedAccessBoundaryIdentity: Int?
    @State private var documentState = AuthenticatedControlUIDocumentState()
    let page: ControlUIHubPage
    var headerSidebarAction: OpenClawSidebarHeaderAction?
    var usesNativeNavigationChrome = false
    var isPresented = true
    var onReturnToChat: (() -> Void)?

    var body: some View {
        let config = self.appModel.activeGatewayConnectConfig
        let storedOperatorToken = AuthenticatedControlUI.storedOperatorToken(config: config)
        let nativeAuthProvider = IOSDashboardNativeGatewayAuthProvider(appModel: self.appModel, config: config)
        let authorization = config?.ingressAuthorization
        let webContentIdentity = self.page.webContentIdentity(
            config: config, storedOperatorToken: storedOperatorToken)
        let url = self.page.url(config: config)
        let accessCookieAdmission = AuthenticatedControlUI.dashboardAccessCookieAdmission(
            url: url,
            requiresCookie: authorization?.requiresForegroundSignIn == true,
            cookieForURL: { authorization?.dashboardCookie($0) })
        let authScript: String?
        let authScriptProvider: (@MainActor () async -> String?)?
        if authorization != nil {
            authScript = self.page.authUserScript(config: config)
            authScriptProvider = {
                let credentials = await nativeAuthProvider?.legacyCredentials()
                return self.page.authUserScript(config: config, legacyCredentials: credentials)
            }
        } else {
            authScript = self.page.authUserScript(config: config, storedOperatorToken: storedOperatorToken)
            authScriptProvider = nil
        }
        return ZStack {
            OpenClawProBackground()
            if let url,
               accessCookieAdmission.isAvailable,
               self.failedAccessBoundaryIdentity != webContentIdentity
            {
                AuthenticatedControlUIWebView(
                    url: url,
                    authScript: authScript,
                    tls: config?.tls,
                    authScriptProvider: authScriptProvider,
                    nativeGatewayAuthProvider: nativeAuthProvider,
                    basicProxyCredentialProvider: {
                        AuthenticatedControlUI.basicProxyCredential(config: config)
                    },
                    basicProxyDestination: config?.ingressAuthorization?.basicLogin?.destination,
                    allowedMainFramePathPrefix: self.onReturnToChat == nil ? nil : url.path,
                    onMainFrameNavigationOutsideScope: self.onReturnToChat,
                    isPresented: self.isPresented,
                    documentState: self.documentState,
                    accessCookie: accessCookieAdmission.cookie,
                    accessAdmissionIsCurrent: authorization?.isCurrent,
                    accessResponseCheck: authorization?.checkResponse,
                    onAccessCookieBoundaryFailure: { self.failedAccessBoundaryIdentity = webContentIdentity })
                    // Unrelated SwiftUI updates must not reload a live desktop or shell.
                        .id(webContentIdentity)
                        .ignoresSafeArea(.container, edges: .bottom)
                self.documentRecovery
            } else {
                self.unavailableCard
            }
        }
        .navigationTitle(self.page.title)
        .navigationBarTitleDisplayMode(.inline)
        .modifier(OpenClawSidebarRevealToolbarVisibility(action: self.headerSidebarAction) { isRevealShown in
            self.usesNativeNavigationChrome || isRevealShown ? .visible : .hidden
        })
        .toolbar {
            if let headerSidebarAction {
                OpenClawSidebarToolbarItem(action: headerSidebarAction, placement: .topBarLeading)
            }
        }
    }

    @ViewBuilder
    private var documentRecovery: some View {
        switch self.documentState.phase {
        case .ready:
            EmptyView()
        case .loading:
            OpenClawUnavailableView(
                systemImage: self.page.symbol,
                title: String(localized: "Loading…"),
                message: self.page.purpose,
                isWorking: true)
        case .failed:
            OpenClawUnavailableView(
                systemImage: self.page.symbol,
                title: self.page.failedTitle,
                message: String(localized: "Check your connection, then reload to reconnect."),
                primary: .init(
                    title: String(localized: "Reload"),
                    accessibilityIdentifier: "ControlUIHub.Reload",
                    perform: { self.documentState.reload() }),
                secondary: self.recovery.openConnectionSettings.map {
                    .init(title: String(localized: "Connection Settings"), perform: $0)
                })
                .background { OpenClawProBackground() }
        }
    }

    @ViewBuilder private var unavailableCard: some View {
        if GatewayStatusBuilder.buildChat(appModel: self.appModel) == .connected {
            OpenClawUnavailableView(
                systemImage: self.page.symbol,
                title: self.page.failedTitle,
                message: String(localized: "OpenClaw on your computer didn’t allow this."),
                primary: .init(
                    title: String(localized: "Try Again"),
                    accessibilityIdentifier: "ControlUIHub.TryAgain",
                    perform: { self.failedAccessBoundaryIdentity = nil }),
                secondary: self.recovery.openConnectionSettings.map {
                    .init(title: String(localized: "Connection Settings"), perform: $0)
                })
        } else {
            GatewayUnavailableView(
                systemImage: self.page.symbol,
                purpose: self.page.purpose,
                reload: { self.failedAccessBoundaryIdentity = nil })
        }
    }
}
