import AppKit
import ConcurrencyExtras
import Foundation
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

@Suite(.testWaitLimit)
@MainActor
struct WebChatWindowLifetimeTests {
    @Test func `a pending primary open cannot outlive its owner`() async throws {
        let configPath = TestIsolation.tempConfigPath()
        defer { try? FileManager.default.removeItem(atPath: configPath) }
        try await TestIsolation.withIsolatedState(env: ["OPENCLAW_CONFIG_PATH": configPath]) {
            try JSONSerialization.data(withJSONObject: CronSourceFixture.configuration(revision: 1))
                .write(to: URL(fileURLWithPath: configPath))
            // Only injected primary connections participate; no child owns a shared fleet connection.
            async let ordinaryManager: Void = self.checkPendingPrimaryOpen(closeOwner: "manager")
            async let ordinaryWindow: Void = self.checkPendingPrimaryOpen(closeOwner: "native window")
            async let ordinaryHide: Void = self.checkPendingPrimaryOpen(closeOwner: "hide")
            _ = try await (ordinaryManager, ordinaryWindow, ordinaryHide)
        }
    }

    private func checkPendingPrimaryOpen(closeOwner: String) async throws {
        let fixture = CronSourceFixture()
        do {
            try await withWebChatManagerLifetime(primaryConnection: fixture.gateway) { manager in
                _ = try await fixture.gateway.acquireServerLease()
                let previousWindows = Set(NSApp.windows.map(ObjectIdentifier.init))
                manager.show(sessionKey: "existing-primary-\(UUID().uuidString)")
                let window = try #require(NSApp.windows.first { !previousWindows.contains(ObjectIdentifier($0)) })
                // Primary opens enqueue MainActor work. Close before yielding so the
                // pending admission cannot run until its owner is gone.
                // Supplying an agent keeps the existing window from satisfying this default-session lookup.
                manager.show(agentID: "main")
                if closeOwner == "manager" {
                    manager.close()
                } else if closeOwner == "hide" {
                    manager.hideWindows()
                } else {
                    window.close()
                }
                #expect(manager.activeSessionKey == nil, "admission retired by \(closeOwner)")
                #expect(
                    await !self.eventually { manager.activeSessionKey != nil },
                    "admission retired by \(closeOwner)")
            }
        } catch {
            await fixture.gateway.shutdown()
            throw error
        }
        await fixture.gateway.shutdown()
    }

    @Test(arguments: [false, true])
    func `concurrent cold primary opens honor the new window choice`(newWindow: Bool) async throws {
        let configPath = TestIsolation.tempConfigPath()
        defer { try? FileManager.default.removeItem(atPath: configPath) }
        let fixture = CronSourceFixture()
        do {
            try await withIsolatedWebChatManager(
                primaryConnection: fixture.gateway,
                env: ["OPENCLAW_CONFIG_PATH": configPath])
            { manager in
                try JSONSerialization.data(withJSONObject: CronSourceFixture.configuration(revision: 1))
                    .write(to: URL(fileURLWithPath: configPath))
                let first = manager.openGatewayWindow(for: .primary, newWindow: newWindow)
                let second = manager.openGatewayWindow(for: .primary, newWindow: newWindow)
                await first.value
                await second.value
                #expect(manager.openWindowCount(for: .primary) == (newWindow ? 2 : 1))
                #expect(manager.frontmostGatewayTarget == .primary)
                #expect(manager.hasVisibleWindows)
            }
        } catch {
            await fixture.gateway.shutdown()
            throw error
        }
        await fixture.gateway.shutdown()
    }

    @Test(arguments: ["show", "new window"])
    func `a retired socket cannot finish a primary main session open`(entrypoint: String) async throws {
        let configPath = TestIsolation.tempConfigPath()
        defer { try? FileManager.default.removeItem(atPath: configPath) }
        let fixture = CronSourceFixture(holding: "config.get")
        do {
            try await withIsolatedWebChatManager(
                primaryConnection: fixture.gateway,
                env: ["OPENCLAW_CONFIG_PATH": configPath])
            { manager in
                try JSONSerialization.data(withJSONObject: CronSourceFixture.configuration(revision: 1))
                    .write(to: URL(fileURLWithPath: configPath))
                let lease = try await fixture.gateway.acquireServerLease()
                let pending: Task<Void, Never>?
                if entrypoint == "show" {
                    manager.show()
                    pending = nil
                } else {
                    pending = manager.openGatewayWindow(for: .primary, newWindow: true)
                }
                try await fixture.requestRecorded.wait("held primary config request") {
                    fixture.requests.value.contains { $0.method == "config.get" }
                }
                try #require(fixture.requests.value.contains { $0.method == "config.get" })
                let request = try #require(fixture.requests.value.first { $0.method == "config.get" })
                // Retire only the socket: the manager generation, configured route,
                // and device-auth Gateway ID still match the delayed admission.
                await fixture.gateway._test_handleDisconnect(socketGeneration: lease.socketGeneration)
                #expect(fixture.gateway.serverLeaseMatchesCurrentRoute(lease))
                #expect(!fixture.gateway.serverLeaseMatchesCurrentState(lease))
                try request.socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                    "type": "res", "id": request.id, "ok": true,
                    "payload": ["config": ["session": ["scope": "global"]]],
                ])))
                if let pending {
                    await pending.value
                    #expect(!manager.hasVisibleWindows)
                } else {
                    #expect(await !self.eventually { manager.hasVisibleWindows })
                }
                #expect(manager.openWindowCount(for: .primary) == 0)
                #expect(manager.activeSessionKey == nil)
            }
        } catch {
            await fixture.gateway.shutdown()
            throw error
        }
        await fixture.gateway.shutdown()
    }

    @Test func `selecting a profile session preserves the primary active session`() async throws {
        try await withIsolatedWebChatManager { manager in
            manager.show(sessionKey: "primary-session")
            let connection = GatewayConnection(
                endpointProvider: { throw CancellationError() },
                supportsSharedEndpointRecovery: false)
            let transport = MacGatewayChatTransport(connection: connection)

            try? await transport.setActiveSessionKey("profile-session")

            #expect(manager.activeSessionKey == "primary-session")
            await connection.shutdown()
        }
    }

    @Test func `replacing the primary Gateway retires its windows and preserves profiles`() async throws {
        try await withIsolatedWebChatProfile { manager, profile in
            await manager.openGatewayWindow(for: .profile(profile.id), newWindow: true).value
            manager.show(sessionKey: "primary-proof")
            manager.show(sessionKey: "second-primary")
            let originalGatewayID = GatewayDiscoveryPreferences.deviceAuthGatewayID(root: OpenClawConfigFile.loadDict())

            manager.preparePrimaryGateway(gatewayID: originalGatewayID)
            #expect(manager.openWindowCount(for: .primary) == 2)
            #expect(manager.activeSessionKey == "second-primary")

            manager.preparePrimaryGateway(gatewayID: "replacement-primary")
            #expect(manager.openWindowCount(for: .primary) == 0)
            #expect(manager.activeSessionKey == nil)
            #expect(manager.hasVisibleWindows)
            #expect(manager.openWindowCount(for: .profile(profile.id)) == 1)
            manager.closeGatewayWindows(profileID: profile.id)
        }
    }

    @Test(arguments: [false, true])
    func `external Gateway replacement retires Primary chat only after admission`(refusedLookup: Bool) async throws {
        let configURL = URL(fileURLWithPath: TestIsolation.tempConfigPath())
        defer { try? FileManager.default.removeItem(at: configURL) }
        func config(host: String) throws -> Data {
            try JSONSerialization.data(withJSONObject: ["gateway": [
                "mode": "remote", "remote": ["transport": "direct", "url": "ws://\(host)", "token": "synthetic-token"],
            ]])
        }
        try config(host: "gateway-a.example.test").write(to: configURL)
        let primary = GatewayConnection(
            endpointProvider: { throw CancellationError() }, supportsSharedEndpointRecovery: false)
        do {
            try await withIsolatedWebChatProfile(
                primaryConnection: primary,
                env: [
                    "OPENCLAW_CONFIG_PATH": configURL.path,
                    "OPENCLAW_GATEWAY_TOKEN": nil,
                    "OPENCLAW_GATEWAY_PASSWORD": nil,
                ],
                defaults: [connectionModeKey: "unconfigured"])
            { manager, profile in
                let state = AppState(preview: true)
                let prepared = LockIsolated<[String?]>([])
                let preparing = AsyncTestSignal()
                let releasePreparation = AsyncTestGate()
                defer { releasePreparation.open() }
                let holdPreparation = LockIsolated(false)
                let store = GatewayEndpointStoreTests().makeStore(
                    sourceSnapshot: {
                        try await GatewayEndpointStore._testLiveSourceSnapshot(state: state, beforeConfigRead: {})
                    },
                    preparePrimaryGateway: { source in
                        prepared.withValue { $0.append(source.deviceAuthGatewayID) }
                        preparing.notify()
                        if holdPreparation.value { await releasePreparation.wait() }
                        manager.preparePrimaryGateway(gatewayID: source.deviceAuthGatewayID)
                        return true
                    })
                let original = try await store.requireEndpoint()
                let captured = try #require(original.sourceSelection)
                await manager.openGatewayWindow(for: .profile(profile.id), newWindow: true).value
                manager.show(sessionKey: "primary-on-a")
                #expect(manager.openWindowCount(for: .primary) == 1)
                #expect(manager.openWindowCount(for: .profile(profile.id)) == 1)
                prepared.setValue([])
                try config(host: "gateway-b.example.test").write(to: configURL)
                if refusedLookup {
                    await #expect(throws: CancellationError.self) {
                        try await store.requireEndpoint(ifSameSourceAs: captured)
                    }
                    #expect(prepared.value.isEmpty)
                    #expect(manager.activeSessionKey == "primary-on-a")
                    #expect(manager.openWindowCount(for: .primary) == 1)
                    #expect(store.routeRevision == original.revision)
                }
                holdPreparation.setValue(true)
                let pending = Task { try await store.requireEndpoint() }
                defer { pending.cancel() }
                try await preparing.wait("replacement awaiting Primary retirement") { !prepared.value.isEmpty }
                if case let .ready(_, url, _, _, _) = await store.currentState() {
                    #expect(url.host != "gateway-b.example.test")
                }
                #expect(manager.openWindowCount(for: .primary) == 1)
                releasePreparation.open()
                let replacement = try await pending.value
                #expect(replacement.config.url.host == "gateway-b.example.test")
                #expect(replacement.deviceAuthGatewayID != original.deviceAuthGatewayID)
                #expect(prepared.value == [replacement.deviceAuthGatewayID])
                #expect(manager.openWindowCount(for: .primary) == 0)
                #expect(manager.activeSessionKey == nil)
                #expect(manager.openWindowCount(for: .profile(profile.id)) == 1)
                #expect(manager.hasVisibleWindows)
                manager.closeGatewayWindows(profileID: profile.id)
            }
        } catch {
            await primary.shutdown()
            throw error
        }
        await primary.shutdown()
    }

    @Test func `hiding clears voice ownership and reopening restores the retained primary route`() async throws {
        try await withIsolatedWebChatProfile { manager, profile in
            manager.show(sessionKey: "first-primary")
            manager.show(sessionKey: "second-primary")
            #expect(manager.activeSessionKey == "second-primary")
            manager.show(sessionKey: "first-primary")
            #expect(manager.activeSessionKey == "first-primary")
            #expect(manager.openWindowCount(for: .primary) == 2)
            await manager.openGatewayWindow(for: .profile(profile.id)).value
            #expect(manager.frontmostGatewayTarget == .profile(profile.id))
            #expect(manager.activeSessionKey == "first-primary")

            manager.hideWindows()
            #expect(!manager.hasVisibleWindows)
            #expect(manager.activeSessionKey == nil)
            manager.recordActiveSessionKey("hidden-update")
            #expect(manager.activeSessionKey == nil)
            await manager.openGatewayWindow(for: .primary).value
            #expect(manager.activeSessionKey == "first-primary")
            #expect(manager.frontmostGatewayTarget == .primary)
            #expect(manager.openWindowCount(for: .primary) == 2)
        }
    }

    @Test(arguments: [false, true])
    func `retiring a profile connection releases its session observer`(closeAll: Bool) async throws {
        try await withIsolatedWebChatProfile { manager, profile in
            var connection: GatewayConnection? = await MacGatewayConnectionFleet.shared
                .connection(profileID: profile.id)
            weak var retiredConnection = connection
            await manager.openGatewayWindow(for: .profile(profile.id), newWindow: true).value
            let window = try #require(NSApp.windows.first { $0.isVisible && $0.title == "\(profile.name) — OpenClaw" })
            // AppKit may keep its previous key window alive after closing it.
            defer { withExtendedLifetime(window) {} }
            if closeAll {
                manager.close()
            } else {
                try await MacGatewayProfileStore.shared.remove(profileID: profile.id)
            }
            connection = nil

            try await TestWait.state("retired profile connection") { retiredConnection == nil }
            #expect(retiredConnection == nil)
        }
    }

    @Test func `closing a chat window retires observation and rejects late history cache writes`() async throws {
        let transport = ClosingWindowChatTransport()
        let cache = ClosingWindowTranscriptCache()
        let controller = WebChatSwiftUIWindowController(
            sessionKey: "main",
            transport: transport,
            transcriptCache: cache)
        defer {
            transport.releaseHistory.open()
            transport.finishEvents()
            controller.close()
        }

        controller.show()
        try await transport.changed.wait("held window history") { transport.historyStarted }
        try #require(transport.historyStarted)
        controller.close()
        transport.releaseHistory.open()
        try await transport.changed.wait("returned window history") { transport.historyReturned }
        try #require(transport.historyReturned)

        try await transport.changed.wait("retired window observation") { transport.observationTerminated }
        #expect(transport.observationTerminated)
        #expect(await cache.savedTranscripts.isEmpty)
    }

    private func eventually(_ predicate: @escaping () async -> Bool) async -> Bool {
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(3)
        while clock.now < deadline {
            if await predicate() { return true }
            try? await Task.sleep(for: .milliseconds(10))
        }
        return await predicate()
    }
}

@MainActor
func withIsolatedWebChatProfile(
    primaryConnection: GatewayConnection = .shared,
    env: [String: String?] = [:],
    defaults: [String: Any?] = [:],
    sourceLocation: SourceLocation = #_sourceLocation,
    _ body: @MainActor (WebChatManager, MacGatewayProfile) async throws -> Void) async throws
{
    try await withIsolatedWebChatManager(
        primaryConnection: primaryConnection, env: env, defaults: defaults, sourceLocation: sourceLocation)
    { manager in
        // Window admission uses the saved profile's account owner. Keep network
        // attempts on a test-owned loopback endpoint while exercising that lookup.
        let server = try await DashboardHTTPFixture.start()
        defer { server.stop() }
        let store = MacGatewayProfileStore.shared
        let attempt = try await store.beginBrowserSignIn(url: server.websocketURL("/\(UUID().uuidString)"))
        let profile = try await store.saveConnection(
            name: "Window fixture",
            token: nil,
            password: nil,
            attempt: attempt)
        var failure: (any Error)?
        do {
            try await body(manager, profile)
        } catch {
            failure = error
        }
        if try await store.profiles().contains(where: { $0.id == profile.id }) {
            try await store.remove(profileID: profile.id)
        }
        if let failure { throw failure }
    }
}

@MainActor
func withIsolatedWebChatManager(
    primaryConnection: GatewayConnection = .shared,
    env: [String: String?] = [:],
    defaults: [String: Any?] = [:],
    sourceLocation: SourceLocation = #_sourceLocation,
    _ body: (WebChatManager) async throws -> Void) async throws
{
    try await TestIsolation.withIsolatedState(env: env, defaults: defaults) {
        try await withWebChatManagerLifetime(
            primaryConnection: primaryConnection, sourceLocation: sourceLocation, body)
    }
}

@MainActor
func withWebChatManagerLifetime(
    primaryConnection: GatewayConnection = .shared,
    sourceLocation: SourceLocation = #_sourceLocation,
    _ body: (WebChatManager) async throws -> Void) async throws
{
    // Callers inspect NSApp before opening their first window.
    _ = AppKitTestSupport.application
    weak var retiredManager: WebChatManager?
    let suiteName = "WebChatSelectionTests.\(UUID().uuidString)"
    let defaults = try #require(UserDefaults(suiteName: suiteName))
    defer { defaults.removePersistentDomain(forName: suiteName) }
    var failure: (any Error)?
    do {
        let manager = WebChatManager(
            primaryConnection: primaryConnection,
            selection: MacGatewaySelectionPreferences(defaults: defaults))
        retiredManager = manager
        defer { manager.close() }
        try await body(manager)
    } catch {
        failure = error
    }
    // close() owns asynchronous fleet retirement. Keep the global lease
    // until that task releases its manager so it cannot shut down the next fixture.
    try await TestWait.state("retired Web Chat manager", sourceLocation: sourceLocation) { retiredManager == nil }
    #expect(retiredManager == nil)
    if let failure { throw failure }
}

private final class ClosingWindowChatTransport: @unchecked Sendable, OpenClawChatTransport {
    let changed = AsyncTestSignal()
    let releaseHistory = AsyncTestGate()
    private let lock = NSLock()
    private var didStartHistory = false
    private var didReturnHistory = false
    private var didTerminateObservation = false
    private let stream: AsyncStream<OpenClawChatTransportEvent>
    private let continuation: AsyncStream<OpenClawChatTransportEvent>.Continuation

    init() {
        (self.stream, self.continuation) = AsyncStream.makeStream()
        self.continuation.onTermination = { [weak self] _ in
            guard let self else { return }
            self.lock.withLock { self.didTerminateObservation = true }
            self.changed.notify()
        }
    }

    var historyStarted: Bool {
        self.lock.withLock { self.didStartHistory }
    }

    var historyReturned: Bool {
        self.lock.withLock { self.didReturnHistory }
    }

    var observationTerminated: Bool {
        self.lock.withLock { self.didTerminateObservation }
    }

    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        self.lock.withLock { self.didStartHistory = true }
        self.changed.notify()
        await self.releaseHistory.wait()
        self.lock.withLock { self.didReturnHistory = true }
        self.changed.notify()
        // A response may already have been decoded when its caller is canceled.
        return try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data("""
        {"sessionKey":"\(sessionKey)","sessionId":"late-history","thinkingLevel":"off",\
        "messages":[{"role":"assistant","content":[{"type":"text","text":"late Gateway history"}]}]}
        """.utf8))
    }

    func sendMessage(
        sessionKey _: String,
        message _: String,
        thinking _: String,
        idempotencyKey: String,
        attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        OpenClawChatSendResponse(runId: idempotencyKey, status: "accepted")
    }

    func requestHealth(timeoutMs _: Int) async throws -> Bool {
        true
    }

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        self.stream
    }

    func finishEvents() {
        self.continuation.finish()
    }
}

private actor ClosingWindowTranscriptCache: OpenClawChatTranscriptCache {
    private(set) var savedTranscripts: [[OpenClawChatMessage]] = []

    func loadSessions() async -> [OpenClawChatSessionEntry] {
        []
    }

    func loadTranscript(sessionKey _: String) async -> [OpenClawChatMessage] {
        []
    }

    func storeSessions(_: [OpenClawChatSessionEntry]) async {}

    func storeCanonicalTranscript(
        sessionKey _: String,
        agentID _: String?,
        messages: [OpenClawChatMessage],
        canonicalMessageIdempotencyKeys _: Set<String>) async
    {
        self.savedTranscripts.append(messages)
    }
}
