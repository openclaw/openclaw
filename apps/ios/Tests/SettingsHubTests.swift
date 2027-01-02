import Foundation
import OpenClawChatUI
import OpenClawKit
import SwiftUI
import Testing
import UIKit
import WebKit
import XCTest
@testable import OpenClaw

/// The waits below have no deadline of their own; this limit bounds a lost signal.
@Suite(.timeLimit(.minutes(10)))
@MainActor
struct SettingsHubTests {
    @Test func `Pairing can upgrade device access but cannot change a role`() {
        let limited = GatewaySessionPhase.connected(GatewaySessionInfo(roleAllowsAdmin: false))
        #expect(limited.applying(.addressResolved("localhost")).connectedInfo?.offersPairingUpgrade == false)
        #expect(GatewaySessionInfo(roleAllowsAdmin: true).offersPairingUpgrade)
        #expect(GatewaySessionInfo().offersPairingUpgrade)
        #expect(!GatewaySessionInfo(hasAdminScope: true).offersPairingUpgrade)
    }

    @Test(arguments: [[], [SettingsRoute.appearance]])
    func `Settings navigation bar keeps theme font while updating interface style`(path: [SettingsRoute]) async throws {
        let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        let gateway = GatewayConnectionController(appModel: model, startDiscovery: false)
        let host = UIHostingController(rootView: SettingsHubScreen(navigationPath: .constant(path))
            .environment(model).environment(AppAppearanceModel()).environment(gateway))
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true
            window.rootViewController = nil
        }
        host.view.layoutIfNeeded()
        var pending: [UIViewController] = [host]
        var navigation: UINavigationController?
        while let current = pending.popLast() {
            if let nav = current as? UINavigationController { navigation = nav
                break
            }
            pending += current.children
        }
        let nav = try #require(navigation)
        let deadline = ContinuousClock.now.advanced(by: .seconds(30))
        for style in [UIUserInterfaceStyle.light, .dark] {
            window.overrideUserInterfaceStyle = style
            try await waitForDashboardCondition(until: deadline) {
                nav.navigationBar.overrideUserInterfaceStyle == style
            }
        }
        #expect(nav.topViewController?.navigationItem.standardAppearance == nil)
    }

    @Test func `Dashboard settings require an active admin session outside demo and screenshots`() {
        let cases: [(connected: Bool, admin: Bool, demo: Bool, screenshot: Bool, dashboard: Bool)] = [
            (true, true, false, false, true),
            (false, true, false, false, false),
            (true, false, false, false, false),
            (false, false, false, false, false),
            (true, true, true, false, false),
            (true, true, false, true, false),
        ]
        for testCase in cases {
            #expect(SettingsHubScreen.usesDashboard(
                isOperatorConnected: testCase.connected,
                hasOperatorAdminScope: testCase.admin,
                isDemoMode: testCase.demo,
                isScreenshotMode: testCase.screenshot) == testCase.dashboard)
        }
    }

    @Test
    func `Account header names the person and adds the email only when it is not the name`() throws {
        func profile(_ json: String) -> SettingsAccount.Answer {
            SettingsAccount.Answer(selfProfile: Data(#"{"profile":\#(json)}"#.utf8))
        }
        let named = try #require(profile(#"""
        {"id":"p1","displayName":" Avery Quinn ","emails":["avery@example.test"],
         "githubIdentity":{"login":"avery","profileUrl":"u","avatarUrl":"a"},"hasAvatar":false}
        """#).profile)
        #expect(named.name == "Avery Quinn")
        #expect(named.detail == "avery@example.test")
        #expect(named.id == "p1")
        let login = try #require(profile(
            #"{"id":"p1","displayName":null,"emails":[],"githubIdentity":{"login":"avery"}}"#).profile)
        #expect(login.name == "avery")
        #expect(login.detail == nil)
        let email = try #require(profile(#"{"id":"p1","displayName":"","emails":["avery@example.test"]}"#).profile)
        #expect(email.name == "avery@example.test")
        #expect(email.detail == nil)
        // A token-only owner profile has nothing to show, so there is no header.
        #expect(profile(#"{"id":"gateway-owner","displayName":null,"emails":[],"githubIdentity":null}"#) == .empty)
        #expect(SettingsAccount.Answer(selfProfile: Data("{}".utf8)) == .unreadable)
    }

    @Test
    func `External portrait revalidates even with a cached image`() {
        let external = SettingsAccount.Answer(selfProfile: Data(
            #"{"profile":{"id":"p1","displayName":"Avery","updatedAt":1,"hasAvatar":false}}"#.utf8))
        let uploaded = SettingsAccount.Answer(selfProfile: Data(
            #"{"profile":{"id":"p1","displayName":"Avery","updatedAt":1,"hasAvatar":true}}"#.utf8))
        let cached = Data([1])
        #expect(external.profile?.avatarRevision == uploaded.profile?.avatarRevision)
        #expect(external.shouldLoadAvatar(cached: cached))
        #expect(!uploaded.shouldLoadAvatar(cached: cached))
        #expect(uploaded.shouldLoadAvatar(cached: nil))
    }

    @Test
    func `Account header shape hint follows readable answers per Gateway`() throws {
        let suite = "SettingsHubTests.accountShape.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        #expect(SettingsAccount.lastShape(gatewayID: "gw-a", defaults: defaults) == nil)
        SettingsAccount.remember(
            .profile(.init(id: "p1", name: "Avery Quinn", detail: "avery@example.test", avatarRevision: nil)),
            gatewayID: "gw-a",
            defaults: defaults)
        #expect(SettingsAccount.lastShape(gatewayID: "gw-a", defaults: defaults) == .nameAndDetail)
        // A failed read keeps the last answer; an empty profile stops reserving space.
        SettingsAccount.remember(.unreadable, gatewayID: "gw-a", defaults: defaults)
        #expect(SettingsAccount.lastShape(gatewayID: "gw-a", defaults: defaults) == .nameAndDetail)
        SettingsAccount.remember(.empty, gatewayID: "gw-a", defaults: defaults)
        #expect(SettingsAccount.lastShape(gatewayID: "gw-a", defaults: defaults) == .empty)
        #expect(SettingsAccount.lastShape(gatewayID: "gw-b", defaults: defaults) == nil)
    }

    @Test func `Access cookie resource rule admits only the Gateway authority`() async throws {
        let gateway = try #require(URL(string: "https://gateway.example.test/dashboard"))
        let rules = try #require(AuthenticatedControlUIAccessCookieBoundary.rules(for: gateway))
        let encoded = try #require(rules.data(using: .utf8))
        let customGateway = try #require(URL(string: "https://gateway.example.test:8443/dashboard"))
        let customRules = try #require(AuthenticatedControlUIAccessCookieBoundary.rules(for: customGateway))
        let entries = try #require(JSONSerialization.jsonObject(with: encoded) as? [[String: Any]])
        #expect((entries.first?["action"] as? [String: String])?["type"] == "block-cookies")
        #expect(entries.count == 3)

        let allowed = [
            "https://gateway.example.test/dashboard",
            "https://gateway.example.test:443/assets/app.js",
            "wss://gateway.example.test/socket",
        ]
        let rejected = [
            "https://gateway.example.test:8443/steal",
            "wss://gateway.example.test:8443/socket",
            "https://gateway.example.test.evil.test/steal",
        ]
        for entry in entries.dropFirst() {
            let pattern = try #require((entry["trigger"] as? [String: Any])?["url-filter"] as? String)
            let expression = try NSRegularExpression(pattern: pattern)
            let matches: (String) -> Bool = { value in
                expression.firstMatch(in: value, range: NSRange(value.startIndex..., in: value)) != nil
            }
            let usesWebSocket = pattern.hasPrefix("^wss:")
            let expected = allowed.filter { $0.hasPrefix(usesWebSocket ? "wss:" : "https:") }
            for value in expected {
                #expect(matches(value))
            }
            for value in rejected {
                #expect(!matches(value))
            }
            #expect((entry["action"] as? [String: String])?["type"] == "ignore-previous-rules")
        }
        let customEncoded = try #require(customRules.data(using: .utf8))
        let customEntries = try #require(JSONSerialization.jsonObject(
            with: customEncoded) as? [[String: Any]])
        #expect((customEntries.first?["action"] as? [String: String])?["type"] == "block-cookies")
        let customAllowed = [
            "https://gateway.example.test:8443/dashboard",
            "wss://gateway.example.test:8443/socket",
        ]
        let customRejected = [
            "https://gateway.example.test/dashboard",
            "wss://gateway.example.test:443/socket",
            "https://gateway.example.test:9443/steal",
            "https://gateway.example.test.evil.test/steal",
        ]
        for entry in customEntries.dropFirst() {
            let pattern = try #require((entry["trigger"] as? [String: Any])?["url-filter"] as? String)
            let expression = try NSRegularExpression(pattern: pattern)
            let matches: (String) -> Bool = { value in
                expression.firstMatch(in: value, range: NSRange(value.startIndex..., in: value)) != nil
            }
            let usesWebSocket = pattern.hasPrefix("^wss:")
            let expected = customAllowed.filter { $0.hasPrefix(usesWebSocket ? "wss:" : "https:") }
            for value in expected {
                #expect(matches(value))
            }
            for value in customRejected {
                #expect(!matches(value))
            }
        }
        _ = try await WKContentRuleListStore.default().compileContentRuleList(
            forIdentifier: "openclaw.access.cookie.boundary.test",
            encodedContentRuleList: rules)
        _ = try await WKContentRuleListStore.default().compileContentRuleList(
            forIdentifier: "openclaw.access.cookie.boundary.custom-port.test",
            encodedContentRuleList: customRules)
    }

    @Test func `dashboard cookie reaches only its selected local TLS port`() async throws {
        let gateway = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [], tls: true)
        defer { gateway.stop() }
        let foreign = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [], tls: true)
        defer { foreign.stop() }
        let fingerprint = try #require(gateway.fingerprint)
        #expect(foreign.fingerprint == fingerprint)

        let origin = try CloudflareAccessOrigin(gateway.url())
        let dashboardURL = origin.url.appendingPathComponent("dashboard")
        let otherURL = try #require(URL(string: "https://127.0.0.1:\(foreign.port)/other-port"))
        let html = """
        <!doctype html><html><body>Dashboard<script>
        addEventListener('load', () => {
          void fetch('/same-port', {credentials: 'include'});
          void fetch('\(otherURL.absoluteString)', {credentials: 'include', mode: 'no-cors'});
        });
        </script></body></html>
        """
        gateway.httpResponse = { request in
            if request.target == "/dashboard" {
                return .init(
                    headers: ["Content-Type": "text/html; charset=utf-8"],
                    body: Data(html.utf8))
            }
            return .init(headers: ["Content-Type": "text/plain"], body: Data("ok".utf8))
        }
        foreign.httpResponse = { _ in
            .init(headers: ["Content-Type": "text/plain"], body: Data("ok".utf8))
        }

        let application = try CloudflareAccessApplication(
            origin: origin,
            issuer: #require(URL(string: "https://issuer.example/")),
            audience: "dashboard-cookie-fixture")
        let cookie = try #require(CloudflareAccessSession(
            application: application,
            subject: "fixture-account",
            token: "synthetic-browser-cookie",
            expiresAt: Date().addingTimeInterval(300))
            .dashboardCookie(for: dashboardURL))
        let rules = try #require(AuthenticatedControlUIAccessCookieBoundary.rules(for: dashboardURL))
        let compiledRule = try await WKContentRuleListStore.default().compileContentRuleList(
            forIdentifier: "openclaw.access.cookie.live-boundary.\(UUID().uuidString)",
            encodedContentRuleList: rules)
        let rule = try #require(compiledRule)
        let userContentController = WKUserContentController()
        userContentController.add(rule)
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.userContentController = userContentController
        let webView = WKWebView(frame: .zero, configuration: configuration)
        let tls = GatewayTLSParams(
            required: true,
            expectedFingerprint: fingerprint,
            allowTOFU: false,
            storeKey: nil)
        let coordinator = AuthenticatedControlUIWebViewCoordinator(
            url: dashboardURL,
            tls: tls,
            accessCookie: cookie,
            accessAdmissionIsCurrent: { true },
            accessResponseCheck: { response in
                guard response.statusCode == 200 else { throw URLError(.badServerResponse) }
            })
        let delegate = DashboardCookieFixtureNavigationDelegate(
            coordinator: coordinator,
            tls: tls,
            selectedPort: Int(gateway.port),
            foreignPort: Int(foreign.port))
        webView.navigationDelegate = delegate
        defer { coordinator.retireAccess(in: webView) }

        let cookieStore = configuration.websiteDataStore.httpCookieStore
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            AuthenticatedControlUIAccessCookieInstaller.install(
                cookie: cookie,
                isCurrent: { true },
                setCookie: { cookie, completion in
                    cookieStore.setCookie(cookie) {
                        Task { @MainActor in completion() }
                    }
                },
                deleteCookie: { cookie in cookieStore.delete(cookie) },
                load: {
                    webView.load(URLRequest(url: dashboardURL))
                    continuation.resume()
                })
        }
        try await waitForDashboardCondition {
            gateway.requests.contains { $0.target == "/dashboard" } &&
                gateway.requests.contains { $0.target == "/same-port" } &&
                foreign.requests.contains { $0.target == "/other-port" }
        }
        let pageRequest = try #require(gateway.requests.first { $0.target == "/dashboard" })
        let samePortRequest = try #require(gateway.requests.first { $0.target == "/same-port" })
        let foreignRequest = try #require(foreign.requests.first { $0.target == "/other-port" })
        #expect(pageRequest.headers["cookie"]?.contains("CF_Authorization=synthetic-browser-cookie") == true)
        #expect(samePortRequest.headers["cookie"]?.contains("CF_Authorization=synthetic-browser-cookie") == true)
        #expect(foreignRequest.headers["cookie"]?.contains("CF_Authorization") != true)
        #expect(coordinator.navigationDecision(to: otherURL, isMainFrame: true) == .cancel)
    }

    @Test func `WebView waits for Access cookie storage and drops stale grants before first load`() throws {
        let originURL = try #require(URL(string: "https://gateway.example.test"))
        let cookie = try #require(HTTPCookie(properties: [
            .name: "CF_Authorization",
            .value: "synthetic-access-token",
            .originURL: originURL,
            .path: "/",
            .secure: "TRUE",
            .expires: Date().addingTimeInterval(60),
            HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        ]))
        let currentGrant = AccessCookieInstallFixture()
        currentGrant.install(cookie)
        #expect(!currentGrant.didLoad)
        currentGrant.completeInstallation()
        #expect(currentGrant.didLoad)
        #expect(!currentGrant.didDelete)

        let staleGrant = AccessCookieInstallFixture()
        staleGrant.install(cookie)
        #expect(!staleGrant.didLoad)
        staleGrant.isCurrent = false
        staleGrant.completeInstallation()
        #expect(!staleGrant.didLoad)
        #expect(staleGrant.didDelete)

        let staleCoordinator = AuthenticatedControlUIWebViewCoordinator(
            url: originURL,
            tls: nil,
            accessCookie: cookie,
            accessAdmissionIsCurrent: { false })
        #expect(staleCoordinator.navigationDecision(to: originURL, isMainFrame: true) == .cancel)
    }

    @Test func `device panels reach their native iOS destinations`() {
        let routes: [(DeviceSettingsPanel, SettingsRoute)] = [
            (.connection, .gateway),
            (.gateways, .gateway),
            (.watch, .appleWatch),
            (.diagnostics, .diagnostics),
            (.licenses, .licenses),
            (.about, .about),
        ]
        for (panel, route) in routes {
            #expect(SettingsHubScreen.route(for: panel) == route)
        }
        for panel in [DeviceSettingsPanel.quickChatShortcut, .microphoneTest, .browserImport, .debug] {
            #expect(SettingsHubScreen.route(for: panel) == nil)
        }
    }

    @Test(arguments: [false, true], [false, true])
    func `loaded settings require both embed support and an admitted status request`(
        hasEmbedMarker: Bool,
        receivesStatus: Bool) async throws
    {
        let fixture = DashboardDocumentFixture()
        let navigation = try await fixture.load(hasEmbedMarker: hasEmbedMarker)
        let compatibility = DashboardEmbedCompatibility()
        let coordinator = AuthenticatedControlUIWebViewCoordinator(
            url: fixture.url, tls: nil, usesNativeEmbed: true, embedCompatibility: compatibility)
        defer { AuthenticatedControlUIWebView.dismantleUIView(fixture.webView, coordinator: coordinator) }

        coordinator.webView(fixture.webView, didStartProvisionalNavigation: navigation)
        coordinator.webView(fixture.webView, didCommit: navigation)
        if receivesStatus {
            compatibility.didReceiveStatusRequest()
        }
        coordinator.webView(fixture.webView, didFinish: navigation)
        #expect(!compatibility.needsGatewayUpgrade)

        if hasEmbedMarker, receivesStatus {
            try await Task.sleep(for: .seconds(6))
        } else {
            try await waitForDashboardCondition { compatibility.needsGatewayUpgrade }
        }
        #expect(compatibility.needsGatewayUpgrade == !(hasEmbedMarker && receivesStatus))
    }

    @Test func `retired settings documents cannot suppress the replacement Gateway upgrade banner`() async throws {
        let oldFixture = DashboardDocumentFixture()
        let oldNavigation = try await oldFixture.load(hasEmbedMarker: true)
        let newFixture = DashboardDocumentFixture()
        let newNavigation = try await newFixture.load(hasEmbedMarker: false)
        let compatibility = DashboardEmbedCompatibility()
        let oldCoordinator = AuthenticatedControlUIWebViewCoordinator(
            url: oldFixture.url, tls: nil, usesNativeEmbed: true, embedCompatibility: compatibility)
        let newCoordinator = AuthenticatedControlUIWebViewCoordinator(
            url: newFixture.url, tls: nil, usesNativeEmbed: true, embedCompatibility: compatibility)
        defer { AuthenticatedControlUIWebView.dismantleUIView(newFixture.webView, coordinator: newCoordinator) }

        oldCoordinator.webView(oldFixture.webView, didStartProvisionalNavigation: oldNavigation)
        oldCoordinator.webView(oldFixture.webView, didCommit: oldNavigation)
        compatibility.didReceiveStatusRequest()
        oldCoordinator.webView(oldFixture.webView, didFinish: oldNavigation)

        newCoordinator.webView(newFixture.webView, didStartProvisionalNavigation: newNavigation)
        newCoordinator.webView(newFixture.webView, didCommit: newNavigation)
        newCoordinator.webView(newFixture.webView, didFinish: newNavigation)
        oldCoordinator.webView(oldFixture.webView, didFinish: oldNavigation)
        AuthenticatedControlUIWebView.dismantleUIView(oldFixture.webView, coordinator: oldCoordinator)

        try await waitForDashboardCondition { compatibility.needsGatewayUpgrade }
        #expect(compatibility.needsGatewayUpgrade)
        newCoordinator.webViewWebContentProcessDidTerminate(newFixture.webView)
        #expect(!compatibility.needsGatewayUpgrade)
    }

    @Test func `failed settings navigation cancels its pending upgrade warning`() async throws {
        let fixture = DashboardDocumentFixture()
        let navigation = try await fixture.load(hasEmbedMarker: false)
        let compatibility = DashboardEmbedCompatibility()
        let coordinator = AuthenticatedControlUIWebViewCoordinator(
            url: fixture.url, tls: nil, usesNativeEmbed: true, embedCompatibility: compatibility)
        defer { AuthenticatedControlUIWebView.dismantleUIView(fixture.webView, coordinator: coordinator) }

        coordinator.webView(fixture.webView, didStartProvisionalNavigation: navigation)
        coordinator.webView(fixture.webView, didCommit: navigation)
        coordinator.webView(fixture.webView, didFinish: navigation)
        coordinator.webView(fixture.webView, didFail: navigation, withError: URLError(.networkConnectionLost))
        coordinator.webView(fixture.webView, didFinish: navigation)

        try await Task.sleep(for: .seconds(6))
        #expect(!compatibility.needsGatewayUpgrade)
    }

    @Test func `failed provisional navigation preserves the committed settings upgrade warning`() async throws {
        let fixture = DashboardDocumentFixture()
        let navigation = try await fixture.load(hasEmbedMarker: false)
        let compatibility = DashboardEmbedCompatibility()
        let cookie = try #require(HTTPCookie(properties: [
            .originURL: fixture.url, .path: "/", .name: "CF_Authorization", .value: "fixture",
        ]))
        let coordinator = AuthenticatedControlUIWebViewCoordinator(
            url: fixture.url, tls: nil, usesNativeEmbed: true, embedCompatibility: compatibility, accessCookie: cookie)
        defer { AuthenticatedControlUIWebView.dismantleUIView(fixture.webView, coordinator: coordinator) }

        coordinator.webView(fixture.webView, didStartProvisionalNavigation: navigation)
        coordinator.webView(
            fixture.webView,
            didFailProvisionalNavigation: navigation,
            withError: URLError(.cannotConnectToHost))
        #expect(compatibility.loadError == .navigation)
        compatibility.reload()
        coordinator.webView(fixture.webView, didStartProvisionalNavigation: navigation)
        coordinator.webView(fixture.webView, didCommit: navigation)
        coordinator.webView(fixture.webView, didFinish: navigation)
        try await waitForDashboardCondition { compatibility.needsGatewayUpgrade }

        let provisionalFixture = DashboardDocumentFixture()
        let provisionalNavigation = try await provisionalFixture.load(hasEmbedMarker: false)
        defer { withExtendedLifetime(provisionalFixture) {} }
        coordinator.webView(fixture.webView, didStartProvisionalNavigation: provisionalNavigation)
        #expect(compatibility.needsGatewayUpgrade)
        coordinator.webView(
            fixture.webView,
            didFailProvisionalNavigation: provisionalNavigation,
            withError: URLError(.cannotConnectToHost))
        #expect(compatibility.loadError == nil)
        #expect(compatibility.needsGatewayUpgrade)
        coordinator.webViewWebContentProcessDidTerminate(fixture.webView)
        #expect(compatibility.loadError == .navigation)
    }

    @Test func `late embed support and status clear the current settings upgrade warning`() async throws {
        let fixture = DashboardDocumentFixture()
        let navigation = try await fixture.load(hasEmbedMarker: false)
        let compatibility = DashboardEmbedCompatibility()
        let coordinator = AuthenticatedControlUIWebViewCoordinator(
            url: fixture.url, tls: nil, usesNativeEmbed: true, embedCompatibility: compatibility)
        defer { AuthenticatedControlUIWebView.dismantleUIView(fixture.webView, coordinator: coordinator) }

        coordinator.webView(fixture.webView, didStartProvisionalNavigation: navigation)
        coordinator.webView(fixture.webView, didCommit: navigation)
        coordinator.webView(fixture.webView, didFinish: navigation)
        try await waitForDashboardCondition { compatibility.needsGatewayUpgrade }
        await Task.yield()
        _ = try await fixture.webView.evaluateJavaScript("document.readyState")
        _ = try await fixture.webView.evaluateJavaScript(
            "document.querySelector('main').classList.add('openclaw-native-embed')")
        compatibility.didReceiveStatusRequest()

        try await waitForDashboardCondition { !compatibility.needsGatewayUpgrade }
        #expect(!compatibility.needsGatewayUpgrade)
    }

    @Test(arguments: [
        (404, "text/plain", "Not Found", false),
        (503, "text/plain", "Web app assets are being prepared. Try again shortly.", false),
        (404, "text/html", "<html><body>Sign in</body></html>", true),
        (200, "text/plain", "ready", true),
    ])
    func `settings Dashboard never renders a plain Gateway error body`(
        response: (statusCode: Int, mimeType: String, body: String, renders: Bool)) async throws
    {
        let server = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [])
        server.httpResponse = { _ in
            .init(
                status: response.statusCode,
                headers: ["Content-Type": response.mimeType, "Cache-Control": "no-store"],
                body: Data(response.body.utf8))
        }
        defer { server.stop() }
        let url = try #require(URL(string: "http://127.0.0.1:\(server.port)/settings"))
        let fixture = DashboardResponseFixture(url: url)
        let text = try await fixture.load()
        let visibleText = response.mimeType == "text/html" ? "Sign in" : response.body
        if response.renders {
            let body = try #require(text)
            #expect(body.contains(visibleText))
        } else {
            #expect(text == nil)
            #expect(fixture.compatibility.loadError == .http(response.statusCode))
        }
        try await TestWait.state("settings response connection to close") {
            server.activeConnectionCount == 0
        }
    }
}

/// Loads a Gateway URL in a real web view, with the settings coordinator deciding its navigation
/// response policy. Only HTTP loads reach that policy with an `HTTPURLResponse`: WebKit reports
/// custom-scheme responses as plain `URLResponse` and skips the policy for simulated requests.
@MainActor
final class DashboardResponseFixture: NSObject, WKNavigationDelegate {
    let compatibility = DashboardEmbedCompatibility()
    private let url: URL
    private let webView: WKWebView
    private let coordinator: AuthenticatedControlUIWebViewCoordinator
    private var navigation = AsyncThrowingStream<WKNavigationResponsePolicy, any Error>.makeStream()
    private let documentState: AuthenticatedControlUIDocumentState?

    init(
        url: URL,
        documentState: AuthenticatedControlUIDocumentState? = nil,
        usesEmbedCompatibility: Bool = true)
    {
        self.url = url
        self.documentState = documentState
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        self.webView = WKWebView(frame: .zero, configuration: configuration)
        self.coordinator = AuthenticatedControlUIWebViewCoordinator(
            url: url,
            tls: nil,
            usesNativeEmbed: usesEmbedCompatibility,
            embedCompatibility: usesEmbedCompatibility ? self.compatibility : nil,
            documentState: documentState)
        super.init()
        self.coordinator.attachNativeAuthDocument(to: self.webView)
        self.webView.navigationDelegate = self
    }

    /// A cancelled main-frame response has no new document to read.
    func load() async throws -> String? {
        self.navigation = AsyncThrowingStream<WKNavigationResponsePolicy, any Error>.makeStream()
        self.webView.load(URLRequest(url: self.url))
        var events = self.navigation.stream.makeAsyncIterator()
        guard let policy = try await events.next() else { throw CancellationError() }
        guard policy == .allow else { return nil }
        let text = try await self.webView.evaluateJavaScript("document.documentElement?.innerText ?? ''")
        return try #require(text as? String)
    }

    var boardWasChecked: Bool {
        self.webView.title == "Board checked"
    }

    func showPendingBoard() async throws {
        _ = try await self.webView.evaluateJavaScript("""
        document.querySelector('openclaw-app').innerHTML = '<main data-panel-skeleton="board"></main>';
        window.openclawControlUi.snapshot = () => { document.title = 'Board checked'; return {ready: true}; };
        void 0;
        """)
    }

    func showDesktop() async throws {
        _ = try await self.webView.evaluateJavaScript("document.querySelector('openclaw-app').textContent = 'Desktop'")
    }

    func showDocumentRecovery(_ html: String) async throws {
        _ = try await self.webView.callAsyncJavaScript(
            "document.body.insertAdjacentHTML('beforeend', html)", arguments: ["html": html], in: nil,
            contentWorld: .page)
    }

    func showLegacyConnectionPage() async throws {
        _ = try await self.webView.evaluateJavaScript("""
        delete window.openclawControlUi;
        document.querySelector('openclaw-app').innerHTML = '<main class="connect-splash"><button>Retry</button></main>';
        """)
    }

    func terminateDocument() {
        self.coordinator.webViewWebContentProcessDidTerminate(self.webView)
    }

    func reload() async throws {
        self.navigation = AsyncThrowingStream<WKNavigationResponsePolicy, any Error>.makeStream()
        self.documentState?.reload()
        self.coordinator.reloadIfRequested(in: self.webView)
        var events = self.navigation.stream.makeAsyncIterator()
        guard try await events.next() != nil else { throw CancellationError() }
    }

    func stop() {
        AuthenticatedControlUIWebView.dismantleUIView(self.webView, coordinator: self.coordinator)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        self.coordinator.webView(webView, didStartProvisionalNavigation: navigation)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        self.coordinator.webView(webView, didCommit: navigation)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void)
    {
        let isMainFrame = navigationResponse.isForMainFrame
        self.coordinator.webView(webView, decidePolicyFor: navigationResponse) { policy in
            decisionHandler(policy)
            if isMainFrame, policy == .cancel {
                self.finishLoad(.cancel)
            }
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        self.coordinator.webView(webView, didFinish: navigation)
        self.finishLoad(.allow)
    }

    func webView(
        _ webView: WKWebView,
        didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: any Error)
    {
        self.coordinator.webView(webView, didFailProvisionalNavigation: navigation, withError: error)
        self.navigation.continuation.finish(throwing: error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        self.coordinator.webView(webView, didFail: navigation, withError: error)
        self.navigation.continuation.finish(throwing: error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        self.coordinator.webViewWebContentProcessDidTerminate(webView)
        self.navigation.continuation.finish(throwing: WKError(.webContentProcessTerminated))
    }

    private func finishLoad(_ policy: WKNavigationResponsePolicy) {
        self.navigation.continuation.yield(policy)
        self.navigation.continuation.finish()
    }
}

@MainActor
private final class DashboardCookieFixtureNavigationDelegate: NSObject, WKNavigationDelegate {
    private let coordinator: AuthenticatedControlUIWebViewCoordinator
    private let tls: GatewayTLSParams
    private let selectedPort: Int
    private let foreignPort: Int

    init(
        coordinator: AuthenticatedControlUIWebViewCoordinator,
        tls: GatewayTLSParams,
        selectedPort: Int,
        foreignPort: Int)
    {
        self.coordinator = coordinator
        self.tls = tls
        self.selectedPort = selectedPort
        self.foreignPort = foreignPort
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void)
    {
        self.coordinator.webView(
            webView, decidePolicyFor: navigationAction, decisionHandler: decisionHandler)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void)
    {
        self.coordinator.webView(
            webView, decidePolicyFor: navigationResponse, decisionHandler: decisionHandler)
    }

    func webView(
        _ webView: WKWebView,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping @MainActor @Sendable (
            URLSession.AuthChallengeDisposition, URLCredential?) -> Void)
    {
        let port = challenge.protectionSpace.port
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              challenge.protectionSpace.host == "127.0.0.1",
              let trust = challenge.protectionSpace.serverTrust
        else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        if port == self.selectedPort {
            self.coordinator.webView(webView, didReceive: challenge, completionHandler: completionHandler)
            return
        }
        guard port == self.foreignPort,
              GatewayTLSServerTrust.evaluate(
                  trust: trust,
                  host: challenge.protectionSpace.host,
                  port: port,
                  params: self.tls) == .accept
        else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }
}

@MainActor
private final class AccessCookieInstallFixture {
    var isCurrent = true
    var completion: AuthenticatedControlUIAccessCookieInstaller.Completion?
    var didLoad = false
    var didDelete = false

    func install(_ cookie: HTTPCookie) {
        AuthenticatedControlUIAccessCookieInstaller.install(
            cookie: cookie,
            isCurrent: { self.isCurrent },
            setCookie: { _, completion in self.completion = completion },
            deleteCookie: { _ in self.didDelete = true },
            load: { self.didLoad = true })
    }

    func completeInstallation() {
        self.completion?()
        self.completion = nil
    }
}

/// Re-reads signal-less WebKit and fixture state until it holds. No per-wait deadline: a cold
/// WebContent launch on a loaded simulator took 47.8 s, so a fixed 10 s deadline failed working
/// loads. Swift Testing suites bound a lost signal with their time limit. The CI step does
/// not enable XCTest time limits, so XCTest callers pass their test's one shared `deadline`.
@MainActor
private func waitForDashboardCondition(
    until deadline: ContinuousClock.Instant? = nil,
    _ condition: () -> Bool) async throws
{
    while !condition() {
        if let deadline, ContinuousClock.now >= deadline {
            throw NSError(
                domain: "SettingsHubVisualProofTests",
                code: 3,
                userInfo: [NSLocalizedDescriptionKey: "The test reached its time limit while this wait was pending"])
        }
        try await Task.sleep(for: .milliseconds(50))
    }
}

@MainActor
final class SettingsHubVisualProofTests: XCTestCase {
    /// One limit for the whole test, shared by all of its waits.
    private static let testLimit: Duration = .seconds(5 * 60)

    @MainActor
    func testIngressAuthorizedDashboardEntryPointsLoadTheSelectedGatewayPage() async throws {
        let deadline = ContinuousClock.now.advanced(by: Self.testLimit)
        let registryIsolation = await GatewayRegistryTestIsolation()
        defer { registryIsolation.restore() }
        let instanceID = "settings-ingress-\(UUID().uuidString)"
        let state = try TemporaryOpenClawState(instanceID: instanceID)
        defer { state.restore() }
        let previousAutoConnect = UserDefaults.standard.object(forKey: "gateway.autoconnect")
        defer { UserDefaults.standard.set(previousAutoConnect, forKey: "gateway.autoconnect") }
        UserDefaults.standard.set(false, forKey: "gateway.autoconnect")

        let gateway = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [], tls: true)
        defer { gateway.stop() }
        gateway.acceptedOperatorScopes = ["operator.read", "operator.admin"]
        gateway.requestHandler = { _, method, _ in method == "health" ? ["ok": true] : nil }
        let bodyMarker = "Clawsweeper ingress settings fixture"
        let html = """
        <!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
        <body><main class="openclaw-native-embed">\(bodyMarker)</main><script>
        addEventListener('load', () => window.webkit.messageHandlers.openclawDeviceSettings?.postMessage({type: 'status'}));
        </script></body></html>
        """
        gateway.httpResponse = { request in
            guard ["/settings", "/focus/dashboard/main/~key/native-proof", "/focus/desktop", "/focus/terminal"]
                .contains(request.target) else { return .init(status: 404) }
            guard request.headers["cookie"]?.contains("CF_Authorization=") == true else {
                return .init(status: 401)
            }
            return .init(
                headers: ["Content-Type": "text/html; charset=utf-8"],
                body: Data(html.utf8))
        }

        let origin = try CloudflareAccessOrigin(gateway.url())
        let baseApplication = try CloudflareAccessTestTokens.application()
        let application = CloudflareAccessApplication(
            origin: origin,
            issuer: baseApplication.issuer,
            audience: baseApplication.audience)
        let session = try CloudflareAccessTestTokens().session(
            subject: "settings-ingress-fixture",
            application: application)
        let principal = try CloudflareAccessPrincipal.verified(from: session)
        let stableID = "manual|127.0.0.1|\(gateway.port)"
        let tls = try GatewayTLSParams(
            required: true,
            expectedFingerprint: XCTUnwrap(gateway.fingerprint),
            allowTOFU: false,
            storeKey: nil)
        var config = GatewayConnectConfig(
            url: gateway.url(),
            stableID: stableID,
            tls: tls,
            token: nil,
            bootstrapToken: nil,
            password: nil,
            nodeOptions: GatewayConnectOptions(
                role: "node",
                scopes: [],
                caps: [],
                commands: [],
                permissions: [:],
                clientId: "openclaw-ios",
                clientMode: "node",
                clientDisplayName: "Settings fixture",
                includeDeviceIdentity: true,
                allowStoredDeviceAuth: true,
                deviceAuthGatewayID: stableID),
            ingressAuthorization: nil)
        let expectedURL = try XCTUnwrap(AuthenticatedControlUI.pageURL(
            config: config,
            path: "settings",
            queryItems: []))
        _ = try XCTUnwrap(session.dashboardCookie(for: expectedURL))
        config.ingressAuthorization = GatewayIngressAuthorization(
            origin: origin,
            principal: principal,
            revision: 1,
            registrationID: UUID(),
            headers: { _ in [:] },
            isCurrent: { true },
            dashboardCookie: { url in session.dashboardCookie(for: url) },
            checkResponse: { response in
                guard response.statusCode == 200 else { throw URLError(.badServerResponse) }
            },
            load: { request, operation in try await operation(request) })

        let identity = try XCTUnwrap(DeviceIdentityStore.loadOrCreatePersisted(profile: .primary))
        XCTAssertNil(DeviceAuthStore.loadToken(
            deviceId: identity.deviceId, role: "operator", gatewayID: stableID, profile: .primary))
        let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        var proofStage = "foreground admission"
        do {
            // Match OpenClawApp's initial foreground delivery before its Gateway controller connects.
            model.setScenePhase(.active)
            XCTAssertFalse(model.isBackgrounded)
            // Trusted-proxy operator admission can grant admin without issuing a reusable device token.
            model.applyGatewayConnectConfig(config)
            proofStage = "waiting for native operator admission"
            try await waitForDashboardCondition(until: deadline) { model.isOperatorGatewayConnected }
            proofStage = "reading admitted native route"
            let admittedRoute = await model.operatorSession.currentRoute()
            let operatorRoute = try XCTUnwrap(admittedRoute)
            proofStage = "reading accepted native scopes"
            let acceptedScopes = await model.operatorSession.currentOperatorScopes(ifCurrentRoute: operatorRoute)
            XCTAssertEqual(acceptedScopes, Set(["operator.read", "operator.admin"]))
            XCTAssertNil(DeviceAuthStore.loadToken(
                deviceId: identity.deviceId, role: "operator", gatewayID: stableID, profile: .primary))
            proofStage = "projecting accepted admin scope into Settings"
            guard model.isOperatorGatewayConnected, model.hasOperatorAdminScope else {
                throw NSError(
                    domain: "SettingsHubVisualProofTests",
                    code: 2,
                    userInfo: [
                        NSLocalizedDescriptionKey: "An accepted native admin hello must enable Settings without a persisted device token",
                    ])
            }
            let appearanceModel = AppAppearanceModel()
            let gatewayController = GatewayConnectionController(appModel: model, startDiscovery: false)
            let sessionURL = try XCTUnwrap(SessionDashboardScreen.dashboardURL(
                config: config, sessionKey: "agent:main:native-proof"))
            let desktopURL = try XCTUnwrap(ControlUIHubPage.desktop(source: nil, session: nil).url(config: config))
            let terminalURL = try XCTUnwrap(ControlUIHubPage.terminal.url(config: config))
            let entryPoints: [(String, URL, AnyView)] = [
                ("settings-advanced", expectedURL, AnyView(SettingsHubScreen(navigationPath: .constant([.advanced]))
                        .environment(model)
                        .environment(appearanceModel)
                        .preferredColorScheme(.light))),
                ("dashboard-page", expectedURL, AnyView(DashboardPageScreen(path: "settings", title: "Settings")
                        .environment(model)
                        .environment(appearanceModel)
                        .preferredColorScheme(.light))),
                ("session-dashboard", sessionURL, AnyView(SessionDashboardScreen(
                    sessionKey: "agent:main:native-proof", agentId: "main")
                    .environment(model)
                    .preferredColorScheme(.light))),
                ("desktop", desktopURL, AnyView(ControlUIHubScreen(page: .desktop(source: nil, session: nil))
                        .environment(model)
                        .preferredColorScheme(.light))),
                ("terminal", terminalURL, AnyView(ControlUIHubScreen(page: .terminal)
                        .environment(model)
                        .preferredColorScheme(.light))),
            ]

            var failures: [String] = []
            for (name, pageURL, rootView) in entryPoints {
                proofStage = "loading \(name)"
                do {
                    try await self.assertIngressDashboardLoaded(
                        rootView: rootView.environment(gatewayController),
                        expectedURL: pageURL,
                        bodyMarker: bodyMarker,
                        gateway: gateway,
                        checksSignInGuidance: name == "dashboard-page",
                        attachmentName: "settings-ingress-\(name)",
                        deadline: deadline)
                } catch {
                    failures.append("\(name): \(error)")
                }
            }
            XCTAssertTrue(failures.isEmpty, failures.joined(separator: "; "))

            proofStage = "disconnecting admitted admin route"
            model.disconnectGateway()
            await model.waitForGatewaySessionResetIfNeeded()
            XCTAssertFalse(model.hasOperatorAdminScope)
            XCTAssertFalse(model.isOperatorGatewayConnected)

            gateway.acceptedOperatorScopes = ["operator.read"]
            model.applyGatewayConnectConfig(config)
            proofStage = "waiting for limited operator admission"
            try await waitForDashboardCondition(until: deadline) { model.isOperatorGatewayConnected }
            proofStage = "reading admitted limited route"
            let limitedRoute = await model.operatorSession.currentRoute()
            let limitedOperatorRoute = try XCTUnwrap(limitedRoute)
            let limitedScopes = await model.operatorSession.currentOperatorScopes(ifCurrentRoute: limitedOperatorRoute)
            XCTAssertEqual(limitedScopes, Set(["operator.read"]))
            XCTAssertFalse(model.hasOperatorAdminScope)
            XCTAssertFalse(SettingsHubScreen.usesDashboard(
                isOperatorConnected: model.isOperatorGatewayConnected,
                hasOperatorAdminScope: model.hasOperatorAdminScope,
                isDemoMode: false,
                isScreenshotMode: false))
            XCTAssertNil(DeviceAuthStore.loadToken(
                deviceId: identity.deviceId, role: "operator", gatewayID: stableID, profile: .primary))
        } catch {
            XCTFail("Native Settings proof failed at \(proofStage); " +
                "taskCancelled=\(Task.isCancelled), operatorConnected=\(model.isOperatorGatewayConnected), " +
                "admin=\(model.hasOperatorAdminScope), errorType=\(type(of: error))")
            model.disconnectGateway()
            await model.waitForGatewaySessionResetIfNeeded()
            throw error
        }
        model.disconnectGateway()
        await model.waitForGatewaySessionResetIfNeeded()
    }

    @MainActor
    private func assertIngressDashboardLoaded(
        rootView: some View,
        expectedURL: URL,
        bodyMarker: String,
        gateway: NativeGatewayWebSocketFixture,
        checksSignInGuidance: Bool,
        attachmentName: String,
        deadline: ContinuousClock.Instant) async throws
    {
        let controller = UIHostingController(rootView: rootView)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first)
        let previousKeyWindow = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        defer {
            window.rootViewController = nil
            window.isHidden = true
            previousKeyWindow?.makeKeyAndVisible()
        }
        controller.view.setNeedsLayout()
        controller.view.layoutIfNeeded()

        do {
            try await waitForDashboardCondition(until: deadline) {
                guard let webView = Self.findWebView(in: controller.view) else { return false }
                return webView.url == expectedURL && !webView.isLoading
            }
            let webView = try XCTUnwrap(Self.findWebView(in: controller.view))
            guard webView.url == expectedURL else {
                throw URLError(.badURL)
            }
            let body = try await webView.evaluateJavaScript("document.body.textContent") as? String ?? ""
            guard body.contains(bodyMarker) else {
                throw URLError(.cannotParseResponse)
            }
            guard let request = gateway.requests.first(where: { $0.target == expectedURL.path }),
                  request.headers["cookie"]?.contains("CF_Authorization=") == true
            else {
                throw URLError(.userAuthenticationRequired)
            }
            var signInGuidanceVisible: (() -> Bool)?
            if checksSignInGuidance {
                let bar = try XCTUnwrap(sequence(first: webView as UIResponder, next: { $0.next })
                    .compactMap { ($0 as? UINavigationController)?.navigationBar }.first)
                let displaced = { webView.convert(webView.bounds, to: bar).minY > bar.bounds.maxY + 1 }
                try await waitForDashboardCondition(until: deadline, displaced)
                signInGuidanceVisible = displaced
            }
            let reply = try await webView.callAsyncJavaScript(
                """
                const reply = await window.webkit.messageHandlers.OpenClawNativeGatewayAuth.postMessage({
                  id: 'native-settings-fixture', nonce: 'settings-nonce', signedAt: 1700000000000
                });
                return reply.result;
                """,
                arguments: [:],
                in: nil,
                contentWorld: .page)
            let authorization = try XCTUnwrap(reply as? [String: Any])
            XCTAssertEqual(authorization["auth"] as? [String: String], [:])
            XCTAssertEqual(authorization["scopes"] as? [String], ["operator.admin", "operator.read"])
            let device = try XCTUnwrap(authorization["device"] as? [String: Any])
            XCTAssertEqual(device["nonce"] as? String, "settings-nonce")
            XCTAssertFalse(try XCTUnwrap(device["signature"] as? String).isEmpty)
            try await self.attach(controller.view, named: attachmentName, webView: webView)
            if let signInGuidanceVisible {
                XCTAssertFalse(
                    signInGuidanceVisible(),
                    "A page that requests native sign-in must regain the banner space")
                webView.reload()
                try await waitForDashboardCondition(until: deadline, signInGuidanceVisible)
                _ = try await webView.evaluateJavaScript(
                    "window.dispatchEvent(new Event('openclaw:native-gateway-auth-ready'))")
                try await waitForDashboardCondition(until: deadline) { !signInGuidanceVisible() }
            }
        } catch {
            try? await self.attach(
                controller.view,
                named: "\(attachmentName)-failure",
                webView: Self.findWebView(in: controller.view))
            throw error
        }
    }

    func testOlderDashboardShowsNativeGatewayUpgradeBanner() async throws {
        let deadline = ContinuousClock.now.advanced(by: Self.testLimit)
        let html = """
        <!doctype html><html><meta name="viewport" content="width=device-width, initial-scale=1">
        <body style="font: 17px -apple-system; padding: 24px; color: #222; background: white">
        <h1>Settings</h1><p>Manage your Gateway preferences.</p></body></html>
        """
        let fixture = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [])
        fixture.httpResponse = { _ in
            .init(
                headers: ["Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store"],
                body: Data(html.utf8))
        }
        defer { fixture.stop() }
        let fixtureURL = try XCTUnwrap(URL(string: "http://127.0.0.1:\(fixture.port)/settings"))

        let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        let gatewayController = GatewayConnectionController(appModel: model, startDiscovery: false)
        let compatibility = DashboardEmbedCompatibility()
        let root = NavigationStack {
            EmbeddedDashboardContent(
                appModel: model,
                appearanceModel: AppAppearanceModel(),
                gatewayController: gatewayController,
                url: fixtureURL,
                config: nil,
                openPanel: { _ in },
                embedCompatibility: compatibility,
                openGateway: {})
                .navigationTitle("Settings")
                .navigationBarTitleDisplayMode(.inline)
        }
        .preferredColorScheme(.light)
        let controller = UIHostingController(rootView: root)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previousKeyWindow = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            previousKeyWindow?.makeKeyAndVisible()
        }
        controller.view.setNeedsLayout()
        controller.view.layoutIfNeeded()

        var originalFrame: CGRect?
        var originalView: WKWebView?
        var bodyText = "not evaluated"
        do {
            try await waitForDashboardCondition(until: deadline) {
                guard let webView = Self.findWebView(in: controller.view) else { return false }
                return webView.url == fixtureURL && !webView.isLoading
            }
            let webView = try XCTUnwrap(Self.findWebView(in: controller.view))
            originalView = webView
            let frame = webView.convert(webView.bounds, to: controller.view)
            originalFrame = frame
            bodyText = try await webView.evaluateJavaScript("document.body.textContent") as? String ?? ""
            guard bodyText.contains("Manage your Gateway preferences.") else {
                throw URLError(.cannotParseResponse)
            }
            XCTAssertFalse(compatibility.needsGatewayUpgrade)
            try await self.attach(
                controller.view, named: "settings-older-dashboard-before-upgrade-banner", webView: webView)

            try await waitForDashboardCondition(until: deadline) {
                controller.view.setNeedsLayout()
                controller.view.layoutIfNeeded()
                return compatibility.needsGatewayUpgrade &&
                    webView.convert(webView.bounds, to: controller.view).minY > frame.minY + 40
            }
            try await self.attach(
                controller.view, named: "settings-older-dashboard-after-native-upgrade-banner", webView: webView)
            XCTAssertGreaterThan(webView.convert(webView.bounds, to: controller.view).minY, frame.minY + 40)
            try await waitForDashboardCondition(until: deadline) { fixture.activeConnectionCount == 0 }
        } catch {
            let currentView = Self.findWebView(in: controller.view)
            let currentFrame = currentView.map { $0.convert($0.bounds, to: controller.view) }
            let diagnostics = [
                "needsGatewayUpgrade=\(compatibility.needsGatewayUpgrade)",
                "originalFrame=\(String(describing: originalFrame))",
                "currentFrame=\(String(describing: currentFrame))",
                "originalWebView=\(String(describing: originalView.map(ObjectIdentifier.init)))",
                "currentWebView=\(String(describing: currentView.map(ObjectIdentifier.init)))",
                "url=\(currentView?.url?.absoluteString ?? "nil")",
                "loading=\(currentView?.isLoading == true)",
                "HTTP requests=\(fixture.requests.count)",
                "body=\(bodyText.prefix(300))",
            ].joined(separator: "; ")
            try? await self.attach(controller.view, named: "settings-older-dashboard-native-banner-failure")
            XCTFail("Dashboard visual proof failed: \(error). \(diagnostics)")
        }
    }

    private func attach(_ view: UIView, named name: String, webView: WKWebView? = nil) async throws {
        view.setNeedsLayout()
        view.layoutIfNeeded()
        let webSnapshot = try await webView?.takeSnapshot(configuration: nil)
        let image = UIGraphicsImageRenderer(size: view.bounds.size).image { _ in
            view.drawHierarchy(in: view.bounds, afterScreenUpdates: true)
            // WebKit draws in a remote layer; composite its real snapshot over the native hierarchy.
            if let webSnapshot, let webView {
                webSnapshot.draw(in: webView.convert(webView.bounds, to: view))
            }
        }
        let attachment = XCTAttachment(image: image)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private static func findWebView(in view: UIView) -> WKWebView? {
        if let webView = view as? WKWebView {
            return webView
        }
        return view.subviews.lazy.compactMap { Self.findWebView(in: $0) }.first
    }
}

@MainActor
private final class DashboardDocumentFixture: NSObject, WKNavigationDelegate {
    let url = URL(string: "https://gateway.example/settings")!
    let webView: WKWebView
    private var loaded: CheckedContinuation<WKNavigation, any Error>?

    override init() {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        self.webView = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        self.webView.navigationDelegate = self
    }

    isolated deinit { self.webView.removeFromSuperview() }

    func load(hasEmbedMarker: Bool) async throws -> WKNavigation {
        // A cold navigation can outlast WebKit's temporary foreground priority for an offscreen view.
        let windows = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }
        let window = try #require(windows.first)
        self.webView.frame = window.bounds
        window.addSubview(self.webView)

        return try await withCheckedThrowingContinuation { continuation in
            self.loaded = continuation
            let marker = hasEmbedMarker ? "openclaw-native-embed" : "legacy-dashboard"
            self.webView.loadHTMLString(
                "<html><body><main class='\(marker)'>Settings</main></body></html>",
                baseURL: self.url)
        }
    }

    func webView(_: WKWebView, didFinish navigation: WKNavigation!) {
        if let navigation {
            self.loaded?.resume(returning: navigation)
        } else {
            self.loaded?.resume(throwing: URLError(.unknown))
        }
        self.loaded = nil
    }

    func webView(_: WKWebView, didFail _: WKNavigation!, withError error: any Error) {
        self.loaded?.resume(throwing: error)
        self.loaded = nil
    }

    func webView(_: WKWebView, didFailProvisionalNavigation _: WKNavigation!, withError error: any Error) {
        self.loaded?.resume(throwing: error)
        self.loaded = nil
    }
}
