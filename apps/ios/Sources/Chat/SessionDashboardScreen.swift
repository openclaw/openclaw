import OpenClawChatUI
import OpenClawKit
import SwiftUI

/// Session-scoped dashboard rendered by the gateway Control UI.
struct SessionDashboardScreen: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @State private var documentState = AuthenticatedControlUIDocumentState()
    @State private var showsDesktop = false
    @State private var sharedFile: ChatDownloadedFile?
    @State private var failedAccessBoundaryIdentity: Int?
    let sessionKey: String
    let agentId: String?

    var body: some View {
        let config = self.appModel.activeGatewayConnectConfig
        let storedOperatorToken = AuthenticatedControlUI.storedOperatorToken(config: config)
        let nativeAuthProvider = IOSDashboardNativeGatewayAuthProvider(appModel: self.appModel, config: config)
        let authorization = config?.ingressAuthorization
        let webContentIdentity = AuthenticatedControlUI.webContentIdentity(
            config: config,
            storedOperatorToken: storedOperatorToken,
            authorizationRevision: authorization?.revision)
        let url = Self.dashboardURL(config: config, sessionKey: self.sessionKey, agentId: self.agentId)
        let accessCookieAdmission = AuthenticatedControlUI.dashboardAccessCookieAdmission(
            url: url,
            requiresCookie: authorization?.requiresForegroundSignIn == true,
            cookieForURL: { authorization?.dashboardCookie($0) })
        let authScript: String?
        let authScriptProvider: (@MainActor () async -> String?)?
        if authorization != nil {
            authScript = AuthenticatedControlUI.authUserScript(
                config: config,
                pageURL: url,
                usesNativeNavigationChrome: true)
            authScriptProvider = {
                let credentials = await nativeAuthProvider?.legacyCredentials()
                return AuthenticatedControlUI.authUserScript(
                    config: config,
                    pageURL: url,
                    legacyCredentials: credentials,
                    usesNativeNavigationChrome: true)
            }
        } else {
            authScript = AuthenticatedControlUI.authUserScript(
                config: config,
                pageURL: url,
                storedOperatorToken: storedOperatorToken,
                usesNativeNavigationChrome: true)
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
                    allowedMainFramePathPrefix: Self.dashboardPathPrefix(config: config),
                    onMainFrameNavigationOutsideScope: {
                        self.dismiss()
                    },
                    onDownload: { file in
                        if let file {
                            self.sharedFile = file
                        } else {
                            self.appModel.toasts.post(.failure(String(localized: "Unable to Download File")))
                        }
                    },
                    documentState: self.documentState,
                    accessCookie: accessCookieAdmission.cookie,
                    accessAdmissionIsCurrent: authorization?.isCurrent,
                    accessResponseCheck: authorization?.checkResponse,
                    onAccessCookieBoundaryFailure: { self.failedAccessBoundaryIdentity = webContentIdentity })
                    .ignoresSafeArea(.container, edges: .bottom)
                    .modifier(DashboardDocumentPresentation(state: self.documentState))
                    .id(webContentIdentity)
            } else {
                self.unavailableCard
            }
        }
        .navigationTitle("Dashboard")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(item: self.$sharedFile) { file in
            OpenClawChatFileShareSheet(fileURL: file.url, onCompletion: { _ = file })
        }
        .toolbar {
            OpenClawSheetCloseItem(identifier: "SessionDashboard.Close") { self.dismiss() }
            if self.appModel.isDesktopObserveAvailable {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        self.showsDesktop = true
                    } label: {
                        Image(systemName: "display")
                            .font(OpenClawType.subheadSemiBold)
                    }
                    .accessibilityLabel("Open Desktop")
                    .accessibilityIdentifier("SessionDashboard.Desktop")
                }
            }
        }
        .navigationDestination(isPresented: self.$showsDesktop) {
            ControlUIHubScreen(page: .desktop(source: nil, session: self.sessionKey), usesNativeNavigationChrome: true)
        }
    }

    @ViewBuilder private var unavailableCard: some View {
        if GatewayStatusBuilder.buildChat(appModel: self.appModel) == .connected {
            OpenClawUnavailableView(
                systemImage: "rectangle.grid.2x2",
                title: String(localized: "Couldn’t open this dashboard"),
                message: String(localized: "OpenClaw on your computer didn’t allow this."),
                primary: .init(
                    title: String(localized: "Try Again"),
                    accessibilityIdentifier: "SessionDashboard.TryAgain",
                    perform: { self.failedAccessBoundaryIdentity = nil }))
        } else {
            GatewayUnavailableView(
                systemImage: "rectangle.grid.2x2",
                purpose: String(localized: "Session dashboards show what your agent is working on."),
                reload: { self.failedAccessBoundaryIdentity = nil })
        }
    }

    /// Converts the active gateway WebSocket endpoint into the shell-free
    /// dashboard focus route. Credentials stay in the startup script.
    static func dashboardURL(
        config: GatewayConnectConfig?,
        sessionKey: String,
        agentId: String? = nil) -> URL?
    {
        let normalizedSessionKey = sessionKey.trimmingCharacters(in: .whitespacesAndNewlines)
        if ["main", "global"].contains(normalizedSessionKey.lowercased()) {
            let normalizedAgentId = agentId?
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .lowercased() ?? ""
            guard !normalizedAgentId.isEmpty,
                  let encodedAgent = Self.encodedRouteSegment(normalizedAgentId)
            else { return nil }
            return AuthenticatedControlUI.pageURL(
                config: config,
                path: ["focus", "dashboard", encodedAgent].joined(separator: "/"),
                queryItems: [])
        }

        let parts = normalizedSessionKey
            .split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count >= 3,
              parts[0].lowercased() == "agent",
              parts.dropFirst().allSatisfy({ !$0.isEmpty })
        else { return nil }

        let encodedSegments = parts.dropFirst().map { Self.encodedRouteSegment(String($0)) }
        let routeSegments = encodedSegments.compactMap(\.self)
        guard routeSegments.count == encodedSegments.count,
              let encodedAgent = routeSegments.first
        else { return nil }
        let route = (["focus", "dashboard", encodedAgent, "~key"] + routeSegments.dropFirst())
            .joined(separator: "/")
        return AuthenticatedControlUI.pageURL(
            config: config,
            path: route,
            queryItems: [])
    }

    nonisolated static func encodedRouteSegment(_ value: String) -> String? {
        if value == "." {
            return "~dot"
        }
        if value == ".." {
            return "~dotdot"
        }
        guard let encoded = AuthenticatedControlUI.percentEncodedPathSegment(value) else { return nil }
        var escaped = encoded.replacingOccurrences(of: ".", with: "%2E")
        if escaped.hasPrefix("~") {
            escaped.insert("~", at: escaped.startIndex)
        }
        return escaped
    }

    static func dashboardPathPrefix(config: GatewayConnectConfig?) -> String? {
        AuthenticatedControlUI.pageURL(
            config: config,
            path: "focus/dashboard",
            queryItems: [])?.path
    }
}
