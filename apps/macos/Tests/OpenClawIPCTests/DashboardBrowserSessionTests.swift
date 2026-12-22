import AppKit
import Foundation
import OpenClawKit
import Testing
import WebKit
@testable import OpenClaw

@MainActor
private final class DashboardCookieNavigationObserver: NSObject, WKNavigationDelegate {
    private(set) var navigationCount = 0
    private(set) var cookiesAtNavigation: [HTTPCookie]?

    func webView(
        _ webView: WKWebView,
        decidePolicyFor _: WKNavigationAction,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void)
    {
        self.navigationCount += 1
        Task { @MainActor in
            self.cookiesAtNavigation = await webView.configuration.websiteDataStore.httpCookieStore.allCookies()
            // Observe admission without making any network request to the synthetic origin.
            decisionHandler(.cancel)
        }
    }
}

@Suite(.serialized, .testWaitLimit)
@MainActor
struct DashboardBrowserSessionTests {
    private func session(
        _ token: String,
        subject: String = "fixture-account",
        expiresAt: Date = .fixtureSessionExpiry) throws -> GatewayBrowserSession
    {
        try GatewayBrowserSession(
            origin: #require(URL(string: "https://gateway.example/")),
            issuer: #require(URL(string: "https://identity.cloudflareaccess.com/")),
            audience: "dashboard-fixture",
            subject: subject,
            token: token,
            expiresAt: expiresAt)
    }

    @Test func `temporary storage signal survives dashboard script refresh`() throws {
        let store = DashboardBrowserSessionStore(dataStore: .nonPersistent())
        let lease = try store.lease(for: self.session("temporary-store"))
        let url = try #require(URL(string: "https://gateway.example/control/"))
        let controller = self.controller(url: url, store: store, lease: lease)
        defer { controller.closeDashboard() }
        controller.refreshNativeScripts()
        let scripts = controller.webView.configuration.userContentController.userScripts
            .filter { $0.source.contains("__OPENCLAW_TEMPORARY_WEBKIT_STORAGE__") }
        #expect(scripts.count == 1)
        let script = try #require(scripts.first)
        #expect(script.isForMainFrameOnly)
        #expect(script.injectionTime == .atDocumentStart)
        #expect(script.source.contains("gateway.example"))
    }

    @Test func `browser sign-in cookie is installed before the first dashboard navigation`() async throws {
        let session = try self.session("first-session")
        let store = DashboardBrowserSessionStore(dataStore: .nonPersistent())
        let lease = store.lease(for: session)
        let url = try #require(URL(string: "https://gateway.example/control/"))
        let controller = self.controller(url: url, store: store, lease: lease)
        defer { controller.closeDashboard() }
        let observer = DashboardCookieNavigationObserver()
        controller.webView.navigationDelegate = observer

        controller.show(url: url, auth: controller.auth)
        try await TestWait.state("navigation cookies") {
            observer.cookiesAtNavigation != nil
        }
        let cookies = try #require(observer.cookiesAtNavigation)
        let cookie = try #require(cookies.first { $0.name == "CF_Authorization" })
        #expect(observer.navigationCount == 1)
        #expect(cookie.value == "first-session")
        #expect(cookie.isSecure)
        #expect(cookie.isHTTPOnly)
        #expect(cookie.domain == "gateway.example")
        #expect(controller.webView.configuration.userContentController.userScripts
            .allSatisfy { !$0.source.contains("first-session") })
        try controller.nativeBrowser.open(
            tabId: "mac-private",
            url: #require(URL(string: "about:blank")),
            sessionKey: "")
        let readingStore = try #require(controller.nativeBrowser.webView(for: "mac-private"))
            .configuration.websiteDataStore
        #expect(readingStore !== store.dataStore)
        #expect(!readingStore.isPersistent)
        #expect(await readingStore.httpCookieStore.allCookies().isEmpty)
    }

    @Test(arguments: [false, true])
    func `closing or replacing a window cancels navigation awaiting its cookie`(_ replacing: Bool) async throws {
        let session = try self.session("closed-session")
        let store = DashboardBrowserSessionStore(dataStore: .nonPersistent())
        let lease = store.lease(for: session)
        let url = try #require(URL(string: "https://gateway.example/control/"))
        let controller = self.controller(url: url, store: store, lease: lease)
        let observer = DashboardCookieNavigationObserver()
        controller.webView.navigationDelegate = observer
        controller.show(url: url, auth: controller.auth)
        if replacing {
            controller.detachWindowForReplacement()?.close()
        } else {
            controller.closeDashboard()
        }

        try await lease.prepare(for: url, in: controller.webView.configuration.userContentController)
        // Drain the cancelled navigation task after WebKit acknowledges the cookie.
        await Task.yield()
        #expect(observer.navigationCount == 0)
        #expect(controller.webView.url == nil)
        #expect(!controller.isWindowOpen)
    }

    @Test func `same account renewal updates retained leases and cookies without clearing website data`() async throws {
        let store = DashboardBrowserSessionStore(dataStore: .nonPersistent())
        let previous = try self.session("previous-session")
        let next = try self.session("renewed-session", expiresAt: previous.expiresAt.addingTimeInterval(3600))
        let lease = store.lease(for: previous)
        try await lease.prepare(for: previous.origin, in: WKUserContentController())
        let preference = try #require(HTTPCookie(properties: [
            .name: "ui-theme", .value: "dark", .originURL: previous.origin, .path: "/",
        ]))
        await store.dataStore.httpCookieStore.setCookie(preference)
        let openedDuringRenewal = store.lease(for: next)

        try await store.renewSession(previous: previous, next: next, ifCurrent: { true })

        #expect(lease.isCurrent)
        #expect(lease.session == next)
        #expect(openedDuringRenewal.isCurrent)
        #expect(openedDuringRenewal.session == next)
        try await lease.prepare(for: next.origin, in: WKUserContentController())
        let cookies = await store.dataStore.httpCookieStore.allCookies()
        let renewed = try #require(cookies.first { $0.name == "CF_Authorization" })
        #expect(renewed.value == "renewed-session")
        let cookieExpiry = try #require(renewed.expiresDate)
        #expect(abs(cookieExpiry.timeIntervalSince(next.expiresAt)) < 1)
        #expect(cookies.first { $0.name == "ui-theme" }?.value == "dark")
    }

    @Test(arguments: [false, true])
    func `renewal rejects changed accounts and retired attempts without disturbing the current session`(
        retiredAttempt: Bool) async throws
    {
        let store = DashboardBrowserSessionStore(dataStore: .nonPersistent())
        let previous = try self.session("current-session")
        let next = try self.session("rejected-session", subject: retiredAttempt ? previous.subject : "other-account")
        let lease = store.lease(for: previous)
        try await lease.prepare(for: previous.origin, in: WKUserContentController())

        await #expect(throws: GatewayBrowserSessionError.superseded) {
            try await store.renewSession(previous: previous, next: next, ifCurrent: { !retiredAttempt })
        }

        #expect(lease.isCurrent)
        #expect(lease.session == previous)
        try await lease.prepare(for: previous.origin, in: WKUserContentController())
        #expect(await store.dataStore.httpCookieStore.allCookies().map(\.value) == ["current-session"])
    }

    @Test func `a failed cookie renewal leaves valid dashboard navigation usable`() async throws {
        let store = DashboardBrowserSessionStore(dataStore: .nonPersistent())
        let previous = try self.session("still-valid")
        let expired = try self.session("expired-renewal", expiresAt: Date(timeIntervalSince1970: 10000))
        let lease = store.lease(for: previous)
        try await lease.prepare(for: previous.origin, in: WKUserContentController())

        await #expect(throws: GatewayBrowserSessionError.expired) {
            try await store.renewSession(previous: previous, next: expired, ifCurrent: { true })
        }

        #expect(lease.isCurrent)
        #expect(lease.session == previous)
        try await lease.prepare(for: previous.origin, in: WKUserContentController())
        #expect(await store.dataStore.httpCookieStore.allCookies().map(\.value) == ["still-valid"])
    }

    @Test func `profile stores isolate accounts and replacement retires an older cookie write`() async throws {
        let first = DashboardBrowserSessionStore(dataStore: .nonPersistent())
        let second = DashboardBrowserSessionStore(dataStore: .nonPersistent())
        let oldSession = try session("old-account")
        let newSession = try session("new-account", subject: "replacement-account")
        let otherSession = try session("other-profile")
        let stale = first.lease(for: oldSession)
        let current = first.lease(for: newSession)
        let other = second.lease(for: otherSession)

        await #expect(throws: GatewayBrowserSessionError.superseded) {
            try await stale.prepare(for: oldSession.origin, in: WKUserContentController())
        }
        try await current.prepare(for: newSession.origin, in: WKUserContentController())
        try await other.prepare(for: otherSession.origin, in: WKUserContentController())
        #expect(await first.dataStore.httpCookieStore.allCookies().map(\.value) == ["new-account"])
        #expect(await second.dataStore.httpCookieStore.allCookies().map(\.value) == ["other-profile"])

        let preference = try #require(HTTPCookie(properties: [
            .name: "ui-theme", .value: "dark", .originURL: newSession.origin, .path: "/",
        ]))
        await first.dataStore.httpCookieStore.setCookie(preference)
        first.invalidate()
        let renewal = try self.session("renewed-account", subject: "replacement-account")
        let renewalLease = first.lease(for: renewal)
        try await renewalLease.prepare(for: renewal.origin, in: WKUserContentController())
        first.expire(newSession)
        first.expire(renewal)
        #expect(renewalLease.isCurrent)
        #expect(await first.dataStore.httpCookieStore.allCookies().first {
            $0.name == "CF_Authorization"
        }?.value == "renewed-account")
        #expect(await first.dataStore.httpCookieStore.allCookies().first { $0.name == "ui-theme" }?.value == "dark")
        let replacement = try self.session("different-account", subject: "another-account")
        try await first.lease(for: replacement).prepare(for: replacement.origin, in: WKUserContentController())
        #expect(await first.dataStore.httpCookieStore.allCookies().contains { $0.name == "ui-theme" } == false)
        await first.dataStore.httpCookieStore.setCookie(preference)
        first.removeData()
        try await first.lease(for: nil).prepare(for: newSession.origin, in: WKUserContentController())
        await #expect(throws: GatewayBrowserSessionError.superseded) {
            try await current.prepare(for: newSession.origin, in: WKUserContentController())
        }
        #expect(await first.dataStore.httpCookieStore.allCookies().isEmpty)
        #expect(await second.dataStore.httpCookieStore.allCookies().map(\.value) == ["other-profile"])
    }

    @Test func `manual profile changes fence a first open and retain the existing browser store`() async throws {
        try await TestIsolation.withIsolatedState {
            let server = try await DashboardHTTPFixture.start()
            defer { server.stop() }
            let source = GatewayConnectionEndpointSource(url: server.websocketURL(), token: "before")
            let fixture = try DashboardIdentityFixture(announcement: nil, source: source)
            let lookup = DashboardWindowOwnershipPresentationGate()
            let primaryStore = WKWebsiteDataStore.nonPersistent()
            var profileName = "first-open"
            let target = DashboardGatewayTarget.profile("first-open")
            let manager = DashboardManager._testMake(
                websiteDataStore: primaryStore,
                connectionProvider: { _ in fixture.connection },
                browserIdentityURLProvider: { _, _ in
                    await lookup.waitForRelease()
                    return nil
                },
                observeGatewayChanges: true,
                profileEndpointProvider: { _ in source.snapshot() },
                gatewayEntriesProvider: { ["first-open", "same-origin"].map {
                    DashboardGatewayEntry(
                        id: "profile:\($0)",
                        name: $0 == "first-open" ? profileName : $0,
                        kind: "remote",
                        isPrimary: false,
                        canPromote: false,
                        health: .unknown)
                } })
            let pending = Task { @MainActor in await manager._testOpenWindow(for: target) }
            await lookup.waitUntilRequested()
            source.setEndpoint(.init(
                config: (url: server.websocketURL(), token: "after", password: nil), routeAuthority: nil))
            NotificationCenter.default.post(
                name: MacGatewayProfileStore.didChangeNotification,
                object: nil,
                userInfo: [MacGatewayProfileStore.changedProfileIDKey: "first-open"])
            await lookup.release()
            await pending.value

            let result: Result<Void, Error>
            do {
                let opened = try #require(manager._testAuxiliaryWindows().first?.controller)
                #expect(opened.auth.token == "after")
                #expect(opened.webView.configuration.websiteDataStore === primaryStore)
                await manager._testOpenWindow(for: target)
                await manager._testOpenWindow(for: .profile("same-origin"))
                let windows = manager._testAuxiliaryWindows()
                let sameProfile = windows.filter { $0.target == target }
                #expect(sameProfile.count == 2)
                #expect(sameProfile.allSatisfy {
                    $0.controller.webView.configuration.websiteDataStore === opened.webView.configuration
                        .websiteDataStore
                })
                let other = try #require(windows.first { $0.target != target }?.controller)
                #expect(other.webView.configuration.websiteDataStore === primaryStore)
                try await TestWait.state("profile page content") {
                    await (try? opened.webView.evaluateJavaScript("document.body.innerText")) as? String == "Ready"
                }
                _ = try await opened.webView.evaluateJavaScript(
                    "document.body.innerText = 'Before save'; localStorage.setItem('ui-theme', 'dark')")
                profileName = "Renamed"
                NotificationCenter.default.post(
                    name: MacGatewayProfileStore.didChangeNotification,
                    object: nil,
                    userInfo: [MacGatewayProfileStore.changedProfileIDKey: "first-open"])
                try await TestWait.state("renamed profile snapshot") {
                    opened.gatewaySnapshot?.gateways.first(where: { $0.id == target.bridgeID })?.name == "Renamed"
                }
                #expect(opened.gatewaySnapshot?.gateways.first { $0.id == target.bridgeID }?.name == "Renamed")
                #expect(try await opened.webView
                    .evaluateJavaScript("document.body.innerText") as? String == "Before save")
                #expect(try await opened.webView
                    .evaluateJavaScript("localStorage.getItem('ui-theme')") as? String == "dark")
                #expect(opened.isWindowOpen)

                result = .success(())
            } catch {
                result = .failure(error)
            }
            manager.close()
            await fixture.connection.shutdown()
            try result.get()
        }
    }

    private func controller(
        url: URL,
        store: DashboardBrowserSessionStore,
        lease: DashboardBrowserSessionStore.Lease) -> DashboardWindowController
    {
        DashboardWindowController(
            url: url,
            auth: .browserIdentity(gatewayUrl: "wss://gateway.example/control/"),
            websiteDataStore: store.dataStore,
            browserSessionLease: lease,
            windowAutosaveName: "",
            requestBrowserProfileImportOffer: { _ in false })
    }

    @Test(arguments: [false, true])
    func `only browser sign-in profiles use an isolated website store`(_ browserSignIn: Bool) async throws {
        let tls = try await DashboardTLSFixture()
        let server = try await DashboardHTTPFixture.start(tlsIdentity: tls.identity)
        defer { server.stop() }
        let session = try GatewayBrowserSession(
            origin: server.url(),
            issuer: #require(URL(string: "https://issuer.example/")),
            audience: "fixture",
            subject: "account",
            token: "synthetic",
            expiresAt: .fixtureSessionExpiry)
        let existingStore = WKWebsiteDataStore.nonPersistent()
        let manager = DashboardManager._testMake(
            websiteDataStore: existingStore,
            profileEndpointProvider: { _ in .init(
                config: (url: server.websocketURL(), token: "manual-token", password: nil),
                routeAuthority: nil,
                browserSession: browserSignIn ? session : nil)
            })
        defer { manager.close() }
        await manager._testOpenWindow(for: .profile("storage-owner"))
        let controller = try #require(manager._testAuxiliaryWindows().first?.controller)
        #expect((controller.webView.configuration.websiteDataStore === existingStore) == !browserSignIn)
    }

    @Test func `browser-only setup reopens its Gateway without configuring machine integrations`() async throws {
        try await TestIsolation.withIsolatedState(defaults: [connectionModeKey: "unconfigured"]) {
            let server = try await DashboardHTTPFixture.start()
            defer { server.stop() }
            let state = AppStateStore.shared
            let previousMode = state.connectionMode
            state.connectionMode = .unconfigured
            defer { state.connectionMode = previousMode }
            for _ in 0..<2 {
                let manager = DashboardManager._testMake(
                    primaryEndpointProvider: { _ in throw URLError(.cannotConnectToHost) },
                    profileEndpointProvider: { _ in .init(
                        config: (url: server.websocketURL(), token: "personal-route", password: nil),
                        routeAuthority: nil)
                    },
                    gatewayEntriesProvider: { [.init(
                        id: "profile:only",
                        name: "Saved",
                        kind: "remote",
                        isPrimary: false,
                        canPromote: false,
                        health: .unknown)] })
                defer { manager.close() }
                try await manager.show()
                let first = try #require(manager._testController())
                #expect(manager._testMainTarget() == .profile("only"))
                #expect(first.auth.token == "personal-route")
                first.closeDashboard()
                try await manager.show()
                #expect(manager._testController()?.isWindowOpen == true)
                #expect(manager._testMainTarget() == .profile("only"))
                #expect(state.connectionMode == .unconfigured)
                manager.close()
            }
        }
    }

    @Test func `removal closes every profile window and fences a pending open`() async throws {
        let server = try await DashboardHTTPFixture.start()
        defer { server.stop() }
        let lookup = DashboardWindowOwnershipPresentationGate(released: true)
        let connection = GatewayConnection(testEndpointProvider: { throw CancellationError() })
        let manager = DashboardManager._testMake(
            connectionProvider: { _ in connection },
            observeGatewayChanges: true,
            profileEndpointProvider: { _ in
                await lookup.waitForRelease()
                return .init(config: (url: server.websocketURL(), token: "saved", password: nil), routeAuthority: nil)
            },
            gatewayEntriesProvider: { [.init(
                id: "profile:removed",
                name: "Saved",
                kind: "remote",
                isPrimary: false,
                canPromote: false,
                health: .unknown)] })
        defer { manager.close() }
        await manager._testOpenWindow(for: .profile("removed"))
        await manager._testOpenWindow(for: .profile("removed"))
        let windows = manager._testAuxiliaryWindows().map(\.controller)
        #expect(windows.count == 2)
        await lookup.hold()
        let pending = Task { @MainActor in await manager._testOpenWindow(for: .profile("removed")) }
        await lookup.waitUntilRequested()
        let removalID = self.postRemoval(profileID: "removed")
        try await manager.finishGatewayRemoval(profileID: "removed", removalID: removalID)
        await lookup.release()
        await pending.value
        #expect(manager._testAuxiliaryWindows().isEmpty)
        #expect(windows.allSatisfy { !$0.isWindowOpen && !$0.canDeliverNativeCommands })
        NotificationCenter.default.post(
            name: MacGatewayProfileStore.didChangeNotification,
            object: nil,
            userInfo: [MacGatewayProfileStore.changedProfileIDKey: "removed"])
        await manager._testOpenWindow(for: .profile("removed"))
        let successor = try #require(manager._testAuxiliaryWindows().first?.controller)
        try await manager.finishGatewayRemoval(profileID: "removed", removalID: removalID)
        #expect(successor.isWindowOpen)
        await connection.shutdown()
    }

    @Test func `removal clears a persisted browser session before any window opens in this process`() async throws {
        let profileID = "forgotten-\(UUID().uuidString)"
        let identifier = DashboardBrowserSessionStore.identifier(
            profileID: profileID, registryNamespace: MacGatewayProfileStore.service)

        do {
            try await self.verifyPersistedSessionRemoval(profileID: profileID, identifier: identifier)
        } catch {
            do {
                try await WKWebsiteDataStore.remove(forIdentifier: identifier)
            } catch {
                Issue.record(error, "Could not remove the test's persistent WebKit store")
            }
            throw error
        }
        try await WKWebsiteDataStore.remove(forIdentifier: identifier)
    }

    private func verifyPersistedSessionRemoval(profileID: String, identifier: UUID) async throws {
        // Release both owners before removing the store directory: WebKit rejects
        // removal while a live data store still owns its network session.
        let store = WKWebsiteDataStore(forIdentifier: identifier)
        let session = try self.session("previous-process")
        try await store.httpCookieStore.setCookie(session.cookie())
        let connection = GatewayConnection(testEndpointProvider: { throw CancellationError() })
        let manager = DashboardManager._testMake(
            websiteDataStore: .default(),
            connectionProvider: { _ in connection },
            observeGatewayChanges: true)
        defer { manager.close() }
        let removalID = self.postRemoval(profileID: profileID)
        try await manager.finishGatewayRemoval(profileID: profileID, removalID: removalID)
        #expect(await store.httpCookieStore.allCookies().isEmpty)
        #expect(manager._testController() == nil)
        #expect(manager._testAuxiliaryWindows().isEmpty)
        await connection.shutdown()
    }

    @Test func `named app registries isolate persisted cookies for the same Gateway`() async throws {
        let service = "openclaw.browser-isolation-test.\(UUID().uuidString)"
        let identifiers = ["work", "personal"].map { name in
            DashboardBrowserSessionStore.identifier(
                profileID: "same-gateway",
                registryNamespace: AppProfile(environment: ["OPENCLAW_PROFILE": name]).keychainService(base: service))
        }
        let result: Result<Void, Error>
        do {
            try await self.verifyIsolatedRegistryCookies(identifiers)
            result = .success(())
        } catch {
            result = .failure(error)
        }
        // The helper releases every store owner before WebKit removes its directory.
        for identifier in Set(identifiers) {
            do {
                try await WKWebsiteDataStore.remove(forIdentifier: identifier)
            } catch {
                Issue.record(error, "Could not remove the test's isolated WebKit store")
            }
        }
        try result.get()
    }

    @Test func `registry principal restores cookie-free preferences and respects pending removal`() async throws {
        let namespace = "cold-browser-registry-\(UUID().uuidString)"
        let identifier = DashboardBrowserSessionStore.identifier(profileID: "gateway", registryNamespace: namespace)
        let result: Result<Void, Error>
        do {
            try await self.verifyColdPrincipalRestore(namespace: namespace, identifier: identifier)
            result = .success(())
        } catch {
            result = .failure(error)
        }
        try await WKWebsiteDataStore.remove(forIdentifier: identifier)
        try result.get()
    }

    private func verifyColdPrincipalRestore(namespace: String, identifier: UUID) async throws {
        let dataStore = WKWebsiteDataStore(forIdentifier: identifier)
        let session = try self.session("current-keychain-session")
        let preference = try #require(HTTPCookie(properties: [
            .name: "ui-theme", .value: "dark", .originURL: session.origin, .path: "/",
        ]))
        await dataStore.httpCookieStore.setCookie(preference)
        let owner = DashboardBrowserSessionStore.persistent(
            profileID: "gateway", registryNamespace: namespace, currentSession: session)
        try await owner.lease(for: session).prepare(for: session.origin, in: WKUserContentController())
        #expect(await dataStore.httpCookieStore.allCookies().first { $0.name == "ui-theme" }?.value == "dark")
        owner.removeData()
        let reopened = DashboardBrowserSessionStore.persistent(
            profileID: "gateway", registryNamespace: namespace, currentSession: session)
        try await reopened.lease(for: session).prepare(for: session.origin, in: WKUserContentController())
        #expect(await dataStore.httpCookieStore.allCookies().contains { $0.name == "ui-theme" } == false)
    }

    private func verifyIsolatedRegistryCookies(_ identifiers: [UUID]) async throws {
        let work = DashboardBrowserSessionStore(dataStore: WKWebsiteDataStore(forIdentifier: identifiers[0]))
        let personal = DashboardBrowserSessionStore(dataStore: WKWebsiteDataStore(forIdentifier: identifiers[1]))
        let workSession = try self.session("work-account-cookie")
        let personalSession = try self.session("personal-account-cookie")
        try await work.lease(for: workSession).prepare(for: workSession.origin, in: WKUserContentController())
        try await personal.lease(for: personalSession).prepare(
            for: personalSession.origin,
            in: WKUserContentController())
        #expect(await work.dataStore.httpCookieStore.allCookies().map(\.value) == ["work-account-cookie"])
        #expect(await personal.dataStore.httpCookieStore.allCookies().map(\.value) == ["personal-account-cookie"])
        try await work.removeData().value
        #expect(await work.dataStore.httpCookieStore.allCookies().isEmpty)
        #expect(await personal.dataStore.httpCookieStore.allCookies().map(\.value) == ["personal-account-cookie"])
    }

    private func postRemoval(profileID: String) -> UUID {
        let removalID = UUID()
        NotificationCenter.default.post(
            name: MacGatewayProfileStore.didChangeNotification,
            object: nil,
            userInfo: [
                MacGatewayProfileStore.changedProfileIDKey: profileID,
                MacGatewayProfileStore.removedProfileKey: true,
                MacGatewayProfileStore.changeIDKey: removalID,
            ])
        return removalID
    }

    @Test func `expired browser sign-in is terminal and explains how to reconnect`() async throws {
        let session = try self.session("expired-page", expiresAt: Date().addingTimeInterval(-1))
        let store = DashboardBrowserSessionStore(dataStore: .nonPersistent())
        let controller = self.controller(url: session.origin, store: store, lease: store.lease(for: session))
        defer { controller.closeDashboard() }
        #expect(!controller.documentHost.hasCurrentBrowserSession)
        controller.invalidateBrowserSession(error: .expired)
        var text = ""
        try await TestWait.state("expired session message") {
            text = await (try? controller.webView.evaluateJavaScript("document.body.innerText")) as? String ?? ""
            return text.contains("Connection")
        }
        #expect(text.contains("expired"))
        #expect(text.contains("Connection"))
        #expect(!controller.canDeliverNativeCommands)
    }
}

/// These tests compile the shared openclaw.gateway-cookie-origin identifier in WKContentRuleListStore.default().
@Suite(.serialized)
@MainActor
struct DashboardEmbedCookieTests {
    private final class ContentController: WKUserContentController {
        var addedIdentifiers: [String] = []
        var removedIdentifiers: [String] = []

        override func add(_ contentRuleList: WKContentRuleList) {
            self.addedIdentifiers.append(contentRuleList.identifier)
            super.add(contentRuleList)
        }

        override func remove(_ contentRuleList: WKContentRuleList) {
            self.removedIdentifiers.append(contentRuleList.identifier)
            super.remove(contentRuleList)
        }
    }

    private func session(
        host: String = "embed.example.com",
        issuer: String = "https://identity.example.com",
        subject: String = "fixture-account",
        type: String = "app",
        expiresAt: Date = Date().addingTimeInterval(3600)) throws -> GatewayBrowserSession
    {
        func encode(_ value: [String: Any]) throws -> String {
            try JSONSerialization.data(withJSONObject: value).base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
        }
        let header = try encode(["alg": "RS256"])
        let payload = try encode([
            "iss": issuer, "sub": subject, "aud": ["fixture-audience"], "type": type,
            "exp": expiresAt.timeIntervalSince1970,
        ])
        return try GatewayBrowserSession(
            origin: #require(URL(string: "https://\(host)/")),
            issuer: #require(URL(string: issuer)),
            audience: "fixture-audience",
            subject: subject,
            token: "\(header).\(payload).c3ludGhldGlj",
            expiresAt: expiresAt)
    }

    @Test func `only live same-principal application cookies allow embed origins`() throws {
        let now = Date()
        let gateway = try self.session(host: "gateway.example.com")
        let valid = try self.session()
        let cookie = try valid.cookie()
        #expect(DashboardBrowserSessionStore.embedOrigin(for: cookie, gateway: gateway, now: now) == valid.origin)
        #expect(cookie.domain == "embed.example.com")
        #expect(cookie.path == "/")
        #expect(cookie.isSecure && cookie.isHTTPOnly)
        let invalid = try [
            self.session(issuer: "https://other.example.com"),
            self.session(subject: "another-account"),
            self.session(type: "org"),
            self.session(host: "gateway.example.com"),
            self.session(expiresAt: now.addingTimeInterval(-1)),
        ]
        for session in invalid {
            let cookie = try session.cookie(now: now.addingTimeInterval(-60))
            #expect(DashboardBrowserSessionStore.embedOrigin(for: cookie, gateway: gateway, now: now) == nil)
        }
        var domainProperties = try #require(cookie.properties)
        domainProperties[.domain] = ".example.com"
        let domainCookie = try #require(HTTPCookie(properties: domainProperties))
        #expect(DashboardBrowserSessionStore.embedOrigin(for: domainCookie, gateway: gateway, now: now) == nil)
    }

    @Test(arguments: ["discovery", "helper", "current"])
    func `embed sign in requires its document to remain current through suspended work`(_ phase: String) async throws {
        let issuer = "https://tenant.cloudflareaccess.com"
        let gateway = try self.session(host: "gateway.example.com", issuer: issuer)
        let embed = try self.session(issuer: issuer)
        let payload = try JSONSerialization.data(withJSONObject: [
            "type": "match", "hostname": "embed.example.com", "auth_domain": "tenant.cloudflareaccess.com",
            "aud": "fixture-audience", "iat": Date().timeIntervalSince1970,
        ]).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        let header = Data(#"{"alg":"RS256"}"#.utf8).base64EncodedString()
            .replacingOccurrences(of: "=", with: "")
        let application = try CloudflareAccessLogin.application(
            gatewayURL: embed.origin, metadata: "\(header).\(payload).c3ludGhldGlj")
        var documentCurrent = true
        var helperRuns = 0
        var helperSawRetirement = false
        var pending: CheckedContinuation<Void, Never>?
        var started: CheckedContinuation<Void, Never>?
        let suspend: @MainActor @Sendable () async -> Void = {
            await withCheckedContinuation { continuation in
                pending = continuation
                started?.resume()
            }
        }
        let signIn = CloudflareAccessEmbedLogin(
            discover: { _ in
                if phase == "discovery" { await suspend() }
                return application
            },
            signIn: { _, isCurrent in
                helperRuns += 1
                if phase != "discovery" { await suspend() }
                helperSawRetirement = !isCurrent()
                return embed
            })
        let store = DashboardBrowserSessionStore(dataStore: .nonPersistent(), embedSignIn: signIn)
        let lease = store.lease(for: gateway)
        try await lease.prepare(for: gateway.origin, in: WKUserContentController())
        let flight = Task {
            try await lease.signInEmbed(
                appURL: embed.origin,
                observedIframeHosts: ["embed.example.com"],
                documentIsCurrent: { documentCurrent })
        }
        await withCheckedContinuation { started = $0 }
        documentCurrent = phase == "current"
        pending?.resume()
        if documentCurrent {
            #expect(try await flight.value)
        } else {
            await #expect(throws: CancellationError.self) { try await flight.value }
        }
        #expect(helperRuns == (phase == "discovery" ? 0 : 1))
        #expect(helperSawRetirement == (phase == "helper"))
        let cookies = await store.dataStore.httpCookieStore.allCookies()
        #expect(Set(cookies.map(\.domain)) ==
            (documentCurrent ? ["gateway.example.com", "embed.example.com"] : ["gateway.example.com"]))
    }

    @Test func `cookie rules allow exact gateway and HTTPS embed authorities only`() throws {
        let gateway = try #require(URL(string: "https://gateway.example.com:8443/"))
        let embed = try #require(URL(string: "https://embed.example.com/"))
        let second = try #require(URL(string: "https://other.example.com/"))
        let json = try DashboardBrowserSessionStore.cookieRules(for: gateway, embedOrigins: [embed, second])
        let rules = try #require(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [[String: [String: String]]])
        #expect(rules.first?["action"]?["type"] == "block-cookies")
        let patterns = try rules.dropFirst().map { rule in
            #expect(rule["action"]?["type"] == "ignore-previous-rules")
            return try NSRegularExpression(pattern: #require(rule["trigger"]?["url-filter"]))
        }
        func allows(_ url: String) -> Bool {
            patterns.contains { $0.firstMatch(in: url, range: NSRange(url.startIndex..., in: url)) != nil }
        }
        for url in [
            "https://gateway.example.com:8443/", "wss://gateway.example.com:8443/",
            "https://embed.example.com/", "https://embed.example.com:443/", "https://other.example.com/",
        ] {
            #expect(allows(url))
        }
        for url in [
            "https://gateway.example.com/", "https://embed.example.com:444/", "http://embed.example.com/",
            "wss://embed.example.com/", "https://embedXexample.com/", "https://embed.example.com.attacker.test/",
        ] {
            #expect(!allows(url))
        }
    }

    @Test func `live controllers replace cookie rules without a removal gap and retain them on sign-out`() async throws {
        let store = DashboardBrowserSessionStore(dataStore: .nonPersistent())
        let gateway = try self.session(host: "gateway.example.com")
        let lease = store.lease(for: gateway)
        let controllers = [ContentController(), ContentController()]
        for controller in controllers {
            try await lease.prepare(for: gateway.origin, in: controller)
            #expect(controller.addedIdentifiers.count == 1)
        }
        try await lease.installEmbedSession(self.session())
        try await store.invalidate().value
        for controller in controllers {
            #expect(controller.addedIdentifiers.count == 2)
            #expect(Set(controller.addedIdentifiers).count == 1)
            #expect(controller.removedIdentifiers.isEmpty)
        }
        #expect(await store.dataStore.httpCookieStore.allCookies().isEmpty)
    }

    @Test func `same principal replacement retains valid embeds and sign-out removes them`() async throws {
        let store = DashboardBrowserSessionStore(dataStore: .nonPersistent())
        let gateway = try self.session(host: "gateway.example.com")
        let next = try self.session(host: "gateway.example.com", expiresAt: gateway.expiresAt.addingTimeInterval(3600))
        let embed = try self.session()
        let invalid = try self.session(host: "other.example.com", subject: "another-account")
        let lease = store.lease(for: gateway)
        let controller = WKUserContentController()
        try await lease.prepare(for: gateway.origin, in: controller)
        try await lease.installEmbedSession(embed)
        try await store.dataStore.httpCookieStore.setCookie(invalid.cookie())

        try await store.invalidate(
            previousPrincipal: gateway.browserDataPrincipal, retainingEmbedsFor: next).value
        let replacement = store.lease(for: next)
        try await replacement.prepare(for: next.origin, in: controller)
        let cookies = await store.dataStore.httpCookieStore.allCookies()
        #expect(Set(cookies.map(\.domain)) == ["gateway.example.com", "embed.example.com"])
        let gatewayCookie = try next.cookie()
        #expect(cookies.first { $0.domain == "gateway.example.com" }?.value == gatewayCookie.value)
        await #expect(throws: GatewayBrowserSessionError.superseded) {
            try await lease.installEmbedSession(embed)
        }
        try await store.invalidate().value
        #expect(await store.dataStore.httpCookieStore.allCookies().isEmpty)
    }

    @Test func `first lease after relaunch restores valid embed cookies from WebKit`() async throws {
        let namespace = "embed-cold-launch-\(UUID().uuidString)"
        let identifier = DashboardBrowserSessionStore.identifier(profileID: "gateway", registryNamespace: namespace)
        let result: Result<Void, Error>
        do {
            try await self.verifyColdEmbedCookies(namespace: namespace, identifier: identifier)
            result = .success(())
        } catch {
            result = .failure(error)
        }
        try await WKWebsiteDataStore.remove(forIdentifier: identifier)
        try result.get()
    }

    private func verifyColdEmbedCookies(namespace: String, identifier: UUID) async throws {
        let gateway = try self.session(host: "gateway.example.com")
        let embed = try self.session()
        let invalid = try self.session(host: "other.example.com", type: "org")
        let dataStore = WKWebsiteDataStore(forIdentifier: identifier)
        try await dataStore.httpCookieStore.setCookie(embed.cookie())
        try await dataStore.httpCookieStore.setCookie(invalid.cookie())
        let owner = DashboardBrowserSessionStore.persistent(
            profileID: "gateway", registryNamespace: namespace, currentSession: gateway)
        try await owner.lease(for: gateway).prepare(for: gateway.origin, in: WKUserContentController())
        let cookies = await owner.dataStore.httpCookieStore.allCookies()
        #expect(Set(cookies.map(\.domain)) == ["gateway.example.com", "embed.example.com"])
        try await owner.removeData().value
        #expect(await owner.dataStore.httpCookieStore.allCookies().isEmpty)
    }

    @Test func `embed installation rejects a different account and principal changes erase embeds`() async throws {
        let store = DashboardBrowserSessionStore(dataStore: .nonPersistent())
        let gateway = try self.session(host: "gateway.example.com")
        let lease = store.lease(for: gateway)
        try await lease.prepare(for: gateway.origin, in: WKUserContentController())
        let invalid = try self.session(subject: "another-account")
        await #expect(throws: GatewayBrowserSessionError.invalidSession) {
            try await lease.installEmbedSession(invalid)
        }
        try await lease.installEmbedSession(self.session())
        let next = try self.session(host: "gateway.example.com", subject: "another-account")
        try await store.lease(for: next).prepare(for: next.origin, in: WKUserContentController())
        #expect(await store.dataStore.httpCookieStore.allCookies().map(\.domain) == ["gateway.example.com"])
    }
}

extension Date {
    /// Synthetic browser sessions outlive the CI job, so a starved runner cannot expire a
    /// session in a test that is not about expiry.
    static var fixtureSessionExpiry: Date {
        Date().addingTimeInterval(24 * 60 * 60)
    }
}
