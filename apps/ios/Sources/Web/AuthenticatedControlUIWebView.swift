import Foundation
import Observation
import OpenClawChatUI
import OpenClawKit
import SwiftUI
import WebKit

/// URL, credential, and WebView plumbing shared by authenticated Control UI pages.
enum AuthenticatedControlUI {
    struct DashboardAccessCookieAdmission {
        let isAvailable: Bool
        let cookie: HTTPCookie?
    }

    struct StoredOperatorAuthorization {
        let identity: DeviceIdentity
        let entry: DeviceAuthEntry
    }

    private static let queryComponentAllowed = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
    private static let pathSegmentAllowed = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~!'()*")

    @MainActor
    static func dashboardAccessCookieAdmission(
        url: URL?,
        requiresCookie: Bool,
        cookieForURL: @MainActor (URL) -> HTTPCookie?) -> DashboardAccessCookieAdmission
    {
        guard requiresCookie else {
            return DashboardAccessCookieAdmission(isAvailable: true, cookie: nil)
        }
        guard let url, let cookie = cookieForURL(url) else {
            return DashboardAccessCookieAdmission(isAvailable: false, cookie: nil)
        }
        return DashboardAccessCookieAdmission(isAvailable: true, cookie: cookie)
    }

    static func pageURL(
        config: GatewayConnectConfig?,
        path: String,
        queryItems: [URLQueryItem]) -> URL?
    {
        guard let config,
              var components = URLComponents(url: config.url, resolvingAgainstBaseURL: false)
        else {
            return nil
        }
        switch components.scheme?.lowercased() {
        case "wss", "https":
            components.scheme = "https"
        default:
            components.scheme = "http"
        }
        // Discovered and host:port routes carry no mount; the Gateway advertises it in hello-ok.
        let urlPath = components.percentEncodedPath
        let basePath = urlPath.isEmpty || urlPath == "/"
            ? config.controlUiBasePath?.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? urlPath
            : urlPath
        components.percentEncodedPath = self.pagePath(basePath: basePath, path: path)
        components.fragment = nil
        let encodedItems = queryItems.compactMap { item -> String? in
            guard let name = Self.percentEncodedQueryComponent(item.name) else { return nil }
            guard let value = item.value else { return name }
            guard let encodedValue = Self.percentEncodedQueryComponent(value) else { return nil }
            return "\(name)=\(encodedValue)"
        }
        guard encodedItems.count == queryItems.count else { return nil }
        components.percentEncodedQuery = encodedItems.isEmpty
            ? nil
            : encodedItems.joined(separator: "&")
        return components.url
    }

    static func percentEncodedPathSegment(_ value: String) -> String? {
        value.addingPercentEncoding(withAllowedCharacters: self.pathSegmentAllowed)
    }

    /// Origin-gated document-start script for the Control UI native-auth contract.
    @MainActor
    static func authUserScript(
        config: GatewayConnectConfig?,
        pageURL: URL?,
        legacyCredentials: [String: String]? = nil,
        usesNativeNavigationChrome: Bool = false) -> String?
    {
        guard let config, let pageURL else { return nil }
        var payload: [String: Any] = [
            "gatewayUrl": config.url.absoluteString,
            "nativeConnectAuth": true,
        ]
        if let token = legacyCredentials?["token"]?.trimmingCharacters(in: .whitespacesAndNewlines), !token.isEmpty {
            payload["token"] = token
        }
        if let password = legacyCredentials?["password"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !password.isEmpty
        {
            payload["password"] = password
        }
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8)
        else {
            return nil
        }
        let allowedOrigin = Self.jsStringLiteral(Self.originString(for: pageURL))
        return """
        (() => {
          try {
            if (location.origin !== \(allowedOrigin)) return;
            if (\(usesNativeNavigationChrome)) {
              Object.defineProperty(window, "__OPENCLAW_NATIVE_WEB_CHROME__", {
                value: true,
                configurable: true,
              });
            }
            Object.defineProperty(window, "__OPENCLAW_NATIVE_CONTROL_AUTH__", {
              value: \(json),
              configurable: true,
            });
          } catch {}
        })();
        """
    }

    /// Configured credentials are exposed only on the non-Access native Control UI path.
    @MainActor
    static func authUserScript(
        config: GatewayConnectConfig?,
        pageURL: URL?,
        storedOperatorToken: String?,
        usesNativeNavigationChrome: Bool = false) -> String?
    {
        guard let config, let pageURL else { return nil }
        var payload: [String: Any] = ["gatewayUrl": config.url.absoluteString]
        let credentials = config.operatorCredentials
        let token = credentials.token?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let password = credentials.password?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let storedToken = storedOperatorToken?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let usesNativeConnectAuth = Self.storedOperatorAuthorization(
            config: config,
            expectedToken: storedToken) != nil
        if usesNativeConnectAuth { payload["nativeConnectAuth"] = true }
        if !token.isEmpty { payload["token"] = token }
        if !password.isEmpty { payload["password"] = password }
        guard usesNativeConnectAuth || payload["token"] != nil || payload["password"] != nil,
              let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8)
        else { return nil }
        let allowedOrigin = Self.jsStringLiteral(Self.originString(for: pageURL))
        return """
        (() => {
          try {
            if (location.origin !== \(allowedOrigin)) return;
            if (\(usesNativeNavigationChrome)) {
              Object.defineProperty(window, "__OPENCLAW_NATIVE_WEB_CHROME__", {
                value: true,
                configurable: true,
              });
            }
            Object.defineProperty(window, "__OPENCLAW_NATIVE_CONTROL_AUTH__", {
              value: \(json),
              configurable: true,
            });
          } catch {}
        })();
        """
    }

    /// Basic proxy credentials stay native and are reread from their existing owner for each challenge.
    static func basicProxyCredential(config: GatewayConnectConfig?) -> URLCredential? {
        guard let config,
              config.ingressAuthorization?.requiresForegroundSignIn != true,
              ["wss", "https"].contains(config.url.scheme?.lowercased() ?? "")
        else { return nil }
        if config.ingressAuthorization?.basicLogin != nil {
            guard let login = GatewaySettingsStore.loadGatewayBasicProxyLogin(
                gatewayStableID: config.effectiveStableID),
                login.contains(config.url), let password = login.password
            else { return nil }
            return URLCredential(user: login.username, password: password, persistence: .none)
        }
        let authorizations = GatewaySettingsStore.loadGatewayCustomHeaders(gatewayStableID: config.effectiveStableID)
            .filter { $0.key.caseInsensitiveCompare("Authorization") == .orderedSame }.map(\.value)
        guard authorizations.count == 1,
              let credential = GatewayBasicProxyLogin.decodeHeader(authorizations[0])
        else { return nil }
        return URLCredential(user: credential.username, password: credential.password, persistence: .none)
    }

    @MainActor
    static func storedOperatorToken(config: GatewayConnectConfig?) -> String? {
        self.storedOperatorAuthorization(config: config)?.entry.token
    }

    static func webContentIdentity(
        config: GatewayConnectConfig?,
        storedOperatorToken: String?,
        authorizationRevision: UInt64? = nil) -> Int
    {
        var hasher = Hasher()
        hasher.combine(config?.controlUIInputs)
        hasher.combine(storedOperatorToken?.trimmingCharacters(in: .whitespacesAndNewlines))
        hasher.combine(authorizationRevision)
        return hasher.finalize()
    }

    private static func percentEncodedQueryComponent(_ value: String) -> String? {
        value.addingPercentEncoding(withAllowedCharacters: self.queryComponentAllowed)
    }

    private static func originString(for url: URL) -> String {
        GatewayTLSAuthority(url: url)?.serialized ?? ""
    }

    private static func jsStringLiteral(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [value]),
              let raw = String(data: data, encoding: .utf8),
              raw.hasPrefix("["),
              raw.hasSuffix("]")
        else {
            return "\"\""
        }
        return String(raw.dropFirst().dropLast())
    }

    @MainActor
    static func storedOperatorAuthorization(
        config: GatewayConnectConfig?,
        expectedToken: String? = nil) -> StoredOperatorAuthorization?
    {
        guard let config else { return nil }
        if let authorization = config.ingressAuthorization, !authorization.isCurrent() {
            return nil
        }
        // Endpoint handoffs may explicitly suppress device-token reuse; every auth surface
        // must honor that boundary or a stale token can override the supplied password.
        guard config.nodeOptions.includeDeviceIdentity,
              config.nodeOptions.allowStoredDeviceAuth
        else { return nil }
        let profile = config.nodeOptions.deviceIdentityProfile
        let gatewayID = config.nodeOptions.deviceAuthGatewayID ?? config.effectiveStableID
        let bindingStore = GatewayAccessDeviceAuthBindingStore.shared
        guard let stored = bindingStore.storedDeviceAuth(
            role: "operator",
            gatewayID: gatewayID,
            profile: profile),
            bindingStore.allowsStoredDeviceAuth(
                entry: stored,
                principal: config.ingressAuthorization?.principal,
                gatewayID: gatewayID,
                role: "operator",
                profile: profile,
                fallbackAllowed: true),
            let identity = DeviceIdentityStore.loadOrCreatePersisted(profile: profile),
            identity.deviceId == stored.deviceID
        else { return nil }
        let entry = stored.entry
        if let expectedToken,
           entry.token.trimmingCharacters(in: .whitespacesAndNewlines) != expectedToken
        {
            return nil
        }
        return StoredOperatorAuthorization(identity: identity, entry: entry)
    }

    private static func pagePath(basePath rawPath: String, path: String) -> String {
        let withLeadingSlash = rawPath.isEmpty || rawPath.hasPrefix("/") ? rawPath : "/" + rawPath
        let basePath = withLeadingSlash.isEmpty || withLeadingSlash == "/"
            ? "/"
            : withLeadingSlash.hasSuffix("/") ? withLeadingSlash : withLeadingSlash + "/"
        let relativePath = path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return relativePath.isEmpty ? basePath : basePath + relativePath
    }
}

/// WebKit cookies ignore ports. Match the macOS Dashboard's resource-layer rule
/// before the Access cookie is installed, so another port cannot receive it.
enum AuthenticatedControlUIAccessCookieBoundary {
    static func rules(for url: URL, restrictToMount: Bool = false) -> String? {
        guard let authority = GatewayTLSAuthority(url: url),
              authority.scheme == "https",
              let host = url.host
        else { return nil }
        let escapedHost = NSRegularExpression.escapedPattern(for: host)
        let port = authority.port == 443 ? "(:443)?" : ":\(authority.port)"
        let path = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath ?? "/"
        let mount = path.hasSuffix("/") ? String(path.dropLast()) : path
        // WebKit's content-rule regular expressions do not support alternation.
        let pathFilters = restrictToMount && !mount.isEmpty
            ? ["/", "\\?", "$"].map { NSRegularExpression.escapedPattern(for: mount) + $0 } : ["/"]
        var rules: [[String: Any]] = [
            ["trigger": ["url-filter": ".*"], "action": ["type": restrictToMount ? "block" : "block-cookies"]],
        ] + ["https", "wss"].flatMap { scheme in
            pathFilters.map { pathFilter in
                [
                    "trigger": [
                        "url-filter": "^\(scheme)://\(escapedHost)\(port)\(pathFilter)",
                        "url-filter-is-case-sensitive": restrictToMount,
                    ],
                    "action": ["type": "ignore-previous-rules"],
                ]
            }
        }
        if restrictToMount {
            // Match the native request owner's rejection of ambiguous, decoded paths.
            rules += ["%2e", "%2f", "%5c", "%25", "%00", "%0a", "%0d", "//"].map { unsafe in
                [
                    "trigger": ["url-filter": "^[a-z]+://[^/]+/[^?]*" + unsafe],
                    "action": ["type": "block"],
                ]
            }
        }
        guard let data = try? JSONSerialization.data(withJSONObject: rules) else { return nil }
        return String(data: data, encoding: .utf8)
    }
}

@MainActor
enum AuthenticatedControlUIAccessCookieInstaller {
    typealias Admission = @MainActor @Sendable () -> Bool
    typealias Completion = @MainActor @Sendable () -> Void
    typealias CookieWriter = @MainActor @Sendable (HTTPCookie, @escaping Completion) -> Void
    typealias CookieRemover = @MainActor @Sendable (HTTPCookie) -> Void
    typealias Loader = @MainActor @Sendable () -> Void

    static func install(
        cookie: HTTPCookie,
        isCurrent: @escaping Admission,
        setCookie: @escaping CookieWriter,
        deleteCookie: @escaping CookieRemover,
        load: @escaping Loader)
    {
        guard self.isUsable(cookie, isCurrent: isCurrent) else {
            deleteCookie(cookie)
            return
        }
        setCookie(cookie) {
            guard self.isUsable(cookie, isCurrent: isCurrent) else {
                deleteCookie(cookie)
                return
            }
            load()
        }
    }

    private static func isUsable(_ cookie: HTTPCookie, isCurrent: Admission) -> Bool {
        cookie.isSecure && cookie.isHTTPOnly &&
            cookie.expiresDate.map { $0 > Date() } == true &&
            isCurrent()
    }
}

@MainActor
enum AuthenticatedControlUIWebViewNavigationDecision: Equatable {
    case allow
    case cancel
    case cancelAndExitScope
}

@MainActor
@Observable
final class DashboardEmbedCompatibility {
    enum LoadError: Equatable {
        case http(Int)
        case navigation
    }

    private var documentID: UUID?
    private var receivedStatus = false
    private var supportsNativeSignIn = false
    private var hasEmbedMarker = false
    private var deadlineReached = false
    @ObservationIgnored private var deadlineTask: Task<Void, Never>?
    @ObservationIgnored private var markerTask: Task<Void, Never>?
    @ObservationIgnored private weak var loadedWebView: WKWebView?
    fileprivate(set) var loadError: LoadError?

    var needsGatewayUpgrade: Bool {
        self.deadlineReached && !(self.receivedStatus && self.hasEmbedMarker)
    }

    var needsNativeSignInUpgrade: Bool {
        self.deadlineReached && !self.supportsNativeSignIn
    }

    func didFailAccessNavigation(_ error: (any Error)? = nil) {
        guard self.documentID == nil, self.loadError == nil, (error as? URLError)?.code != .cancelled else { return }
        self.loadError = .navigation
    }

    func reload() {
        self.loadError = nil
    }

    func beginDocument(nativeAuth: ControlUINativeGatewayAuthHandler) -> UUID {
        self.cancelChecks()
        let id = UUID()
        self.documentID = id
        self.receivedStatus = false
        self.supportsNativeSignIn = false
        nativeAuth.onNativeSignInSupport = { [weak self] in
            guard let self, self.documentID == id else { return }
            self.supportsNativeSignIn = true
        }
        self.hasEmbedMarker = false
        self.deadlineReached = false
        return id
    }

    func didReceiveStatusRequest() {
        guard self.documentID != nil else { return }
        self.receivedStatus = true
        if let loadedWebView {
            self.probeEmbedMarker(in: loadedWebView)
        }
    }

    func didFinishLoading(documentID: UUID, in webView: WKWebView) {
        guard self.documentID == documentID else { return }
        self.loadedWebView = webView
        self.probeEmbedMarker(in: webView)
        self.deadlineTask?.cancel()
        self.deadlineTask = Task { [weak self, weak webView] in
            do {
                try await Task.sleep(for: .seconds(5))
            } catch {
                return
            }
            guard !Task.isCancelled, let self else { return }
            // A stalled web process must not prevent the native upgrade guidance from appearing.
            self.deadlineReached = true
            if let webView {
                self.probeEmbedMarker(in: webView)
            }
        }
    }

    func retireDocument(_ documentID: UUID) {
        guard self.documentID == documentID else { return }
        self.cancelChecks()
        self.documentID = nil
        self.receivedStatus = false
        self.hasEmbedMarker = false
        self.deadlineReached = false
    }

    private func probeEmbedMarker(in webView: WKWebView) {
        self.markerTask?.cancel()
        self.markerTask = Task { [weak self, weak webView] in
            guard let webView else { return }
            let marker = try? await webView.evaluateJavaScript(
                "document.querySelector('.openclaw-native-embed') !== null")
            guard !Task.isCancelled, let self else { return }
            self.hasEmbedMarker = marker as? Bool == true
        }
    }

    private func cancelChecks() {
        self.deadlineTask?.cancel()
        self.deadlineTask = nil
        self.markerTask?.cancel()
        self.markerTask = nil
        self.loadedWebView = nil
    }
}

@MainActor
final class AuthenticatedControlUIWebViewCoordinator: NSObject, WKNavigationDelegate, WKDownloadDelegate {
    let deviceSettingsBridge: IOSDeviceSettingsBridge?
    let nativeAuth: ControlUINativeGatewayAuthHandler
    private let embedCompatibility: DashboardEmbedCompatibility?
    fileprivate let documentState: AuthenticatedControlUIDocumentState?
    private var reloadID: Int
    private var compatibilityDocumentID: UUID?
    private let url: URL
    private var authScript: String?
    private let authScriptProvider: (@MainActor () async -> String?)?
    private let usesNativeEmbed: Bool
    private let expectedOrigin: GatewayTLSAuthority?
    private let allowedMainFramePathPrefix: String?
    private let onMainFrameNavigationOutsideScope: (() -> Void)?
    private let onDownload: ((ChatDownloadedFile?) -> Void)?
    private var downloads: [WKDownload: ChatDownloadedFile] = [:]
    private let tls: GatewayTLSParams?
    private let accessCookie: HTTPCookie?
    private let accessAdmissionIsCurrent: AuthenticatedControlUIAccessCookieInstaller.Admission?
    private let accessResponseCheck: (@Sendable (HTTPURLResponse) async throws -> Void)?
    private let onAccessCookieBoundaryFailure: (@MainActor () -> Void)?
    private let basicProxyCredentialProvider: (() -> URLCredential?)?
    private let basicProxyDestination: URL?
    private var hasExitedNavigationScope = false
    private var hasRetiredAccess = false
    private var activeNavigation: WKNavigation?

    init(
        url: URL,
        tls: GatewayTLSParams?,
        basicProxyCredentialProvider: (() -> URLCredential?)? = nil,
        basicProxyDestination: URL? = nil,
        allowedMainFramePathPrefix: String? = nil,
        onMainFrameNavigationOutsideScope: (() -> Void)? = nil,
        onDownload: ((ChatDownloadedFile?) -> Void)? = nil,
        authScript: String? = nil,
        authScriptProvider: (@MainActor () async -> String?)? = nil,
        nativeGatewayAuthProvider: IOSDashboardNativeGatewayAuthProvider? = nil,
        deviceSettingsBridge: IOSDeviceSettingsBridge? = nil,
        usesNativeEmbed: Bool = false,
        embedCompatibility: DashboardEmbedCompatibility? = nil,
        documentState: AuthenticatedControlUIDocumentState? = nil,
        accessCookie: HTTPCookie? = nil,
        accessAdmissionIsCurrent: AuthenticatedControlUIAccessCookieInstaller.Admission? = nil,
        accessResponseCheck: (@Sendable (HTTPURLResponse) async throws -> Void)? = nil,
        onAccessCookieBoundaryFailure: (@MainActor () -> Void)? = nil)
    {
        self.url = url
        self.authScript = authScript
        self.authScriptProvider = authScriptProvider
        self.nativeAuth = ControlUINativeGatewayAuthHandler(
            url: url,
            allowedMainFramePathPrefix: allowedMainFramePathPrefix,
            provider: nativeGatewayAuthProvider,
            accessAdmissionIsCurrent: accessAdmissionIsCurrent)
        self.deviceSettingsBridge = deviceSettingsBridge
        self.usesNativeEmbed = usesNativeEmbed
        self.embedCompatibility = embedCompatibility
        self.documentState = documentState
        self.reloadID = documentState?.reloadID ?? 0
        self.expectedOrigin = GatewayTLSAuthority(url: url)
        self.allowedMainFramePathPrefix = allowedMainFramePathPrefix.map(Self.normalizedPath)
        self.onMainFrameNavigationOutsideScope = onMainFrameNavigationOutsideScope
        self.onDownload = onDownload
        self.tls = tls
        self.accessCookie = accessCookie
        self.accessAdmissionIsCurrent = accessAdmissionIsCurrent
        self.accessResponseCheck = accessResponseCheck
        self.onAccessCookieBoundaryFailure = onAccessCookieBoundaryFailure
        self.basicProxyCredentialProvider = basicProxyCredentialProvider
        self.basicProxyDestination = basicProxyDestination
    }

    func isAccessAdmissionCurrent() -> Bool {
        if self.basicProxyDestination != nil {
            return !self.hasRetiredAccess && self.accessAdmissionIsCurrent?() == true
        }
        guard let accessCookie = self.accessCookie else { return true }
        return !self.hasRetiredAccess &&
            accessCookie.isSecure &&
            accessCookie.isHTTPOnly &&
            accessCookie.expiresDate.map { $0 > Date() } == true &&
            self.accessAdmissionIsCurrent?() == true
    }

    func retireAccess(in webView: WKWebView) {
        guard self.accessCookie != nil || self.basicProxyDestination != nil, !self.hasRetiredAccess else { return }
        self.hasRetiredAccess = true
        self.nativeAuth.document.retire()
        self.nativeAuth.webView = nil
        self.activeNavigation = nil
        self.documentState?.cancel(in: webView)
        self.retireEmbedCompatibility()
        webView.navigationDelegate = nil
        webView.stopLoading()
        webView.loadHTMLString("", baseURL: nil)
        webView.configuration.websiteDataStore.removeData(
            ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(),
            modifiedSince: .distantPast,
            completionHandler: {})
    }

    func failAccessCookieBoundary(in webView: WKWebView) {
        guard self.accessCookie != nil || self.basicProxyDestination != nil else { return }
        let shouldReportFailure = self.isAccessAdmissionCurrent()
        self.retireAccess(in: webView)
        if shouldReportFailure { self.onAccessCookieBoundaryFailure?() }
    }

    func installUserScripts(in controller: WKUserContentController, preparedSettingsBody: String? = nil) {
        controller.removeAllUserScripts()
        let embedScript = self.usesNativeEmbed ? Self.embedScript(url: self.url) : nil
        let settingsScript = self.deviceSettingsBridge?.seedScript(for: self.url, preparedBody: preparedSettingsBody)
        for script in [self.authScript, embedScript, settingsScript] {
            guard let script else { continue }
            controller.addUserScript(WKUserScript(
                source: script,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true))
        }
    }

    func prepareInitialLoad() async -> Bool {
        guard self.isAccessAdmissionCurrent() else { return false }
        if let authScriptProvider {
            self.authScript = await authScriptProvider()
            guard self.isAccessAdmissionCurrent() else { return false }
            // The released Dashboard reads startup auth during document start.
            // Replace this script before loading; never patch credentials afterward.
            if let webView = self.nativeAuthWebView {
                self.installUserScripts(in: webView.configuration.userContentController)
            }
        }
        return self.isAccessAdmissionCurrent()
    }

    private weak var nativeAuthWebView: WKWebView?

    func attachNativeAuthDocument(to webView: WKWebView) {
        self.nativeAuthWebView = webView
        self.nativeAuth.webView = webView
    }

    func setPresented(_ presented: Bool, in webView: WKWebView) {
        guard webView.isHidden == presented else { return }
        webView.isHidden = !presented
        webView.setAllMediaPlaybackSuspended(!presented, completionHandler: nil)
        if presented { self.hasExitedNavigationScope = false }
    }

    func reloadIfRequested(in webView: WKWebView) {
        guard let documentState, self.reloadID != documentState.reloadID else { return }
        self.reloadID = documentState.reloadID
        Task { @MainActor [weak self, weak webView] in
            guard let self, let webView, await self.prepareInitialLoad(),
                  self.nativeAuth.webView === webView
            else { return }
            _ = webView.load(URLRequest(url: self.url, cachePolicy: .reloadIgnoringLocalCacheData))
        }
    }

    static func embedScript(url: URL, isPad: Bool = UIDevice.current.userInterfaceIdiom == .pad) -> String? {
        let formFactor = isPad ? "pad" : "phone"
        return IOSDeviceSettingsBridge.originGatedScript(
            """
            window.__OPENCLAW_NATIVE_EMBED__ = { platform: 'ios', formFactor: '\(formFactor)' };
            window.addEventListener('openclaw:native-gateway-auth-ready', () => {
              window.webkit.messageHandlers.OpenClawNativeGatewayAuth.postMessage('ready').catch(() => {});
            }, { once: true });
            """, url: url)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        self.activeNavigation = navigation
        self.documentState?.begin(in: webView)
        self.deviceSettingsBridge?.willNavigate(in: webView)
        self.nativeAuth.document.startNavigation()
        self.installUserScripts(in: webView.configuration.userContentController)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        guard self.activeNavigation === navigation else { return }
        // WebKit retains the previous committed page when a provisional navigation fails.
        self.compatibilityDocumentID = self.embedCompatibility?.beginDocument(nativeAuth: self.nativeAuth)
        self.deviceSettingsBridge?.didCommitDocument(in: webView)
        self.nativeAuth.document.commitNavigation()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard self.activeNavigation === navigation else { return }
        self.documentState?.didFinishLoading(in: webView)
        guard let compatibilityDocumentID else { return }
        self.embedCompatibility?.didFinishLoading(documentID: compatibilityDocumentID, in: webView)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        guard self.activeNavigation === navigation else { return }
        self.activeNavigation = nil
        self.retireFailedDocument(in: webView, error: error)
    }

    func webView(
        _ webView: WKWebView,
        didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: any Error)
    {
        guard self.activeNavigation === navigation else { return }
        self.activeNavigation = nil
        self.documentState?.fail(error.localizedDescription)
        if self.accessCookie != nil { self.embedCompatibility?.didFailAccessNavigation(error) }
        self.deviceSettingsBridge?.didFailProvisionalNavigation(in: webView)
        self.nativeAuth.document.failProvisionalNavigation()
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        self.activeNavigation = nil
        self.retireFailedDocument(in: webView)
    }

    private func retireFailedDocument(in webView: WKWebView, error: (any Error)? = nil) {
        self.documentState?.fail(error?.localizedDescription)
        self.retireEmbedCompatibility()
        if self.accessCookie != nil { self.embedCompatibility?.didFailAccessNavigation(error) }
        self.deviceSettingsBridge?.retireDocument(in: webView)
        self.nativeAuth.document.retire()
    }

    func retireEmbedCompatibility() {
        guard let compatibilityDocumentID else { return }
        self.embedCompatibility?.retireDocument(compatibilityDocumentID)
        self.compatibilityDocumentID = nil
    }

    func webView(
        _: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void)
    {
        if self.onDownload != nil, navigationAction.shouldPerformDownload,
           navigationAction.request.url?.scheme == "blob"
        {
            let allowed = navigationAction.sourceFrame.isMainFrame && self.isAccessAdmissionCurrent() &&
                self.navigationDecision(to: navigationAction.sourceFrame.request.url, isMainFrame: true) == .allow
            decisionHandler(allowed ? .download : .cancel)
            return
        }
        if let externalURL = self.externalNavigationURL(
            to: navigationAction.request.url,
            sourceURL: navigationAction.sourceFrame.request.url,
            sourceIsMainFrame: navigationAction.sourceFrame.isMainFrame,
            targetIsMainFrame: navigationAction.targetFrame?.isMainFrame,
            navigationType: navigationAction.navigationType)
        {
            decisionHandler(.cancel)
            // Open only the destination URL, never the authenticated WebKit request.
            UIApplication.shared.open(externalURL)
            return
        }
        self.decideNavigation(
            to: navigationAction.request.url,
            isMainFrame: navigationAction.targetFrame?.isMainFrame,
            decisionHandler: decisionHandler)
    }

    func webView(_: WKWebView, navigationAction _: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(
        _ download: WKDownload,
        decideDestinationUsing _: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping @MainActor @Sendable (URL?) -> Void)
    {
        let file = try? ChatDownloadedFile(destinationFor: suggestedFilename)
        self.downloads[download] = file
        if file == nil { self.onDownload?(nil) }
        completionHandler(file?.url)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = self.downloads.removeValue(forKey: download),
              self.nativeAuth.document.isAvailable, self.isAccessAdmissionCurrent() else { return }
        self.onDownload?(file)
    }

    func download(_ download: WKDownload, didFailWithError error: any Error, resumeData _: Data?) {
        self.downloads.removeValue(forKey: download)
        if (error as? URLError)?.code != .cancelled { self.onDownload?(nil) }
    }

    func decideNavigation(
        to url: URL?,
        isMainFrame: Bool?,
        decisionHandler: (WKNavigationActionPolicy) -> Void)
    {
        let decision = self.navigationDecision(to: url, isMainFrame: isMainFrame)
        decisionHandler(decision == .allow ? .allow : .cancel)
        if decision == .cancelAndExitScope, !self.hasExitedNavigationScope {
            self.hasExitedNavigationScope = true
            self.onMainFrameNavigationOutsideScope?()
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void)
    {
        // Access admission decides first; a response it admits may still be a Gateway error page.
        let httpErrorStatus = self.mainFrameHTTPErrorStatus(
            navigationResponse.response,
            isMainFrame: navigationResponse.isForMainFrame)
        guard self.accessCookie != nil || self.basicProxyDestination != nil else {
            self.allowResponse(httpErrorStatus: httpErrorStatus, decisionHandler: decisionHandler)
            return
        }
        guard self.isAccessAdmissionCurrent() else {
            self.retireAccess(in: webView)
            decisionHandler(.cancel)
            return
        }
        guard let accessResponseCheck = self.accessResponseCheck,
              let response = navigationResponse.response as? HTTPURLResponse,
              let responseURL = response.url,
              GatewayTLSAuthority(url: responseURL) == self.expectedOrigin
        else {
            self.allowResponse(httpErrorStatus: httpErrorStatus, decisionHandler: decisionHandler)
            return
        }
        Task {
            do {
                try await accessResponseCheck(response)
                guard self.isAccessAdmissionCurrent() else {
                    self.retireAccess(in: webView)
                    decisionHandler(.cancel)
                    return
                }
                self.allowResponse(httpErrorStatus: httpErrorStatus, decisionHandler: decisionHandler)
            } catch {
                self.retireAccess(in: webView)
                decisionHandler(.cancel)
            }
        }
    }

    private func allowResponse(
        httpErrorStatus: Int?,
        decisionHandler: @MainActor @Sendable (WKNavigationResponsePolicy) -> Void)
    {
        if self.embedCompatibility == nil, let documentState, let httpErrorStatus {
            documentState.fail(String(
                format: String(localized: "The Gateway returned HTTP %ld (%@)."),
                httpErrorStatus,
                HTTPURLResponse.localizedString(forStatusCode: httpErrorStatus).capitalized))
            decisionHandler(.cancel)
            return
        }
        guard let embedCompatibility, let httpErrorStatus else {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
        embedCompatibility.loadError = .http(httpErrorStatus)
    }

    /// Gateway errors such as a disabled Control UI or assets still being prepared arrive as
    /// plain text; HTML error pages (for example a proxy's sign-in page) stay in the web view.
    /// The navigation action policy already keeps the main frame on the Gateway's origin.
    private func mainFrameHTTPErrorStatus(_ response: URLResponse, isMainFrame: Bool) -> Int? {
        guard isMainFrame,
              let response = response as? HTTPURLResponse,
              response.statusCode >= 400
        else { return nil }
        let mimeType = response.mimeType?.lowercased()
        return mimeType == "text/html" || mimeType == "application/xhtml+xml" ? nil : response.statusCode
    }

    func webView(
        _: WKWebView,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping @MainActor @Sendable (
            URLSession.AuthChallengeDisposition,
            URLCredential?) -> Void)
    {
        if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodHTTPBasic,
           self.url.scheme?.lowercased() == "https",
           challenge.protectionSpace.protocol?.lowercased() == "https",
           !challenge.protectionSpace.isProxy(),
           self.matchesExpectedAuthority(
               host: challenge.protectionSpace.host,
               port: challenge.protectionSpace.port),
           challenge.previousFailureCount == 0,
           self.basicProxyDestination.map({ destination in
               challenge.failureResponse?.url.map { GatewayBasicProxyLogin.contains($0, destination: destination) }
                   ?? true
           }) ?? true,
           let credential = self.basicProxyCredentialProvider?()
        {
            // Let WebKit authenticate document, resource, and WebSocket requests. Injecting
            // Authorization into a navigation or a page script would miss those boundaries.
            completionHandler(.useCredential, credential)
            return
        }
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let tls
        else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        guard self.matchesExpectedAuthority(
            host: challenge.protectionSpace.host,
            port: challenge.protectionSpace.port)
        else {
            // Cross-origin main-frame loads are already cancelled by navigation policy.
            // Other authorities may belong to embedded content and do not inherit the Gateway pin.
            completionHandler(.performDefaultHandling, nil)
            return
        }
        guard let trust = challenge.protectionSpace.serverTrust else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        switch GatewayTLSServerTrust.evaluate(
            trust: trust,
            host: challenge.protectionSpace.host,
            port: challenge.protectionSpace.port,
            params: tls)
        {
        case .accept:
            completionHandler(.useCredential, URLCredential(trust: trust))
        case .reject:
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }

    func externalNavigationURL(
        to candidateURL: URL?,
        sourceURL: URL?,
        sourceIsMainFrame: Bool,
        targetIsMainFrame: Bool?,
        navigationType: WKNavigationType) -> URL?
    {
        guard self.usesNativeEmbed,
              self.allowedMainFramePathPrefix == nil,
              let expectedOrigin = self.expectedOrigin,
              navigationType == .linkActivated,
              sourceIsMainFrame,
              targetIsMainFrame != false,
              let sourceURL,
              GatewayTLSAuthority(url: sourceURL) == expectedOrigin,
              let candidateURL,
              ["https", "http"].contains(candidateURL.scheme?.lowercased() ?? ""),
              candidateURL.host?.isEmpty == false,
              candidateURL.user == nil, candidateURL.password == nil,
              GatewayTLSAuthority(url: candidateURL) != expectedOrigin
        else { return nil }
        return candidateURL
    }

    func navigationDecision(
        to candidateURL: URL?,
        isMainFrame: Bool?) -> AuthenticatedControlUIWebViewNavigationDecision
    {
        guard self.accessCookie == nil || self.isAccessAdmissionCurrent() else { return .cancel }
        if isMainFrame == false {
            return .allow
        }
        guard isMainFrame == true, let candidateURL,
              GatewayTLSAuthority(url: candidateURL) == self.expectedOrigin else { return .cancel }
        guard let allowedMainFramePathPrefix else { return .allow }
        let candidatePath = Self.normalizedPath(candidateURL.path)
        guard allowedMainFramePathPrefix != "/" else { return .allow }
        return candidatePath == allowedMainFramePathPrefix ||
            candidatePath.hasPrefix(allowedMainFramePathPrefix + "/")
            ? .allow
            : .cancelAndExitScope
    }

    func matchesExpectedAuthority(host: String, port: Int) -> Bool {
        self.expectedOrigin?.matches(host: host, port: port) == true
    }

    private static func normalizedPath(_ path: String) -> String {
        var segments: [Substring] = []
        for segment in path.split(separator: "/", omittingEmptySubsequences: true) {
            switch segment {
            case ".":
                continue
            case "..":
                if !segments.isEmpty {
                    segments.removeLast()
                }
            default:
                segments.append(segment)
            }
        }
        return "/" + segments.joined(separator: "/")
    }
}

/// Ephemeral, script-hardened WKWebView for a self-contained Control UI page.
struct AuthenticatedControlUIWebView: UIViewRepresentable {
    @Environment(\.colorScheme) private var colorScheme

    let url: URL
    let authScript: String?
    let authScriptProvider: (@MainActor () async -> String?)?
    let tls: GatewayTLSParams?
    let nativeGatewayAuthProvider: IOSDashboardNativeGatewayAuthProvider?
    let basicProxyCredentialProvider: (() -> URLCredential?)?
    let basicProxyDestination: URL?
    let allowedMainFramePathPrefix: String?
    let onMainFrameNavigationOutsideScope: (() -> Void)?
    let onDownload: ((ChatDownloadedFile?) -> Void)?
    let isPresented: Bool
    let deviceSettingsBridge: IOSDeviceSettingsBridge?
    let usesNativeEmbed: Bool
    let embedCompatibility: DashboardEmbedCompatibility?
    let documentState: AuthenticatedControlUIDocumentState?
    let accessCookie: HTTPCookie?
    let accessAdmissionIsCurrent: AuthenticatedControlUIAccessCookieInstaller.Admission?
    let accessResponseCheck: (@Sendable (HTTPURLResponse) async throws -> Void)?
    let onAccessCookieBoundaryFailure: (@MainActor () -> Void)?

    init(
        url: URL,
        authScript: String?,
        tls: GatewayTLSParams?,
        authScriptProvider: (@MainActor () async -> String?)? = nil,
        nativeGatewayAuthProvider: IOSDashboardNativeGatewayAuthProvider? = nil,
        basicProxyCredentialProvider: (() -> URLCredential?)? = nil,
        basicProxyDestination: URL? = nil,
        allowedMainFramePathPrefix: String? = nil,
        onMainFrameNavigationOutsideScope: (() -> Void)? = nil,
        onDownload: ((ChatDownloadedFile?) -> Void)? = nil,
        isPresented: Bool = true,
        deviceSettingsBridge: IOSDeviceSettingsBridge? = nil,
        usesNativeEmbed: Bool = false,
        embedCompatibility: DashboardEmbedCompatibility? = nil,
        documentState: AuthenticatedControlUIDocumentState? = nil,
        accessCookie: HTTPCookie? = nil,
        accessAdmissionIsCurrent: AuthenticatedControlUIAccessCookieInstaller.Admission? = nil,
        accessResponseCheck: (@Sendable (HTTPURLResponse) async throws -> Void)? = nil,
        onAccessCookieBoundaryFailure: (@MainActor () -> Void)? = nil)
    {
        self.url = url
        self.authScript = authScript
        self.authScriptProvider = authScriptProvider
        self.tls = tls
        self.nativeGatewayAuthProvider = nativeGatewayAuthProvider
        self.basicProxyCredentialProvider = basicProxyCredentialProvider
        self.basicProxyDestination = basicProxyDestination
        self.allowedMainFramePathPrefix = allowedMainFramePathPrefix
        self.onMainFrameNavigationOutsideScope = onMainFrameNavigationOutsideScope
        self.onDownload = onDownload
        self.isPresented = isPresented
        self.deviceSettingsBridge = deviceSettingsBridge
        self.usesNativeEmbed = usesNativeEmbed
        self.embedCompatibility = embedCompatibility
        self.documentState = documentState
        self.accessCookie = accessCookie
        self.accessAdmissionIsCurrent = accessAdmissionIsCurrent
        self.accessResponseCheck = accessResponseCheck
        self.onAccessCookieBoundaryFailure = onAccessCookieBoundaryFailure
    }

    func makeCoordinator() -> AuthenticatedControlUIWebViewCoordinator {
        AuthenticatedControlUIWebViewCoordinator(
            url: self.url,
            tls: self.tls,
            basicProxyCredentialProvider: self.basicProxyCredentialProvider,
            basicProxyDestination: self.basicProxyDestination,
            allowedMainFramePathPrefix: self.allowedMainFramePathPrefix,
            onMainFrameNavigationOutsideScope: self.onMainFrameNavigationOutsideScope,
            onDownload: self.onDownload,
            authScript: self.authScript,
            authScriptProvider: self.authScriptProvider,
            nativeGatewayAuthProvider: self.nativeGatewayAuthProvider,
            deviceSettingsBridge: self.deviceSettingsBridge,
            usesNativeEmbed: self.usesNativeEmbed,
            embedCompatibility: self.embedCompatibility,
            documentState: self.documentState,
            accessCookie: self.accessCookie,
            accessAdmissionIsCurrent: self.accessAdmissionIsCurrent,
            accessResponseCheck: self.accessResponseCheck,
            onAccessCookieBoundaryFailure: self.onAccessCookieBoundaryFailure)
    }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        context.coordinator.installUserScripts(in: configuration.userContentController)
        if self.nativeGatewayAuthProvider != nil {
            configuration.userContentController.addScriptMessageHandler(
                context.coordinator.nativeAuth,
                contentWorld: .page,
                name: ControlUINativeGatewayAuthHandler.name)
        }
        if let deviceSettingsBridge {
            configuration.userContentController.addScriptMessageHandler(
                deviceSettingsBridge, contentWorld: .page, name: IOSDeviceSettingsBridge.messageHandlerName)
        }

        let webView = WKWebView(frame: .zero, configuration: configuration)
        context.coordinator.attachNativeAuthDocument(to: webView)
        self.deviceSettingsBridge?.attach(to: webView) { [weak coordinator = context.coordinator, weak webView] body in
            guard let coordinator, let webView else { return }
            coordinator.installUserScripts(in: webView.configuration.userContentController, preparedSettingsBody: body)
        }
        self.applyAppearance(to: webView)
        webView.navigationDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = OpenClawIOSBrand.canvas
        webView.allowsLinkPreview = false
        webView.allowsBackForwardNavigationGestures = true

        let scrollView = webView.scrollView
        scrollView.backgroundColor = OpenClawIOSBrand.canvas
        scrollView.contentInsetAdjustmentBehavior = .never
        scrollView.contentInset = .zero
        scrollView.verticalScrollIndicatorInsets = .zero
        scrollView.horizontalScrollIndicatorInsets = .zero
        scrollView.automaticallyAdjustsScrollIndicatorInsets = false

        let request = URLRequest(url: self.url, cachePolicy: .reloadIgnoringLocalCacheData)
        Task { @MainActor [weak webView, weak coordinator = context.coordinator] in
            guard let webView, let coordinator else { return }
            guard await coordinator.prepareInitialLoad() else {
                coordinator.retireAccess(in: webView)
                return
            }
            if let destination = self.basicProxyDestination {
                guard GatewayBasicProxyLogin.contains(self.url, destination: destination),
                      let rules = AuthenticatedControlUIAccessCookieBoundary.rules(
                          for: destination, restrictToMount: true)
                else {
                    coordinator.failAccessCookieBoundary(in: webView)
                    return
                }
                do {
                    guard let rule = try await WKContentRuleListStore.default().compileContentRuleList(
                        forIdentifier: "openclaw.gateway-basic-mount", encodedContentRuleList: rules)
                    else {
                        coordinator.failAccessCookieBoundary(in: webView)
                        return
                    }
                    webView.configuration.userContentController.add(rule)
                } catch {
                    coordinator.failAccessCookieBoundary(in: webView)
                    return
                }
            }
            guard let accessCookie = self.accessCookie else {
                _ = webView.load(request)
                return
            }
            let cookieStore = configuration.websiteDataStore.httpCookieStore
            guard let rules = AuthenticatedControlUIAccessCookieBoundary.rules(for: self.url) else {
                coordinator.failAccessCookieBoundary(in: webView)
                return
            }
            do {
                guard let rule = try await WKContentRuleListStore.default().compileContentRuleList(
                    forIdentifier: "openclaw.gateway-cookie-origin",
                    encodedContentRuleList: rules)
                else {
                    coordinator.failAccessCookieBoundary(in: webView)
                    return
                }
                guard coordinator.isAccessAdmissionCurrent() else {
                    coordinator.retireAccess(in: webView)
                    return
                }
                webView.configuration.userContentController.add(rule)
                AuthenticatedControlUIAccessCookieInstaller.install(
                    cookie: accessCookie,
                    isCurrent: { [weak coordinator, weak webView] in
                        coordinator?.isAccessAdmissionCurrent() == true && webView != nil
                    },
                    setCookie: { cookie, completion in
                        cookieStore.setCookie(cookie) {
                            Task { @MainActor in completion() }
                        }
                    },
                    deleteCookie: { cookie in cookieStore.delete(cookie) },
                    load: { [weak webView] in
                        _ = webView?.load(request)
                    })
            } catch {
                coordinator.failAccessCookieBoundary(in: webView)
            }
        }
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        guard context.coordinator.isAccessAdmissionCurrent() else {
            context.coordinator.retireAccess(in: webView)
            return
        }
        self.applyAppearance(to: webView)
        if self.onMainFrameNavigationOutsideScope != nil {
            context.coordinator.setPresented(self.isPresented, in: webView)
        }
        context.coordinator.reloadIfRequested(in: webView)
        // Connection changes recreate the view via `.id`; unrelated SwiftUI passes must not reload it.
    }

    private func applyAppearance(to webView: WKWebView) {
        webView.overrideUserInterfaceStyle = self.colorScheme == .dark ? .dark : .light
    }

    static func dismantleUIView(
        _ webView: WKWebView,
        coordinator: AuthenticatedControlUIWebViewCoordinator)
    {
        coordinator.documentState?.cancel(in: webView)
        coordinator.retireAccess(in: webView)
        coordinator.retireEmbedCompatibility()
        coordinator.deviceSettingsBridge?.detach(from: webView)
        coordinator.nativeAuth.document.retire()
        coordinator.nativeAuth.webView = nil
        webView.configuration.userContentController.removeScriptMessageHandler(
            forName: IOSDeviceSettingsBridge.messageHandlerName, contentWorld: .page)
        webView.configuration.userContentController.removeScriptMessageHandler(
            forName: ControlUINativeGatewayAuthHandler.name, contentWorld: .page)
        webView.stopLoading()
        webView.navigationDelegate = nil
    }
}
