import AppKit
import Foundation
import OpenClawKit
import Testing
import WebKit
@testable import OpenClaw

private actor DashboardWindowOwnershipAuthGate {
    private var value: String?

    func authToken() -> String? {
        self.value
    }

    func update(_ value: String) {
        self.value = value
    }
}

private actor DashboardWindowOwnershipEndpointGate {
    private let firstURL: URL
    private var firstRequested = false
    private var firstContinuation: CheckedContinuation<Void, Never>?

    init(firstURL: URL) {
        self.firstURL = firstURL
    }

    func authToken(for config: GatewayConnection.Config) async -> String? {
        if config.url == self.firstURL {
            self.firstRequested = true
            await withCheckedContinuation { continuation in
                self.firstContinuation = continuation
            }
            return "stale"
        }
        return "current"
    }

    func waitUntilFirstRequested() async {
        while !self.firstRequested {
            await Task.yield()
        }
    }

    func releaseFirst() {
        self.firstContinuation?.resume()
        self.firstContinuation = nil
    }
}

actor DashboardWindowOwnershipPresentationGate {
    private var requested = AsyncTestGate()
    private var released = false
    private var requestCount = 0
    private var continuations: [CheckedContinuation<Void, Never>] = []

    init(released: Bool = false) {
        self.released = released
    }

    func hold() {
        // Reset between request cycles, after prior observers have returned.
        self.requested = AsyncTestGate()
        self.released = false
    }

    @discardableResult
    func waitForRelease() async -> Int {
        self.requested.open()
        self.requestCount += 1
        let request = self.requestCount
        if !self.released {
            await withCheckedContinuation { continuation in
                self.continuations.append(continuation)
            }
        }
        return request
    }

    func waitUntilRequested() async {
        await self.requested.wait()
    }

    func numberOfRequests() -> Int {
        self.requestCount
    }

    func release() {
        self.released = true
        for continuation in self.continuations {
            continuation.resume()
        }
        self.continuations.removeAll()
    }
}

private struct DashboardWindowOwnershipEndpointFailure: Error {}

@MainActor
private final class DashboardWindowOwnershipTrackingWindow: DashboardWindow {
    var simulatesKeyWindow = false
    private(set) var foregroundRequestCount = 0

    override var isKeyWindow: Bool {
        self.simulatesKeyWindow
    }

    override func makeKeyAndOrderFront(_ sender: Any?) {
        self.foregroundRequestCount += 1
        super.makeKeyAndOrderFront(sender)
    }
}

/// Suite limits cap every test; the localized case bounds its child test process at 120 s.
@Suite(.serialized, .testWaitLimit)
@MainActor
struct DashboardWindowOwnershipTests {
    static let primaryGateway = DashboardGatewayEntry(
        id: "primary",
        name: "Local Gateway",
        kind: "local",
        isPrimary: true,
        canPromote: false,
        health: .ok)

    @Test func `generic failure shows progress for the pending reload and resets on timeout`() async throws {
        let gate = DashboardWindowOwnershipPresentationGate()
        let manager = DashboardManager._testMake(primaryEndpointProvider: { _ in
            await gate.waitForRelease()
            throw URLError(.timedOut)
        })
        defer { manager.close() }
        manager.showFailure(URLError(.timedOut))
        let controller = try #require(manager._testController())
        let reload = "document.querySelector('button.primary')"
        try await TestWait.state("failure page has a reload button") {
            try await controller.webView.evaluateJavaScript("!!\(reload)") as? Bool == true
        }

        let retry = try #require(manager.switchTarget(.primary, in: controller, forceReload: true))
        defer { Task { await gate.release() } }
        await gate.waitUntilRequested()
        #expect(try await controller.webView.evaluateJavaScript(
            "\(reload).getAttribute('aria-busy')") as? String == "true")
        #expect(manager.switchTarget(.primary, in: controller, forceReload: true) == nil)
        await gate.release()
        await retry.value

        #expect(controller.isShowingFailurePage)
        #expect(try await controller.webView.evaluateJavaScript(
            "\(reload).getAttribute('aria-disabled')") as? String == "false")
    }

    @Test func `disconnect and auth recovery preserve one native window`() async throws {
        let server = try await DashboardHTTPFixture.start()
        defer { server.stop() }
        let replacementServer = try await DashboardHTTPFixture.start()
        defer { replacementServer.stop() }
        let url = server.url("/#token=before")
        let controller = DashboardWindowController(
            url: url,
            auth: DashboardWindowAuth.nativeDevice(
                gatewayUrl: server.websocketURL("/").absoluteString,
                token: "before",
                password: nil),
            websiteDataStore: .nonPersistent(),
            windowAutosaveName: "OpenClawDashboardWindow-Test-\(UUID().uuidString)",
            requestBrowserProfileImportOffer: { _ in false })
        defer { controller.closeDashboard() }
        controller.show()
        let originalWindow = try #require(controller.window)
        let gate = DashboardWindowOwnershipAuthGate()
        let readyState = GatewayEndpointState.ready(
            mode: .remote,
            url: replacementServer.websocketURL(""),
            token: nil,
            password: nil,
            routeRevision: 2)
        let manager = DashboardManager._testMake(
            authTokenProvider: { _ in await gate.authToken() },
            legacyCredentialsProvider: { _, _ in
                guard await gate.authToken() != nil else { throw CancellationError() }
                return .init(credentials: [:], isCurrent: { true }, waitForInvalidation: nil)
            },
            endpointStateProvider: { readyState })
        manager._testSetController(controller)
        defer { manager.close() }

        await manager.handleEndpointState(readyState)
        let failureController = try #require(manager._testController())
        #expect(failureController.isShowingFailurePage)
        #expect(!failureController.canDeliverNativeCommands)
        #expect(failureController.auth.token == nil)
        #expect(failureController.documentHost.nativeGatewayAuthProvider == nil)
        #expect(failureController.window === originalWindow)
        #expect(failureController.isWindowOpen)
        #expect(failureController.currentURL == URL(string: "about:blank"))

        await manager.handleEndpointState(.connecting(mode: .remote, detail: "Connecting"))
        await manager.handleEndpointState(.unavailable(mode: .remote, reason: "Unavailable"))
        #expect(manager._testController() === failureController)
        #expect(failureController.window === originalWindow)

        await gate.update("after")
        await manager._testHandleControlChannelStateChange(.connected)
        let recoveredController = try #require(manager._testController())
        #expect(recoveredController !== failureController)
        #expect(recoveredController.window === originalWindow)
        #expect(recoveredController.currentURL.absoluteString ==
            replacementServer.url("/").absoluteString)
        let bootstrap = try await dashboardNativeAuthSnapshot(recoveredController)
        #expect(bootstrap["nativeConnectAuth"] as? Bool == true)
        #expect(bootstrap["token"] == nil)
        #expect(bootstrap["password"] == nil)
        #expect(recoveredController.auth.token == "after")

        await manager._testHandleControlChannelStateChange(.connected)
        #expect(manager._testController() === recoveredController)
        #expect(recoveredController.window === originalWindow)
    }

    @Test func `overlapping endpoint updates cannot orphan a dashboard window`() async throws {
        let server = try await DashboardHTTPFixture.start()
        defer { server.stop() }
        let replacementServer = try await DashboardHTTPFixture.start()
        defer { replacementServer.stop() }
        let currentServer = try await DashboardHTTPFixture.start()
        defer { currentServer.stop() }
        let url = server.url("/#token=initial")
        let controller = DashboardWindowController(
            url: url,
            auth: DashboardWindowAuth.nativeDevice(
                gatewayUrl: server.websocketURL("/").absoluteString,
                token: "initial",
                password: nil),
            websiteDataStore: .nonPersistent(),
            windowAutosaveName: "OpenClawDashboardWindow-Test-\(UUID().uuidString)",
            requestBrowserProfileImportOffer: { _ in false })
        defer { controller.closeDashboard() }
        controller.show()
        let originalWindow = try #require(controller.window)
        let gate = DashboardWindowOwnershipEndpointGate(firstURL: replacementServer.websocketURL(""))
        let manager = DashboardManager._testMake(
            authTokenProvider: { config in await gate.authToken(for: config) })
        manager._testSetController(controller)
        defer { manager.close() }

        let staleState = GatewayEndpointState.ready(
            mode: .remote,
            url: replacementServer.websocketURL(""),
            token: nil,
            password: nil,
            routeRevision: 1)
        let currentState = GatewayEndpointState.ready(
            mode: .remote,
            url: currentServer.websocketURL(""),
            token: nil,
            password: nil,
            routeRevision: 2)

        let staleUpdate = Task { @MainActor in
            await manager.handleEndpointState(staleState)
        }
        await gate.waitUntilFirstRequested()
        await manager.handleEndpointState(currentState)
        let currentController = try #require(manager._testController())
        await gate.releaseFirst()
        await staleUpdate.value

        #expect(manager._testController() === currentController)
        #expect(currentController.window === originalWindow)
        #expect(currentController.currentURL.absoluteString ==
            currentServer.url("/").absoluteString)
        let bootstrap = try await dashboardNativeAuthSnapshot(currentController)
        #expect(bootstrap["nativeConnectAuth"] as? Bool == true)
        #expect(bootstrap["token"] == nil)
        #expect(bootstrap["password"] == nil)
        #expect(currentController.auth.token == "current")
    }

    @Test func `reopening after credential changes isolates the privileged document`() async throws {
        let server = try await DashboardHTTPFixture.start()
        defer { server.stop() }
        let url = server.url("/#token=before")
        let controller = DashboardWindowController(
            url: url,
            auth: DashboardWindowAuth.nativeDevice(
                gatewayUrl: server.websocketURL("/").absoluteString,
                token: "before",
                password: nil),
            websiteDataStore: .nonPersistent(),
            windowAutosaveName: "OpenClawDashboardWindow-Test-\(UUID().uuidString)",
            requestBrowserProfileImportOffer: { _ in false })
        defer { controller.closeDashboard() }
        controller.show()
        let originalWindow = try #require(controller.window)
        let originalDocument = ObjectIdentifier(controller.webView)
        originalWindow.orderOut(nil)
        let endpointURL = server.websocketURL("/")

        let manager = DashboardManager._testMake(
            primaryEndpointProvider: { _ in
                GatewayConnection.EndpointSnapshot(
                    config: (url: endpointURL, token: "after", password: nil),
                    routeAuthority: 2,
                    revision: 2)
            },
            gatewayEntriesProvider: { [Self.primaryGateway] })
        manager._testSetController(controller)
        defer { manager.close() }

        try await manager.show()

        let replacement = try #require(manager._testController())
        #expect(replacement !== controller)
        #expect(replacement.window === originalWindow)
        #expect(ObjectIdentifier(replacement.webView) != originalDocument)
        let bootstrap = try await dashboardNativeAuthSnapshot(replacement)
        #expect(bootstrap["nativeConnectAuth"] as? Bool == true)
        #expect(bootstrap["token"] == nil)
        #expect(bootstrap["password"] == nil)
        #expect(replacement.auth.token == "after")
    }

    @Test func `replacing a key dashboard transfers keyboard ownership`() async throws {
        let server = try await DashboardHTTPFixture.start()
        defer { server.stop() }
        let replacementServer = try await DashboardHTTPFixture.start()
        defer { replacementServer.stop() }
        let url = server.url("/#token=before")
        let originalWindow = DashboardWindowOwnershipTrackingWindow(
            contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false)
        let controller = DashboardWindowController(
            url: url,
            auth: DashboardWindowAuth.nativeDevice(
                gatewayUrl: server.websocketURL("/").absoluteString,
                token: "before",
                password: nil),
            websiteDataStore: .nonPersistent(),
            windowAutosaveName: "OpenClawDashboardWindow-Test-\(UUID().uuidString)",
            reusingWindow: originalWindow,
            requestBrowserProfileImportOffer: { _ in false })
        defer { controller.closeDashboard() }
        controller.show()
        originalWindow.simulatesKeyWindow = true

        let manager = DashboardManager._testMake()
        manager._testSetController(controller)
        defer { manager.close() }

        await manager.handleEndpointState(.ready(
            mode: .remote,
            url: replacementServer.websocketURL("/"),
            token: "after",
            password: nil,
            routeRevision: 2))

        let replacement = try #require(manager._testController())
        let responder = try #require(originalWindow.firstResponder as? NSView)
        #expect(ObjectIdentifier(responder) == ObjectIdentifier(replacement.webView))
    }

    @Test(arguments: [false, true])
    func `reconnect retires a notification but honors a pending reopen once`(reopen: Bool) async throws {
        try await TestIsolation.withIsolatedState {
            let state = AppStateStore.shared
            let previousMode = state.connectionMode
            state.connectionMode = .remote
            defer { state.connectionMode = previousMode }
            let server = try await DashboardHTTPFixture.start()
            defer { server.stop() }
            let replacement = try await DashboardHTTPFixture.start()
            defer { replacement.stop() }
            let window = DashboardWindowOwnershipTrackingWindow(
                contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
                styleMask: [.titled, .closable],
                backing: .buffered,
                defer: false)
            let controller = DashboardWindowController(
                url: server.url(),
                auth: .unauthenticated,
                websiteDataStore: .nonPersistent(),
                windowAutosaveName: "",
                reusingWindow: window,
                requestBrowserProfileImportOffer: { _ in false })
            let gate = DashboardWindowOwnershipPresentationGate()
            let manager = DashboardManager._testMake(
                endpointStateProvider: {
                    .ready(mode: .remote, url: replacement.websocketURL(), token: nil, password: nil)
                },
                primaryEndpointProvider: { _ in
                    let endpoint = await gate.waitForRelease() == 1 ? server : replacement
                    return GatewayConnection.EndpointSnapshot(
                        config: (url: endpoint.websocketURL(), token: nil, password: nil), routeAuthority: nil)
                })
            manager._testSetController(controller)
            defer { manager.close() }
            controller.show()
            let oneShow = window.foregroundRequestCount
            try #require(oneShow > 0)
            window.performClose(nil)
            try #require(!controller.isWindowOpen)
            let intent = try #require(controller.windowIntentGeneration)
            let completion = try #require(DashboardBackgroundSessionCompletion(body: [
                "runId": "synthetic-run", "path": "/chat/main/dashboard/completed",
            ]))
            let click = Task { @MainActor in
                await manager.openBackgroundSession(completion, target: .primary, sourceURL: server.url())
            }
            await gate.waitUntilRequested()
            if reopen {
                manager.presentDashboard(.reopen)
                manager.presentDashboard(.reopen)
            }
            await manager._testHandleControlChannelStateChange(.connected)
            await gate.release()
            await click.value

            let current = try #require(manager._testController())
            try #require(current.isWindowOpen == reopen)
            if reopen {
                try await DashboardTestWait.document(current)
                #expect(current.webView.url == replacement.url())
            }
            #expect(current.window === window)
            #expect(current.currentURL == (reopen ? replacement.url() : server.url()))
            #expect(current.windowIntentGeneration == intent)
            #expect(current._testPendingNativeNavigation == nil)
            #expect(window.foregroundRequestCount == (reopen ? 2 : 1) * oneShow)
            #expect(await gate.numberOfRequests() == 2)
        }
    }

    @Test func `stale async presentation cannot overwrite a newer endpoint`() async throws {
        let server = try await DashboardHTTPFixture.start()
        defer { server.stop() }
        let replacementServer = try await DashboardHTTPFixture.start()
        defer { replacementServer.stop() }
        let currentServer = try await DashboardHTTPFixture.start()
        defer { currentServer.stop() }
        let url = server.url("/#token=initial")
        let originalWindow = DashboardWindowOwnershipTrackingWindow(
            contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false)
        let controller = DashboardWindowController(
            url: url,
            auth: DashboardWindowAuth.nativeDevice(
                gatewayUrl: server.websocketURL("/").absoluteString,
                token: "initial",
                password: nil),
            websiteDataStore: .nonPersistent(),
            windowAutosaveName: "OpenClawDashboardWindow-Test-\(UUID().uuidString)",
            reusingWindow: originalWindow,
            requestBrowserProfileImportOffer: { _ in false })
        defer { controller.closeDashboard() }
        controller.show()
        let staleEndpointURL = replacementServer.websocketURL("/")
        let gate = DashboardWindowOwnershipPresentationGate()
        let manager = DashboardManager._testMake(
            primaryEndpointProvider: { _ in
                await gate.waitForRelease()
                return GatewayConnection.EndpointSnapshot(
                    config: (url: staleEndpointURL, token: "stale", password: nil),
                    routeAuthority: 1,
                    revision: 1)
            },
            gatewayEntriesProvider: { [Self.primaryGateway] })
        manager._testSetController(controller)
        defer { manager.close() }

        let presentation = Task { @MainActor in try await manager.show() }
        await gate.waitUntilRequested()
        await manager.handleEndpointState(.ready(
            mode: .remote,
            url: currentServer.websocketURL("/"),
            token: "current",
            password: nil,
            routeRevision: 2))
        let currentController = try #require(manager._testController())
        let backgroundForegroundCount = originalWindow.foregroundRequestCount
        await gate.release()
        try await presentation.value

        #expect(manager._testController() === currentController)
        #expect(currentController.window === originalWindow)
        #expect(originalWindow.foregroundRequestCount > backgroundForegroundCount)
        #expect(currentController.currentURL.absoluteString ==
            currentServer.url("/").absoluteString)
    }

    @Test func `hidden dashboard invalidates stale reopening authority`() async throws {
        let server = try await DashboardHTTPFixture.start()
        defer { server.stop() }
        let replacementServer = try await DashboardHTTPFixture.start()
        defer { replacementServer.stop() }
        let currentServer = try await DashboardHTTPFixture.start()
        defer { currentServer.stop() }
        let url = server.url("/#token=initial")
        let staleEndpointURL = replacementServer.websocketURL("/")
        let currentEndpointURL = currentServer.websocketURL("/")
        let controller = DashboardWindowController(
            url: url,
            auth: DashboardWindowAuth.nativeDevice(
                gatewayUrl: server.websocketURL("/").absoluteString,
                token: "initial",
                password: nil),
            websiteDataStore: .nonPersistent(),
            windowAutosaveName: "OpenClawDashboardWindow-Test-\(UUID().uuidString)",
            requestBrowserProfileImportOffer: { _ in false })
        defer { controller.closeDashboard() }
        controller.show()
        let originalWindow = try #require(controller.window)
        originalWindow.orderOut(nil)
        let gate = DashboardWindowOwnershipPresentationGate()
        let manager = DashboardManager._testMake(
            primaryEndpointProvider: { _ in
                let request = await gate.waitForRelease()
                let url = request == 1 ? staleEndpointURL : currentEndpointURL
                let token = request == 1 ? "stale" : "current"
                return GatewayConnection.EndpointSnapshot(
                    config: (url: url, token: token, password: nil),
                    routeAuthority: UInt64(request),
                    revision: UInt64(request))
            },
            gatewayEntriesProvider: { [Self.primaryGateway] })
        manager._testSetController(controller)
        defer { manager.close() }

        let presentation = Task { @MainActor in try await manager.show() }
        await gate.waitUntilRequested()
        await manager.handleEndpointState(.ready(
            mode: .remote,
            url: currentEndpointURL,
            token: "current",
            password: nil,
            routeRevision: 2))
        let hidden = try #require(manager._testController())
        #expect(hidden !== controller)
        #expect(hidden.window === originalWindow)
        #expect(!originalWindow.isVisible)
        #expect(hidden.auth.gatewayUrl == currentEndpointURL.absoluteString)
        await gate.release()
        try await presentation.value

        let replacement = try #require(manager._testController())
        #expect(replacement.isWindowOpen)
        #expect(replacement.auth.gatewayUrl == currentEndpointURL.absoluteString)
        #expect(replacement.window === originalWindow)
        #expect(replacement.currentURL.absoluteString ==
            currentServer.url("/").absoluteString)
    }

    @Test func `superseded endpoint failure preserves a newer live dashboard`() async throws {
        let server = try await DashboardHTTPFixture.start()
        defer { server.stop() }
        let currentServer = try await DashboardHTTPFixture.start()
        defer { currentServer.stop() }
        let url = server.url("/#token=initial")
        let controller = DashboardWindowController(
            url: url,
            auth: DashboardWindowAuth.nativeDevice(
                gatewayUrl: server.websocketURL("/").absoluteString,
                token: "initial",
                password: nil),
            websiteDataStore: .nonPersistent(),
            windowAutosaveName: "OpenClawDashboardWindow-Test-\(UUID().uuidString)",
            requestBrowserProfileImportOffer: { _ in false })
        defer { controller.closeDashboard() }
        controller.show()
        let originalWindow = try #require(controller.window)
        let gate = DashboardWindowOwnershipPresentationGate()
        let manager = DashboardManager._testMake(
            primaryEndpointProvider: { _ in
                await gate.waitForRelease()
                throw DashboardWindowOwnershipEndpointFailure()
            },
            gatewayEntriesProvider: { [Self.primaryGateway] })
        manager._testSetController(controller)
        defer { manager.close() }

        let presentation = Task { @MainActor in try await manager.show() }
        await gate.waitUntilRequested()
        await manager.handleEndpointState(.ready(
            mode: .remote,
            url: currentServer.websocketURL("/"),
            token: "current",
            password: nil,
            routeRevision: 2))
        let currentController = try #require(manager._testController())
        await gate.release()
        try await presentation.value

        #expect(manager._testController() === currentController)
        #expect(currentController.window === originalWindow)
        #expect(currentController.currentURL.absoluteString ==
            currentServer.url("/").absoluteString)
    }

    @Test func `window handoff ignores a conflicting target autosave frame`() async throws {
        let server = try await DashboardHTTPFixture.start()
        defer { server.stop() }
        let url = server.url("/#token=before")
        let originalAutosaveName = "OpenClawDashboardWindow-Test-\(UUID().uuidString)"
        let targetAutosaveName = "OpenClawDashboardWindow-Test-\(UUID().uuidString)"
        defer {
            NSWindow.removeFrame(usingName: originalAutosaveName)
            NSWindow.removeFrame(usingName: targetAutosaveName)
        }

        let conflictingWindow = NSWindow(
            contentRect: NSRect(x: 30, y: 30, width: 1200, height: 800),
            styleMask: [.titled, .closable, .resizable],
            backing: .buffered,
            defer: false)
        conflictingWindow.isReleasedWhenClosed = false
        conflictingWindow.saveFrame(usingName: targetAutosaveName)
        conflictingWindow.close()

        let controller = DashboardWindowController(
            url: url,
            auth: DashboardWindowAuth.nativeDevice(
                gatewayUrl: server.websocketURL("/").absoluteString,
                token: "before",
                password: nil),
            websiteDataStore: .nonPersistent(),
            windowAutosaveName: originalAutosaveName,
            requestBrowserProfileImportOffer: { _ in false })
        defer { controller.closeDashboard() }
        controller.show()
        let originalWindow = try #require(controller.window)
        let originalFrame = originalWindow.frame
        let transferredWindow = try #require(controller.detachWindowForReplacement())
        let replacement = DashboardWindowController(
            url: url,
            auth: DashboardWindowAuth.nativeDevice(
                gatewayUrl: server.websocketURL("/").absoluteString,
                token: "after",
                password: nil),
            websiteDataStore: .nonPersistent(),
            windowAutosaveName: targetAutosaveName,
            reusingWindow: transferredWindow,
            requestBrowserProfileImportOffer: { _ in false })
        defer { replacement.closeDashboard() }

        #expect(replacement.window === originalWindow)
        #expect(originalWindow.frame == originalFrame)
    }

    @Test(arguments: ["closed-success", "closed-failure", "reopened", "auxiliary"])
    func `window close retires only its pending browser identity presentation`(_ scenario: String) async throws {
        try await TestIsolation.withIsolatedState {
            let server = try await DashboardHTTPFixture.start()
            defer { server.stop() }
            let state = AppStateStore.shared
            let previousMode = state.connectionMode
            state.connectionMode = .remote
            defer { state.connectionMode = previousMode }
            let requests = DashboardWindowOwnershipPresentationGate(released: true)
            let staleLookup = DashboardWindowOwnershipPresentationGate()
            let endpointURL = server.websocketURL()
            let identityURL = server.url("/identity")
            let manager = DashboardManager._testMake(
                browserIdentityURLProvider: { _, _ in
                    if await requests.waitForRelease() == 2 {
                        await staleLookup.waitForRelease()
                        if scenario == "closed-failure" || scenario == "reopened" {
                            throw DashboardWindowOwnershipEndpointFailure()
                        }
                        return identityURL
                    }
                    return nil
                },
                primaryEndpointProvider: { _ in
                    GatewayConnection.EndpointSnapshot(
                        config: (url: endpointURL, token: "synthetic", password: nil), routeAuthority: nil)
                },
                gatewayEntriesProvider: { [Self.primaryGateway] })
            defer { manager.close() }
            try await manager.show()
            let original = try #require(manager._testController())
            let window = try #require(original.window)
            let pending = Task { @MainActor in try await manager.show() }
            await staleLookup.waitUntilRequested()

            do {
                if scenario == "auxiliary" {
                    await manager._testOpenWindow(for: .primary)
                    let auxiliary = try #require(manager._testAuxiliaryWindows().first?.controller)
                    auxiliary.window?.performClose(nil)
                } else {
                    window.performClose(nil)
                }
                let reopened = scenario == "reopened" ? Task { @MainActor in try await manager.show() } : nil
                if reopened != nil {
                    try await TestWait.state("reopened browser identity request") {
                        await requests.numberOfRequests() >= 3
                    }
                    #expect(await requests.numberOfRequests() == 3)
                }
                await staleLookup.release()
                try await pending.value
                try await reopened?.value
            } catch {
                await staleLookup.release()
                _ = try? await pending.value
                Issue.record("A closed presentation reported a stale lookup failure: \(error)")
            }

            #expect(manager._testController()?.window === window)
            #expect(window.isVisible == (scenario == "reopened" || scenario == "auxiliary"))
            if scenario == "auxiliary" {
                #expect(manager._testController()?.currentURL == identityURL)
            }
        }
    }

    @Test func `concurrent explicit opens share one presentation owner`() async throws {
        let server = try await DashboardHTTPFixture.start()
        defer { server.stop() }
        let dataStore = WKWebsiteDataStore.nonPersistent()
        let endpointURL = server.websocketURL("/")
        let gate = DashboardWindowOwnershipPresentationGate()
        let probes = AsyncStream<DashboardRouteProbePurpose>.makeStream()
        defer { probes.continuation.finish() }
        let manager = DashboardManager._testMake(
            websiteDataStore: dataStore,
            routeProbe: { probes.continuation.yield($0) },
            primaryEndpointProvider: { _ in
                await gate.waitForRelease()
                return GatewayConnection.EndpointSnapshot(
                    config: (url: endpointURL, token: "shared", password: nil),
                    routeAuthority: 1,
                    revision: 1)
            },
            gatewayEntriesProvider: { [Self.primaryGateway] })
        defer { manager.close() }

        let firstPresentation = Task { @MainActor in try await manager.show() }
        await gate.waitUntilRequested()
        let secondPresentation = Task { @MainActor in try await manager.show() }
        await Task.yield()

        #expect(await gate.numberOfRequests() == 1)
        await gate.release()
        try await firstPresentation.value
        try await secondPresentation.value

        let controller = try #require(manager._testController())
        #expect(controller.isWindowOpen)
        #expect(controller.currentURL.absoluteString ==
            server.url("/").absoluteString)
        try await self.expectPresentationProbe(from: probes.stream)

        let autosaveName = try #require(controller.window?.frameAutosaveName)
        #expect(autosaveName.hasPrefix("OpenClawDashboardWindow-Test-"))
        #expect(controller.webView.configuration.websiteDataStore === dataStore)
        #expect(!controller.webView.configuration.websiteDataStore.isPersistent)
        try controller.nativeBrowser.open(tabId: "mac-first", url: server.url("/reader/first"), sessionKey: "")
        #expect(try #require(controller.nativeBrowser.webView(for: "mac-first"))
            .configuration.websiteDataStore === dataStore)

        await manager.handleEndpointState(.connecting(mode: .remote, detail: "Reconnecting"))
        let failure = try #require(manager._testController())
        #expect(failure !== controller)
        #expect(failure.webView.configuration.websiteDataStore === dataStore)
        #expect(failure.window?.frameAutosaveName == autosaveName)

        await manager.handleEndpointState(.ready(
            mode: .remote,
            url: endpointURL,
            token: "recovered",
            password: nil,
            routeRevision: 2))
        let recovered = try #require(manager._testController())
        #expect(recovered !== failure)
        #expect(recovered.webView.configuration.websiteDataStore === dataStore)
        #expect(recovered.window?.frameAutosaveName == autosaveName)
        try recovered.nativeBrowser.open(tabId: "mac-recovered", url: server.url("/reader/recovered"), sessionKey: "")
        #expect(try #require(recovered.nativeBrowser.webView(for: "mac-recovered"))
            .configuration.websiteDataStore === dataStore)
    }

    @Test(arguments: [AppState.ConnectionMode.local, .remote])
    func `configured presentation uses its owned health probe`(_ mode: AppState.ConnectionMode) async throws {
        let server = try await DashboardHTTPFixture.start()
        defer { server.stop() }
        let configPath = TestIsolation.tempConfigPath()
        defer { try? FileManager.default.removeItem(atPath: configPath) }
        let config = """
        {"gateway":{"port":\(server.port),"auth":{"token":"configured"},
        "remote":{"transport":"direct","url":"\(server.websocketURL())","token":"configured"}}}
        """
        try Data(config.utf8).write(to: URL(fileURLWithPath: configPath))
        try await TestIsolation.withEnvValues([
            "OPENCLAW_CONFIG_PATH": configPath,
            "OPENCLAW_GATEWAY_PORT": nil,
            "OPENCLAW_GATEWAY_TOKEN": nil,
            "OPENCLAW_GATEWAY_PASSWORD": nil,
        ]) {
            let state = AppStateStore.shared
            let originalMode = state.connectionMode
            state.connectionMode = mode
            defer { state.connectionMode = originalMode }
            let probes = AsyncStream<DashboardRouteProbePurpose>.makeStream()
            defer { probes.continuation.finish() }
            let manager = DashboardManager._testMake(
                routeProbe: { probes.continuation.yield($0) },
                gatewayEntriesProvider: { [Self.primaryGateway] })
            defer { manager.close() }

            // First presentation resolves native readiness even for local mode.
            #expect(!manager.showConfiguredWindowIfPossible())
            try await manager.show()
            let controller = try #require(manager._testController())
            #expect(controller.isWindowOpen)
            #expect(controller.currentURL.absoluteString ==
                server.url("/").absoluteString)
            try await self.expectPresentationProbe(from: probes.stream)
        }
    }

    private func expectPresentationProbe(from probes: AsyncStream<DashboardRouteProbePurpose>) async throws {
        var iterator = probes.makeAsyncIterator()
        let purpose = await iterator.next()
        #expect(purpose == .presentation)
    }
}
