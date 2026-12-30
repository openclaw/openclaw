import ConcurrencyExtras
import Foundation
import os
import Testing
@testable import OpenClaw
@testable import OpenClawKit

private actor GatewayEndpointSourceGate {
    private var current: GatewayEndpointStore.SourceSnapshot
    private var readCount = 0
    private var suspendNext = false
    private var returnCapturedSource = false
    private var suspendedReadStarted = false
    private var startWaiters: [CheckedContinuation<Void, Never>] = []
    private var releaseWaiter: CheckedContinuation<Void, Never>?

    init(_ source: GatewayEndpointStore.SourceSnapshot) {
        self.current = source
    }

    func snapshot() async -> GatewayEndpointStore.SourceSnapshot {
        self.readCount += 1
        guard self.suspendNext else { return self.current }
        self.suspendNext = false
        let capturedSource = self.returnCapturedSource ? self.current : nil
        self.returnCapturedSource = false
        self.suspendedReadStarted = true
        for waiter in self.startWaiters {
            waiter.resume()
        }
        self.startWaiters.removeAll()
        await withCheckedContinuation { continuation in
            self.releaseWaiter = continuation
        }
        return capturedSource ?? self.current
    }

    func reads() -> Int {
        self.readCount
    }

    func suspendNextRead(returningCapturedSource: Bool = false) {
        self.suspendNext = true
        self.returnCapturedSource = returningCapturedSource
        self.suspendedReadStarted = false
    }

    func update(_ source: GatewayEndpointStore.SourceSnapshot) {
        self.current = source
    }

    func waitUntilSuspendedReadStarts() async {
        guard !self.suspendedReadStarted else { return }
        await withCheckedContinuation { continuation in
            self.startWaiters.append(continuation)
        }
    }

    func releaseSuspendedRead() {
        self.releaseWaiter?.resume()
        self.releaseWaiter = nil
    }
}

private actor GatewayEndpointRouteLookupGate {
    private var started = false
    private var startWaiters: [CheckedContinuation<Void, Never>] = []
    private var releaseWaiter: CheckedContinuation<Void, Never>?

    func lookup() async -> RemoteTunnelManager.Route? {
        self.started = true
        for waiter in self.startWaiters {
            waiter.resume()
        }
        self.startWaiters.removeAll()
        await withCheckedContinuation { continuation in
            self.releaseWaiter = continuation
        }
        return nil
    }

    func waitUntilStarted() async {
        guard !self.started else { return }
        await withCheckedContinuation { continuation in
            self.startWaiters.append(continuation)
        }
    }

    func release() {
        self.releaseWaiter?.resume()
        self.releaseWaiter = nil
    }
}

private actor GatewayEndpointRemoteEnsureGate {
    private let route: RemoteTunnelManager.Route
    private var installed = false
    private var lookupCount = 0
    private var ensureStarted = false
    private var lookupWaiters: [(count: Int, continuation: CheckedContinuation<Void, Never>)] = []
    private var ensureStartWaiters: [CheckedContinuation<Void, Never>] = []
    private var ensureReleaseWaiter: CheckedContinuation<Void, Never>?

    init(route: RemoteTunnelManager.Route) {
        self.route = route
    }

    func routeIfRunning() -> RemoteTunnelManager.Route? {
        self.lookupCount += 1
        let ready = self.lookupWaiters.filter { self.lookupCount >= $0.count }
        self.lookupWaiters.removeAll { self.lookupCount >= $0.count }
        for waiter in ready {
            waiter.continuation.resume()
        }
        return self.installed ? self.route : nil
    }

    func isCurrent(_ route: RemoteTunnelManager.Route) -> Bool {
        self.installed && route == self.route
    }

    func ensure() async -> RemoteTunnelManager.Route {
        self.ensureStarted = true
        for waiter in self.ensureStartWaiters {
            waiter.resume()
        }
        self.ensureStartWaiters.removeAll()
        await withCheckedContinuation { continuation in
            self.ensureReleaseWaiter = continuation
        }
        self.installed = true
        return self.route
    }

    func waitUntilLookupCount(_ count: Int) async {
        guard self.lookupCount < count else { return }
        await withCheckedContinuation { continuation in
            self.lookupWaiters.append((count, continuation))
        }
    }

    func waitUntilEnsureStarts() async {
        guard !self.ensureStarted else { return }
        await withCheckedContinuation { continuation in
            self.ensureStartWaiters.append(continuation)
        }
    }

    func releaseEnsure() {
        self.ensureReleaseWaiter?.resume()
        self.ensureReleaseWaiter = nil
    }
}

@Suite(.gatewayTLSStoreIsolated, .testWaitLimit)
struct GatewayEndpointStoreTests {
    @MainActor
    @Test func `live local source uses canonical default and named profile ports`() async throws {
        let configPath = TestIsolation.tempConfigPath()
        try Data(#"{"gateway":{"mode":"local"}}"#.utf8)
            .write(to: URL(fileURLWithPath: configPath))
        defer { try? FileManager.default.removeItem(atPath: configPath) }

        try await TestIsolation.withIsolatedState(
            env: [
                "OPENCLAW_CONFIG_PATH": configPath,
                "OPENCLAW_GATEWAY_PORT": nil,
            ],
            defaults: ["gatewayPort": nil])
        {
            let state = AppState(preview: true)
            let base = try await GatewayEndpointStore._testLiveSourceSnapshot(
                state: state,
                profile: AppProfile(environment: [:]),
                beforeConfigRead: {})
            let workProfile = AppProfile(environment: ["OPENCLAW_PROFILE": "work"])
            let work = try await GatewayEndpointStore._testLiveSourceSnapshot(
                state: state,
                profile: workProfile,
                beforeConfigRead: {})
            #expect(base.localPort == 18789)
            #expect(work.localPort == workProfile.defaultGatewayPort)
        }
    }

    @MainActor
    @Test(arguments: [false, true])
    func `SSH source binds effective destination before recovery effects`(explicitRemotePort: Bool) async throws {
        let configURL = URL(fileURLWithPath: TestIsolation.tempConfigPath())
        defer { try? FileManager.default.removeItem(at: configURL) }
        try await TestIsolation.withIsolatedState(env: [
            "OPENCLAW_CONFIG_PATH": configURL.path,
            "OPENCLAW_GATEWAY_PORT": nil,
            "OPENCLAW_GATEWAY_TOKEN": nil,
            "OPENCLAW_GATEWAY_PASSWORD": nil,
        ], defaults: [connectionModeKey: "unconfigured", "gatewayPort": nil]) {
            func config(port: Int) throws -> Data {
                var remote: [String: Any] = [
                    "transport": "ssh", "sshTarget": "operator@gateway.example", "token": "synthetic-token",
                ]
                if explicitRemotePort { remote["remotePort"] = 19989 }
                return try JSONSerialization.data(withJSONObject: [
                    "gateway": ["mode": "remote", "port": port, "remote": remote],
                ])
            }
            try config(port: 19789).write(to: configURL)
            let state = AppState(preview: true)
            let originalSource = try await GatewayEndpointStore._testLiveSourceSnapshot(
                state: state,
                beforeConfigRead: {})
            #expect(originalSource.mode == .remote)
            #expect(originalSource.sshRouteIdentity?.effectiveRemotePort == (explicitRemotePort ? 19989 : 19789))
            let sourceGate = GatewayEndpointSourceGate(originalSource)
            let running = LockIsolated<RemoteTunnelManager.Route?>(.init(localPort: 49218, generation: 7))
            let effects = LockIsolated<[String]>([])
            let store = self.makeStore(
                sourceSnapshot: { await sourceGate.snapshot() },
                remoteRouteIfRunning: { running.value },
                ensureRemoteTunnel: {
                    effects.withValue { $0.append("ensure") }
                    let route = RemoteTunnelManager.Route(localPort: 49219, generation: 8)
                    running.setValue(route)
                    return route
                },
                stopRemoteTunnel: { _, admitted in
                    guard await admitted() else { return }
                    effects.withValue { $0.append("stop") }
                })
            let original = try await store.requireEndpoint()
            try config(port: 19889).write(to: configURL)
            let replacement = try await GatewayEndpointStore._testLiveSourceSnapshot(state: state, beforeConfigRead: {})
            #expect(replacement.sshRouteIdentity?.effectiveRemotePort == (explicitRemotePort ? 19989 : 19889))
            #expect((originalSource.sshRouteIdentity == replacement.sshRouteIdentity) == explicitRemotePort)
            await sourceGate.update(replacement)
            running.setValue(nil)
            if explicitRemotePort {
                let sameSelection = try await store.requireEndpoint(ifSameSourceAs: originalSource)
                #expect(sameSelection.routeAuthority == 8)
            } else {
                await #expect(throws: CancellationError.self) {
                    try await store.requireEndpoint(ifSameSourceAs: originalSource)
                }
                await #expect(throws: CancellationError.self) {
                    try await store.recoverRemoteControlTunnel(expectedSource: originalSource, failedRouteAuthority: 7)
                }
                #expect(effects.value.isEmpty)
                #expect(store.routeRevision == original.revision)
                let fresh = try await store.requireEndpoint()
                #expect(fresh.routeAuthority == 8)
            }
            #expect(effects.value == ["ensure"])
        }
    }

    private func makeLaunchAgentSnapshot(
        env: [String: String] = [:],
        token: String? = nil,
        password: String? = nil) -> LaunchAgentPlistSnapshot
    {
        LaunchAgentPlistSnapshot(
            programArguments: [],
            environment: env,
            stdoutPath: nil,
            stderrPath: nil,
            port: nil,
            bind: nil,
            token: token,
            password: password)
    }

    private func makeDefaults() -> UserDefaults {
        let suiteName = "GatewayEndpointStoreTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func makeLaunchAgentTokenSnapshot(_ token: String) -> LaunchAgentPlistSnapshot {
        self.makeLaunchAgentSnapshot(env: ["OPENCLAW_GATEWAY_TOKEN": token], token: token)
    }

    private func makeLaunchAgentPasswordSnapshot(_ password: String) -> LaunchAgentPlistSnapshot {
        self.makeLaunchAgentSnapshot(env: ["OPENCLAW_GATEWAY_PASSWORD": password], password: password)
    }

    private func source(
        mode: AppState.ConnectionMode,
        token: String? = nil,
        password: String? = nil,
        localHost: String = "127.0.0.1",
        bindMode: String? = "loopback",
        scheme: String = "ws",
        transport: AppState.RemoteTransport = .ssh,
        directURL: URL? = nil,
        tlsFingerprint: String? = nil,
        sshHostKeyPolicy: String = "strict",
        deviceAuthGatewayID: String = "test-gateway-route",
        routingGeneration: UInt64? = nil) -> GatewayEndpointStore.SourceSnapshot
    {
        GatewayEndpointStore.SourceSnapshot(
            routingGeneration: routingGeneration,
            mode: mode,
            token: token,
            password: password,
            deviceAuthGatewayID: deviceAuthGatewayID,
            localPort: 18789,
            localHost: localHost,
            scheme: scheme,
            bindMode: bindMode,
            remoteTransport: transport,
            directRemoteURL: directURL,
            remoteTLSFingerprint: tlsFingerprint,
            sshRouteIdentity: mode == .remote && transport == .ssh
                ? .init(
                    target: "user@gateway.example",
                    identity: "",
                    hostKeyPolicy: sshHostKeyPolicy,
                    effectiveRemotePort: 18789,
                    configuredRemotePort: nil,
                    configuredRemoteURL: nil)
                : nil)
    }

    private func localAuthRoot(_ key: String, value: String) -> [String: Any] {
        ["gateway": ["auth": [key: value]]]
    }

    func makeStore(
        sourceSnapshot: @escaping @Sendable () async throws -> GatewayEndpointStore.SourceSnapshot,
        token: @escaping @Sendable () -> String? = { nil },
        remoteRouteIfRunning: @escaping @Sendable () async -> RemoteTunnelManager.Route? = { nil },
        remoteRouteIsCurrent: @escaping @Sendable (RemoteTunnelManager.Route) async -> Bool = { _ in true },
        canStartRemoteTunnel: @escaping @Sendable () -> Bool = { true },
        ensureRemoteTunnel: @escaping @Sendable () async throws -> RemoteTunnelManager.Route = {
            throw CancellationError()
        },
        stopRemoteTunnel: @escaping @Sendable (UInt64?, @escaping @Sendable () async -> Bool) async -> Void = { _, _ in
            Issue.record("Unexpected tunnel stop")
        },
        retireStaleRemoteTunnel: @escaping @Sendable (@escaping @Sendable () async -> Bool) async -> Void = { _ in
            Issue.record("Unexpected stale tunnel retirement")
        },
        preparePrimaryGateway: @escaping @MainActor @Sendable (GatewayEndpointStore.SourceSnapshot) async
            -> Bool = { _ in
                true
            },
        liveSourceIsCurrent: @escaping @Sendable (GatewayEndpointStore.SourceSnapshot) async -> Bool = { _ in true })
        -> GatewayEndpointStore
    {
        GatewayEndpointStore(deps: .init(
            token: token,
            password: { nil },
            localPort: { 18789 },
            localUnavailableReason: { nil },
            remoteRouteIfRunning: { _, admitted in
                guard await admitted() else { throw CancellationError() }
                return await remoteRouteIfRunning()
            },
            remoteRouteIsCurrent: { route, _, admitted in
                guard await admitted() else { return false }
                return await remoteRouteIsCurrent(route)
            },
            canStartRemoteTunnel: canStartRemoteTunnel,
            ensureRemoteTunnel: { admitted in
                guard await admitted() else { throw CancellationError() }
                return try await ensureRemoteTunnel()
            },
            stopRemoteTunnel: stopRemoteTunnel,
            retireStaleRemoteTunnel: retireStaleRemoteTunnel,
            preparePrimaryGateway: preparePrimaryGateway,
            liveSourceIsCurrent: liveSourceIsCurrent,
            sourceSnapshot: sourceSnapshot))
    }

    private func resolveMode(
        configMode: String? = nil,
        storedMode: String,
        remoteURL: String? = nil) -> EffectiveConnectionMode
    {
        let defaults = self.makeDefaults()
        defaults.set(storedMode, forKey: connectionModeKey)
        var gateway: [String: Any] = [:]
        if let configMode {
            gateway["mode"] = configMode
        }
        if let remoteURL {
            gateway["remote"] = ["url": remoteURL]
        }
        let root: [String: Any] = gateway.isEmpty ? [:] : ["gateway": gateway]
        return ConnectionModeResolver.resolve(root: root, defaults: defaults)
    }

    @Test func `local conflict remains unavailable across refresh until cleared`() async throws {
        let source = self.source(mode: .local)
        let store = self.makeStore(sourceSnapshot: { source })

        await store.setLocalUnavailableReason("Profile port conflict")
        await store.refresh()
        #expect(await store.currentState() == .unavailable(
            mode: .local,
            reason: "Profile port conflict",
            routeRevision: store.routeRevision))
        await #expect(throws: Error.self) {
            _ = try await store.requireEndpoint()
        }

        await store.setLocalUnavailableReason(nil)
        await store.refresh()
        guard case .ready = await store.currentState() else {
            Issue.record("Expected local endpoint to recover after conflict clears")
            return
        }
    }

    @Test func `stale local conflict cannot replace a healthy remote endpoint`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let remoteURL = try #require(URL(string: "ws://192.168.1.20:18789"))
            let localSource = self.source(mode: .local, token: "local-token")
            let remoteSource = self.source(
                mode: .remote,
                token: "remote-token",
                transport: .direct,
                directURL: remoteURL)
            let sourceGate = GatewayEndpointSourceGate(localSource)
            let store = self.makeStore(sourceSnapshot: { await sourceGate.snapshot() })
            _ = try await store.requireEndpoint()

            await sourceGate.update(remoteSource)
            let remote = try await store.requireEndpoint()
            await store.setLocalUnavailableReason("Profile port conflict")

            #expect(try await store.currentState() == .ready(
                mode: .remote,
                url: remoteURL,
                token: "remote-token",
                password: nil,
                routeRevision: #require(remote.revision)))
            #expect(try await store.requireEndpoint().revision == remote.revision)

            await sourceGate.update(localSource)
            await store.refresh()
            #expect(await store.currentState() == .unavailable(
                mode: .local,
                reason: "Profile port conflict",
                routeRevision: store.routeRevision))

            await store.setLocalUnavailableReason(nil)
            #expect(try await store.currentState() == .ready(
                mode: .local,
                url: #require(URL(string: "ws://127.0.0.1:18789")),
                token: "local-token",
                password: nil,
                routeRevision: #require(try await store.requireEndpoint().revision)))
        }
    }

    @Test func `local conflict does not claim an unconfigured endpoint`() async {
        await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let source = self.source(mode: .unconfigured)
            let store = self.makeStore(sourceSnapshot: { source })

            await store.setLocalUnavailableReason("Profile port conflict")

            #expect(await store.currentState() == .unavailable(
                mode: .unconfigured,
                reason: "Gateway not configured",
                routeRevision: store.routeRevision))
        }
    }

    private func dashboardURL(
        _ endpoint: String,
        mode: AppState.ConnectionMode,
        localBasePath: String,
        token: String? = nil,
        password: String? = nil,
        authToken: String? = nil) throws -> URL
    {
        let config: GatewayConnection.Config = try (
            url: #require(URL(string: endpoint)),
            token: token,
            password: password)
        return try GatewayEndpointStore.dashboardURL(
            for: config,
            mode: mode,
            localBasePath: localBasePath,
            authToken: authToken)
    }

    @MainActor
    @Test(arguments: ["password", "token"])
    func `unreadable remote reference blocks only operator sign in`(credential: String) async throws {
        let path = TestIsolation.tempConfigPath()
        defer { try? FileManager.default.removeItem(atPath: path) }
        try await TestIsolation.withIsolatedState(env: [
            "OPENCLAW_CONFIG_PATH": path,
            "OPENCLAW_GATEWAY_TOKEN": nil,
            "OPENCLAW_GATEWAY_PASSWORD": nil,
        ]) {
            let remote: [String: Any] = [
                "transport": "direct", "url": "wss://gateway.example.test",
                credential: ["source": "exec", "provider": "unavailable", "id": "gateway"],
            ]
            try #require(OpenClawConfigFile.saveDict(["gateway": ["mode": "remote", "remote": remote]]))
            let state = AppState(preview: true)
            let source = try await GatewayEndpointStore._testLiveSourceSnapshot(state: state, beforeConfigRead: {})
            let store = self.makeStore(sourceSnapshot: { source })
            await #expect(throws: ControlChannelError.self) { try await store.requireEndpoint() }
            let node = try await store.requireEndpoint(for: .node)
            let published = await store.currentState()
            #expect(node.config.token == nil && node.config.password == nil)
            #expect(MacNodeModeCoordinator.nodeDeviceAuthBinding(for: node).allowStoredDeviceAuth)
            #expect(MacNodeModeCoordinator.endpointState(published, matches: node))
        }
    }

    @Test(arguments: ["token", "password"], [false, true])
    func `local credentials prefer config while remote credentials retain env overrides`(
        credential: String,
        isRemote: Bool) throws
    {
        let kind = try #require(GatewayEndpointStore.Credential(rawValue: credential))
        var configuredAuth = [credential: "  configured-secret  "]
        if !isRemote {
            configuredAuth["mode"] = credential
        }
        let root: [String: Any] = [
            "gateway": [isRemote ? "remote" : "auth": configuredAuth],
        ]
        let resolved = GatewayEndpointStore.resolveGatewayCredential(
            kind,
            isRemote: isRemote,
            root: root,
            env: ["OPENCLAW_GATEWAY_\(credential.uppercased())": "stale-environment-secret"],
            launchdSnapshot: self.makeLaunchAgentSnapshot(
                token: "service-token",
                password: "service-password"))

        #expect(resolved == (isRemote ? "stale-environment-secret" : "configured-secret"))
    }

    @Test(arguments: [true, false])
    func `alternate local config uses its own auth fallback without borrowing service credentials`(
        matchingPlist: Bool)
    {
        let local = ["OPENCLAW_CONFIG_PATH": "/fixture/postgres.json"]
        let service = self.makeLaunchAgentSnapshot(env: matchingPlist ? local : [:], token: "service-token")
        for fallback in [nil, "configured-token"] {
            let remote = fallback.map { ["token": $0] } ?? [:]
            let root: [String: Any] = ["gateway": ["auth": ["mode": "token"], "remote": remote]]
            let credential = GatewayEndpointStore.resolveGatewayCredential(
                .token, isRemote: false, root: root, env: local, launchdSnapshot: service)
            #expect(credential == fallback)
        }
    }

    @Test func `resolve gateway token prefers env and falls back to launchd`() {
        let snapshot = self.makeLaunchAgentTokenSnapshot("launchd-token")

        let envToken = GatewayEndpointStore.resolveGatewayCredential(
            .token,
            isRemote: false,
            root: [:],
            env: ["OPENCLAW_GATEWAY_TOKEN": "env-token"],
            launchdSnapshot: snapshot)
        #expect(envToken == "env-token")

        let fallbackToken = GatewayEndpointStore.resolveGatewayCredential(
            .token,
            isRemote: false,
            root: [:],
            env: [:],
            launchdSnapshot: snapshot)
        #expect(fallbackToken == "launchd-token")
    }

    @Test func `resolve gateway token skips unresolved env template before launchd fallback`() throws {
        let snapshot = self.makeLaunchAgentTokenSnapshot("launchd-token")
        let root = self.localAuthRoot("token", value: "${OPENCLAW_GATEWAY_TOKEN}")

        let token = GatewayEndpointStore.resolveGatewayCredential(
            .token,
            isRemote: false,
            root: root,
            env: [:],
            launchdSnapshot: snapshot)
        #expect(token == "launchd-token")

        let url = try self.dashboardURL(
            "ws://127.0.0.1:18789",
            mode: .local,
            localBasePath: "/control",
            token: token)
        #expect(url.absoluteString == "http://127.0.0.1:18789/control/#token=launchd-token")
    }

    @Test func `resolve gateway token skips unresolved env shorthand before launchd fallback`() {
        let snapshot = self.makeLaunchAgentTokenSnapshot("launchd-token")
        let root = self.localAuthRoot("token", value: "$OPENCLAW_GATEWAY_TOKEN")

        let token = GatewayEndpointStore.resolveGatewayCredential(
            .token,
            isRemote: false,
            root: root,
            env: [:],
            launchdSnapshot: snapshot)
        #expect(token == "launchd-token")
    }

    @Test func `resolve gateway token resolves env template from app environment`() {
        let snapshot = self.makeLaunchAgentSnapshot(
            env: [
                "CUSTOM_GATEWAY_TOKEN": "service-token",
                "OPENCLAW_GATEWAY_TOKEN": "launchd-token",
            ],
            token: "launchd-token")
        let root = self.localAuthRoot("token", value: "${CUSTOM_GATEWAY_TOKEN}")

        let token = GatewayEndpointStore.resolveGatewayCredential(
            .token,
            isRemote: false,
            root: root,
            env: ["CUSTOM_GATEWAY_TOKEN": "  custom-token  "],
            launchdSnapshot: snapshot)
        #expect(token == "custom-token")
    }

    @Test func `resolve gateway token resolves env template from gateway service environment`() {
        let snapshot = self.makeLaunchAgentSnapshot(
            env: ["CUSTOM_GATEWAY_TOKEN": "  service-token  "])
        let root = self.localAuthRoot("token", value: "${CUSTOM_GATEWAY_TOKEN}")

        let token = GatewayEndpointStore.resolveGatewayCredential(
            .token,
            isRemote: false,
            root: root,
            env: ["CUSTOM_GATEWAY_TOKEN": "  "],
            launchdSnapshot: snapshot)
        #expect(token == "service-token")
    }

    @Test func `resolve gateway token resolves typed env secret ref from gateway service environment`() {
        let snapshot = self.makeLaunchAgentSnapshot(
            env: ["OPENCLAW_GATEWAY_TOKEN": "  service-token  "])
        let root: [String: Any] = [
            "gateway": [
                "auth": [
                    "token": [
                        "source": "env",
                        "provider": "default",
                        "id": "OPENCLAW_GATEWAY_TOKEN",
                    ],
                ],
            ],
        ]

        let token = GatewayEndpointStore.resolveGatewayCredential(
            .token,
            isRemote: false,
            root: root,
            env: [:],
            launchdSnapshot: snapshot)
        #expect(token == "service-token")
    }

    @Test func `typed env secret ref rejects absent provider without launchd fallback`() {
        let snapshot = self.makeLaunchAgentTokenSnapshot("launchd-token")
        let root: [String: Any] = [
            "gateway": ["auth": ["token": [
                "source": "env",
                "provider": "vault",
                "id": "OPENCLAW_GATEWAY_TOKEN",
            ]]],
        ]

        let token = GatewayEndpointStore.resolveGatewayCredential(
            .token,
            isRemote: false,
            root: root,
            env: [:],
            launchdSnapshot: snapshot)
        #expect(token == nil)
    }

    @Test func `typed env secret ref enforces provider source and allowlist`() {
        let snapshot = self.makeLaunchAgentTokenSnapshot("launchd-token")
        let deniedRoots: [[String: Any]] = [
            [
                "gateway": ["auth": ["token": [
                    "source": "env",
                    "provider": "vault",
                    "id": "OPENCLAW_GATEWAY_TOKEN",
                ]]],
                "secrets": ["providers": ["vault": ["source": "file"]]],
            ],
            [
                "gateway": ["auth": ["token": [
                    "source": "env",
                    "provider": "restricted",
                    "id": "OPENCLAW_GATEWAY_TOKEN",
                ]]],
                "secrets": ["providers": ["restricted": [
                    "source": "env",
                    "allowlist": ["OTHER_TOKEN"],
                ]]],
            ],
        ]

        for root in deniedRoots {
            let token = GatewayEndpointStore.resolveGatewayCredential(
                .token,
                isRemote: false,
                root: root,
                env: [:],
                launchdSnapshot: snapshot)
            #expect(token == nil)
        }
    }

    @Test func `typed env secret ref prefers gateway service environment`() {
        let snapshot = self.makeLaunchAgentSnapshot(env: ["GW_TOKEN": "service-token"])
        let root: [String: Any] = [
            "gateway": ["auth": ["token": [
                "source": "env",
                "provider": "restricted",
                "id": "GW_TOKEN",
            ]]],
            "secrets": ["providers": ["restricted": [
                "source": "env",
                "allowlist": ["GW_TOKEN"],
            ]]],
        ]

        let token = GatewayEndpointStore.resolveGatewayCredential(
            .token,
            isRemote: false,
            root: root,
            env: ["GW_TOKEN": "stale-app-token"],
            launchdSnapshot: snapshot)
        #expect(token == "service-token")
    }

    @Test func `typed env secret refs control final gateway handshake auth`() async throws {
        let snapshot = self.makeLaunchAgentSnapshot(
            env: [
                "GW_TOKEN": "custom-token",
                "GW_PASSWORD": "custom-password", // pragma: allowlist secret
                "OPENCLAW_GATEWAY_TOKEN": "fallback-token",
            ],
            token: "fallback-token")
        let allowedRoot: [String: Any] = [
            "gateway": ["auth": [
                "mode": "token",
                "token": ["source": "env", "provider": "restricted", "id": "GW_TOKEN"],
                "password": ["source": "env", "provider": "restricted", "id": "GW_PASSWORD"],
            ]],
            "secrets": ["providers": ["restricted": [
                "source": "env",
                "allowlist": ["GW_TOKEN", "GW_PASSWORD"],
            ]]],
        ]
        let deniedRoot: [String: Any] = [
            "gateway": ["auth": [
                "mode": "token",
                "token": ["source": "env", "provider": "restricted", "id": "GW_TOKEN"],
            ]],
            "secrets": ["providers": ["restricted": [
                "source": "env",
                "allowlist": ["OTHER_TOKEN"],
            ]]],
        ]
        let passwordRoot: [String: Any] = [
            "gateway": ["auth": [
                "mode": "password",
                "token": ["source": "env", "provider": "restricted", "id": "GW_TOKEN"],
                "password": ["source": "env", "provider": "restricted", "id": "GW_PASSWORD"],
            ]],
            "secrets": ["providers": ["restricted": [
                "source": "env",
                "allowlist": ["GW_TOKEN", "GW_PASSWORD"],
            ]]],
        ]
        let trustedProxyRoot: [String: Any] = [
            "gateway": ["auth": [
                "mode": "trusted-proxy",
                "token": ["source": "env", "provider": "restricted", "id": "GW_TOKEN"],
                "password": ["source": "env", "provider": "restricted", "id": "GW_PASSWORD"],
            ]],
            "secrets": ["providers": ["restricted": [
                "source": "env",
                "allowlist": ["GW_TOKEN", "GW_PASSWORD"],
            ]]],
        ]

        let remoteTokenRoot: [String: Any] = [
            "gateway": [
                "auth": [
                    "password": ["source": "env", "provider": "restricted", "id": "GW_PASSWORD"],
                ],
                "remote": ["token": "remote-token"],
            ],
            "secrets": ["providers": ["restricted": [
                "source": "env",
                "allowlist": ["GW_PASSWORD"],
            ]]],
        ]
        let remotePasswordRoot: [String: Any] = [
            "gateway": [
                "auth": [
                    "token": ["source": "env", "provider": "restricted", "id": "GW_TOKEN"],
                ],
                "remote": ["password": "remote-password"],
            ],
            "secrets": ["providers": ["restricted": [
                "source": "env",
                "allowlist": ["GW_TOKEN"],
            ]]],
        ]
        let remotePasswordWithLocalPasswordRefRoot: [String: Any] = [
            "gateway": [
                "auth": [
                    "password": ["source": "env", "provider": "restricted", "id": "GW_PASSWORD"],
                ],
                "remote": ["password": "remote-password"],
            ],
            "secrets": ["providers": ["restricted": [
                "source": "env",
                "allowlist": ["GW_PASSWORD"],
            ]]],
        ]
        let trustedProxyRemotePasswordRoot: [String: Any] = [
            "gateway": [
                "auth": ["mode": "trusted-proxy"],
                "remote": ["password": "remote-password"],
            ],
        ]
        let remoteTokenSnapshot = self.makeLaunchAgentSnapshot(
            env: ["GW_PASSWORD": "custom-password"], // pragma: allowlist secret
            password: "custom-password")
        let serviceTokenSnapshot = self.makeLaunchAgentSnapshot(
            env: [
                "GW_PASSWORD": "custom-password", // pragma: allowlist secret
                "OPENCLAW_GATEWAY_TOKEN": "service-token",
            ],
            token: "service-token")
        let remotePasswordSnapshot = self.makeLaunchAgentSnapshot(env: ["GW_TOKEN": "custom-token"])
        let remotePasswordWithServiceTokenSnapshot = self.makeLaunchAgentSnapshot(
            env: [
                "GW_PASSWORD": "custom-password", // pragma: allowlist secret
                "OPENCLAW_GATEWAY_TOKEN": "service-token",
            ],
            token: "service-token")
        let noAuthSnapshot = self.makeLaunchAgentSnapshot(env: [:])

        let cases: [(
            root: [String: Any],
            token: String?,
            password: String?,
            authPresent: Bool,
            launchdSnapshot: LaunchAgentPlistSnapshot)] = [
            (allowedRoot, "custom-token", nil, true, snapshot),
            (deniedRoot, nil, nil, false, snapshot),
            (passwordRoot, nil, "custom-password", true, snapshot), // pragma: allowlist secret
            (trustedProxyRoot, nil, "custom-password", true, snapshot), // pragma: allowlist secret
            (remoteTokenRoot, nil, "custom-password", true, remoteTokenSnapshot), // pragma: allowlist secret
            (remoteTokenRoot, "service-token", nil, true, serviceTokenSnapshot),
            (
                ["gateway": ["auth": ["password": "$GW_PASSWORD"]]],
                "service-token",
                nil,
                true,
                self.makeLaunchAgentTokenSnapshot("service-token")),
            (
                ["gateway": ["auth": ["password": "${GW_PASSWORD}"]]],
                "service-token",
                nil,
                true,
                self.makeLaunchAgentTokenSnapshot("service-token")),
            (remotePasswordRoot, nil, "remote-password", true, remotePasswordSnapshot), // pragma: allowlist secret
            (
                remotePasswordWithLocalPasswordRefRoot,
                "service-token",
                nil,
                true,
                remotePasswordWithServiceTokenSnapshot),
            (trustedProxyRemotePasswordRoot, nil, nil, false, noAuthSnapshot),
        ]
        for testCase in cases {
            let config = try GatewayEndpointStore._testLocalConfig(
                root: testCase.root,
                env: [:],
                launchdSnapshot: testCase.launchdSnapshot)
            #expect(config.token == testCase.token)
            #expect(config.password == testCase.password)
            let recordedAuth = OSAllocatedUnfairLock<(present: Bool, token: String?, password: String?)>(
                initialState: (false, nil, nil))
            let session = GatewayTestWebSocketSession(taskFactory: {
                GatewayTestWebSocketTask(sendHook: { _, message, sendIndex in
                    guard sendIndex == 0,
                          let params = GatewayWebSocketTestSupport.connectRequestParams(from: message)
                    else { return }
                    let auth = params["auth"] as? [String: Any]
                    let authPresent = auth != nil
                    let token = auth?["token"] as? String
                    let password = auth?["password"] as? String
                    recordedAuth.withLock { $0 = (authPresent, token, password) }
                })
            })
            let channel = GatewayChannelActor(
                url: config.url,
                token: config.token,
                password: config.password,
                session: WebSocketSessionBox(session: session),
                connectOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions)
            try await channel.connect()

            let auth = recordedAuth.withLock { $0 }
            #expect(auth.present == testCase.authPresent)
            #expect(auth.token == testCase.token)
            #expect(auth.password == testCase.password)
            await channel.shutdown()
        }
    }

    @Test func `inferred gateway auth selects one typed credential surface`() throws {
        let tokenRoot: [String: Any] = [
            "gateway": ["auth": [
                "token": ["source": "env", "provider": "restricted", "id": "GW_TOKEN"],
            ]],
            "secrets": ["providers": ["restricted": [
                "source": "env",
                "allowlist": ["GW_TOKEN"],
            ]]],
        ]
        let passwordRoot: [String: Any] = [
            "gateway": ["auth": [
                "password": ["source": "env", "provider": "restricted", "id": "GW_PASSWORD"],
            ]],
            "secrets": ["providers": ["restricted": [
                "source": "env",
                "allowlist": ["GW_PASSWORD"],
            ]]],
        ]
        let tokenSnapshot = self.makeLaunchAgentSnapshot(env: ["GW_TOKEN": "custom-token"])
        let passwordSnapshot = self.makeLaunchAgentSnapshot(env: ["GW_PASSWORD": "custom-password"])
        let tokenWithAmbientPassword = self.makeLaunchAgentSnapshot(
            env: [
                "GW_TOKEN": "custom-token",
                "OPENCLAW_GATEWAY_PASSWORD": "ambient-password",
            ],
            password: "ambient-password")
        let passwordWithAmbientToken = self.makeLaunchAgentSnapshot(
            env: [
                "GW_PASSWORD": "custom-password",
                "OPENCLAW_GATEWAY_TOKEN": "ambient-token",
            ],
            token: "ambient-token")

        let cases: [([String: Any], LaunchAgentPlistSnapshot, String?, String?)] = [
            (tokenRoot, tokenSnapshot, "custom-token", nil),
            (passwordRoot, passwordSnapshot, nil, "custom-password"),
            (tokenRoot, tokenWithAmbientPassword, nil, "ambient-password"),
            (passwordRoot, passwordWithAmbientToken, "ambient-token", nil),
        ]
        for (root, snapshot, expectedToken, expectedPassword) in cases {
            let config = try GatewayEndpointStore._testLocalConfig(
                root: root,
                env: [:],
                launchdSnapshot: snapshot)
            #expect(config.token == expectedToken)
            #expect(config.password == expectedPassword)
        }
    }

    @Test func `inferred gateway auth follows service environment over app only fallback`() throws {
        let snapshot = self.makeLaunchAgentTokenSnapshot("service-token")
        let config = try GatewayEndpointStore._testLocalConfig(
            root: [:],
            env: ["OPENCLAW_GATEWAY_PASSWORD": "app-password"], // pragma: allowlist secret
            launchdSnapshot: snapshot)

        #expect(config.token == "service-token")
        #expect(config.password == nil)
    }

    @Test func `inferred gateway auth masks ambient password behind unresolved local password ref`() throws {
        let snapshot = self.makeLaunchAgentSnapshot(
            env: [
                "OPENCLAW_GATEWAY_TOKEN": "service-token",
                "OPENCLAW_GATEWAY_PASSWORD": "service-password", // pragma: allowlist secret
            ],
            token: "service-token",
            password: "service-password")
        let root: [String: Any] = [
            "gateway": ["auth": ["password": [
                "source": "env",
                "provider": "restricted",
                "id": "MISSING_SERVICE_PASSWORD",
            ]]],
            "secrets": ["providers": ["restricted": [
                "source": "env",
                "allowlist": ["MISSING_SERVICE_PASSWORD"],
            ]]],
        ]
        let config = try GatewayEndpointStore._testLocalConfig(
            root: root,
            env: [:],
            launchdSnapshot: snapshot)

        #expect(config.token == "service-token")
        #expect(config.password == nil)
    }

    @Test func `typed env secret ref stays authoritative over app environment`() {
        let snapshot = self.makeLaunchAgentTokenSnapshot("service-token")
        let root: [String: Any] = [
            "gateway": ["auth": ["token": [
                "source": "file",
                "provider": "default",
                "id": "/token",
            ]]],
        ]

        let token = GatewayEndpointStore.resolveGatewayCredential(
            .token,
            isRemote: false,
            root: root,
            env: ["OPENCLAW_GATEWAY_TOKEN": "app-token"],
            launchdSnapshot: snapshot)
        #expect(token == nil)
    }

    @Test func `built in env default wins source alias collision`() {
        let snapshot = self.makeLaunchAgentTokenSnapshot("service-token")
        let root: [String: Any] = [
            "gateway": ["auth": ["token": [
                "source": "env",
                "provider": "default",
                "id": "OPENCLAW_GATEWAY_TOKEN",
            ]]],
            "secrets": ["providers": ["default": ["source": "file"]]],
        ]

        let token = GatewayEndpointStore.resolveGatewayCredential(
            .token,
            isRemote: false,
            root: root,
            env: [:],
            launchdSnapshot: snapshot)
        #expect(token == "service-token")
    }

    @Test func `unsupported or malformed typed token refs suppress launchd fallback`() {
        let snapshot = self.makeLaunchAgentTokenSnapshot("launchd-token")
        let refs: [[String: Any]] = [
            ["source": "file", "provider": "default", "id": "/token"],
            [
                "source": "env",
                "provider": "default",
                "id": "OPENCLAW_GATEWAY_TOKEN",
                "extra": true,
            ],
        ]

        for ref in refs {
            let root: [String: Any] = ["gateway": ["auth": ["token": ref]]]
            let token = GatewayEndpointStore.resolveGatewayCredential(
                .token,
                isRemote: false,
                root: root,
                env: [:],
                launchdSnapshot: snapshot)
            #expect(token == nil)
        }
    }

    @Test func `resolve gateway token keeps invalid env template as plaintext`() {
        let snapshot = self.makeLaunchAgentTokenSnapshot("launchd-token")
        let root = self.localAuthRoot("token", value: "${custom_gateway_token}")

        let token = GatewayEndpointStore.resolveGatewayCredential(
            .token,
            isRemote: false,
            root: root,
            env: ["custom_gateway_token": "custom-token"],
            launchdSnapshot: snapshot)
        #expect(token == "${custom_gateway_token}")
    }

    @Test func `resolve gateway token omits unresolved env template without fallback`() throws {
        let root = self.localAuthRoot("token", value: "${OPENCLAW_GATEWAY_TOKEN}")

        let token = GatewayEndpointStore.resolveGatewayCredential(
            .token,
            isRemote: false,
            root: root,
            env: [:],
            launchdSnapshot: nil)
        #expect(token == nil)

        let url = try self.dashboardURL(
            "ws://127.0.0.1:18789",
            mode: .local,
            localBasePath: "/control",
            token: token)
        #expect(url.absoluteString == "http://127.0.0.1:18789/control/")
    }

    @Test func `resolve gateway token ignores launchd in remote mode`() {
        let snapshot = self.makeLaunchAgentTokenSnapshot("launchd-token")

        let token = GatewayEndpointStore.resolveGatewayCredential(
            .token,
            isRemote: true,
            root: [:],
            env: [:],
            launchdSnapshot: snapshot)
        #expect(token == nil)
    }

    @Test func `resolve gateway token uses remote config token`() {
        let token = GatewayEndpointStore.resolveGatewayCredential(
            .token,
            isRemote: true,
            root: [
                "gateway": [
                    "remote": [
                        "token": "  remote-token  ",
                    ],
                ],
            ],
            env: [:],
            launchdSnapshot: nil)
        #expect(token == "remote-token")
    }

    @Test func `remote password resolver trims remote config password`() {
        let root: [String: Any] = [
            "gateway": [
                "remote": [
                    "password": "  remote-pass  ",
                ],
            ],
        ]

        #expect(GatewayRemoteConfig.resolvePasswordString(root: root) == "remote-pass")
    }

    @Test func `resolve gateway password falls back to launchd`() {
        let snapshot = self.makeLaunchAgentPasswordSnapshot("launchd-pass")

        let password = GatewayEndpointStore.resolveGatewayCredential(
            .password,
            isRemote: false,
            root: [:],
            env: [:],
            launchdSnapshot: snapshot)
        #expect(password == "launchd-pass")
    }

    @Test func `resolve gateway password skips unresolved env template before launchd fallback`() {
        let snapshot = self.makeLaunchAgentPasswordSnapshot("launchd-pass")
        let root = self.localAuthRoot("password", value: "${OPENCLAW_GATEWAY_PASSWORD}")

        let password = GatewayEndpointStore.resolveGatewayCredential(
            .password,
            isRemote: false,
            root: root,
            env: [:],
            launchdSnapshot: snapshot)
        #expect(password == "launchd-pass")
    }

    @Test func `resolve gateway password skips unresolved env shorthand before launchd fallback`() {
        let snapshot = self.makeLaunchAgentPasswordSnapshot("launchd-pass")
        let root = self.localAuthRoot("password", value: "$OPENCLAW_GATEWAY_PASSWORD")

        let password = GatewayEndpointStore.resolveGatewayCredential(
            .password,
            isRemote: false,
            root: root,
            env: [:],
            launchdSnapshot: snapshot)
        #expect(password == "launchd-pass")
    }

    @Test func `resolve gateway password resolves env template from gateway service environment`() {
        let snapshot = self.makeLaunchAgentSnapshot(
            env: ["CUSTOM_GATEWAY_PASSWORD": "  service-pass  "])
        let root = self.localAuthRoot("password", value: "${CUSTOM_GATEWAY_PASSWORD}")

        let password = GatewayEndpointStore.resolveGatewayCredential(
            .password,
            isRemote: false,
            root: root,
            env: [:],
            launchdSnapshot: snapshot)
        #expect(password == "service-pass")
    }

    @Test func `resolve gateway password resolves typed env secret ref from gateway service environment`() {
        let snapshot = self.makeLaunchAgentSnapshot(
            env: ["OPENCLAW_GATEWAY_PASSWORD": "  service-pass  "])
        let root: [String: Any] = [
            "gateway": [
                "auth": [
                    "password": [
                        "source": "env",
                        "provider": "default",
                        "id": "OPENCLAW_GATEWAY_PASSWORD",
                    ],
                ],
            ],
        ]

        let password = GatewayEndpointStore.resolveGatewayCredential(
            .password,
            isRemote: false,
            root: root,
            env: [:],
            launchdSnapshot: snapshot)
        #expect(password == "service-pass")
    }

    @Test func `unsupported typed password ref suppresses launchd fallback`() {
        let snapshot = self.makeLaunchAgentPasswordSnapshot("launchd-pass")
        let root: [String: Any] = [
            "gateway": ["auth": ["password": [
                "source": "store",
                "provider": "default",
                "id": "OPENCLAW_GATEWAY_PASSWORD",
            ]]],
        ]

        let password = GatewayEndpointStore.resolveGatewayCredential(
            .password,
            isRemote: false,
            root: root,
            env: [:],
            launchdSnapshot: snapshot)
        #expect(password == nil)
    }

    @Test func `connection mode resolver prefers config mode over defaults`() {
        let resolved = self.resolveMode(configMode: " local ", storedMode: "remote")
        #expect(resolved.mode == .local)
    }

    @Test func `connection mode resolver trims config mode`() {
        let resolved = self.resolveMode(configMode: " remote ", storedMode: "local")
        #expect(resolved.mode == .remote)
    }

    @Test func `connection mode resolver falls back to defaults when missing config`() {
        let resolved = self.resolveMode(storedMode: "remote")
        #expect(resolved.mode == .remote)
    }

    @Test func `connection mode resolver falls back to defaults on unknown config`() {
        let resolved = self.resolveMode(configMode: "staging", storedMode: "local")
        #expect(resolved.mode == .local)
    }

    @Test func `connection mode resolver prefers remote URL when mode missing`() {
        let resolved = self.resolveMode(storedMode: "local", remoteURL: " ws://umbrel:18789 ")
        #expect(resolved.mode == .remote)
    }
}

extension GatewayEndpointStoreTests {
    @Test func `intentional tailnet fallback replaces its captured loopback endpoint`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let sourceGate = GatewayEndpointSourceGate(self.source(mode: .local, bindMode: "tailnet"))
            let store = self.makeStore(sourceSnapshot: { await sourceGate.snapshot() })
            let loopback = try await store.requireEndpoint()
            await sourceGate.update(self.source(mode: .local, localHost: "100.64.1.8", bindMode: "tailnet"))

            let result = await store.maybeFallbackToTailnet(from: loopback.config.url)
            let fallback = try #require(result)

            #expect(fallback.config.url.host == "100.64.1.8")
            #expect(fallback.revision != loopback.revision)
        }
    }

    @MainActor
    @Test(arguments: [false, true])
    func `pending local readiness cannot override a foreign port owner`(initiallyReady: Bool) async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let source = self.source(mode: .local)
            let holdNext = LockIsolated(false)
            let entered = LockIsolated(false)
            let preparing = AsyncTestSignal()
            let release = AsyncTestGate()
            defer { release.open() }
            let store = self.makeStore(sourceSnapshot: { source }, preparePrimaryGateway: { _ in
                if holdNext.withValue({ let hold = $0
                    $0 = false
                    return hold })
                {
                    entered.setValue(true)
                    preparing.notify()
                    await release.wait()
                }
                return true
            })
            if initiallyReady { _ = try await store.requireEndpoint() }
            holdNext.setValue(true)
            let pending = Task { try await store.requireEndpoint() }
            defer { pending.cancel() }
            try await preparing.wait("pending local publication") { entered.value }
            await store.setLocalUnavailableReason("Profile port conflict")
            let unavailable = await store.currentState()
            release.open()
            await #expect(throws: CancellationError.self) { try await pending.value }
            #expect(await store.currentState() == unavailable)
            await #expect(throws: GatewayEndpointStore.LocalEndpointUnavailable.self) {
                try await store.requireEndpoint()
            }
            await store.setLocalUnavailableReason(nil)
            #expect(try await store.requireEndpoint().config.url.host == "127.0.0.1")
        }
    }

    @MainActor
    @Test(arguments: [false, true])
    func `pending SSH publication cannot replace a newer physical route`(publishSuccessor: Bool) async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let source = self.source(mode: .remote)
            let originalRoute = RemoteTunnelManager.Route(localPort: 49218, generation: 7)
            let successorRoute = RemoteTunnelManager.Route(localPort: 49219, generation: 8)
            let running = LockIsolated<RemoteTunnelManager.Route?>(originalRoute)
            let holdNext = LockIsolated(false)
            let entered = LockIsolated(false)
            let preparing = AsyncTestSignal()
            let release = AsyncTestGate()
            defer { release.open() }
            let store = self.makeStore(
                sourceSnapshot: { source },
                remoteRouteIfRunning: { running.value },
                remoteRouteIsCurrent: { running.value == $0 },
                ensureRemoteTunnel: {
                    running.setValue(successorRoute)
                    return successorRoute
                },
                preparePrimaryGateway: { _ in
                    if holdNext.withValue({ let hold = $0
                        $0 = false
                        return hold })
                    {
                        entered.setValue(true)
                        preparing.notify()
                        await release.wait()
                    }
                    return true
                })
            let original = try await store.requireEndpoint()
            holdNext.setValue(true)
            let pending = Task { try await store.requireEndpoint() }
            defer { pending.cancel() }
            try await preparing.wait("pending SSH publication") { entered.value }
            if publishSuccessor {
                running.setValue(nil)
                #expect(try await store.ensureRemoteControlTunnel() == successorRoute.localPort)
            } else {
                running.setValue(successorRoute)
            }
            let revision = store.routeRevision
            release.open()
            await #expect(throws: CancellationError.self) { try await pending.value }
            #expect(store.routeRevision == revision)
            let fresh = try await store.requireEndpoint()
            #expect(fresh.routeAuthority == 8)
            #expect(fresh.config.url.port == 49219)
            #expect(fresh.revision != original.revision)
        }
    }

    @Test func `SSH configuration failure identity does not depend on diagnostic wording`() {
        var original = self.source(mode: .remote)
        original.sshConfigurationResult = .failure(.init(underlyingError: NSError(
            domain: "RemotePortTunnel", code: 3, userInfo: [NSLocalizedDescriptionKey: "First diagnostic"])))
        var reworded = original
        reworded.sshConfigurationResult = .failure(.init(underlyingError: NSError(
            domain: "RemotePortTunnel", code: 3, userInfo: [NSLocalizedDescriptionKey: "Reworded diagnostic"])))
        #expect(original == reworded)
        #expect(original.hasSameConnectionIdentity(as: reworded))
    }

    @MainActor
    @Test(arguments: ["", "operator@bad host"], [false, true])
    func `invalid current SSH selection is actionable while obsolete lookup is effect free`(
        target: String, initiallyReady: Bool) async throws
    {
        let configURL = URL(fileURLWithPath: TestIsolation.tempConfigPath())
        defer { try? FileManager.default.removeItem(at: configURL) }
        func config(_ target: String) throws -> Data {
            try JSONSerialization.data(withJSONObject: ["gateway": [
                "mode": "remote", "remote": ["transport": "ssh", "sshTarget": target, "token": "synthetic-token"],
            ]])
        }
        let valid = try config("operator@gateway.example.test")
        let invalid = try config(target)
        try (initiallyReady ? valid : invalid).write(to: configURL)
        try await TestIsolation.withIsolatedState(env: [
            "OPENCLAW_CONFIG_PATH": configURL.path, "OPENCLAW_GATEWAY_PORT": nil,
            "OPENCLAW_GATEWAY_TOKEN": nil, "OPENCLAW_GATEWAY_PASSWORD": nil,
            "OPENCLAW_GATEWAY_TLS": nil, "OPENCLAW_GATEWAY_BIND": nil,
        ], defaults: [connectionModeKey: "unconfigured", hostsLocalGatewayWithRemotePrimaryKey: false]) {
            let state = AppState(preview: true)
            let observations = LockIsolated(0)
            let starts = LockIsolated(0)
            let stops = LockIsolated(0)
            let retirements = LockIsolated(0)
            let originalRoute = RemoteTunnelManager.Route(localPort: 49218, generation: 7)
            let replacementRoute = RemoteTunnelManager.Route(localPort: 49219, generation: 8)
            let running = LockIsolated<RemoteTunnelManager.Route?>(initiallyReady ? originalRoute : nil)
            let store = self.makeStore(
                sourceSnapshot: {
                    try await GatewayEndpointStore._testLiveSourceSnapshot(state: state, beforeConfigRead: {})
                },
                remoteRouteIfRunning: {
                    observations.withValue { $0 += 1 }
                    return running.value
                },
                remoteRouteIsCurrent: { running.value == $0 },
                canStartRemoteTunnel: { starts.withValue { $0 += 1 }
                    return true
                },
                ensureRemoteTunnel: {
                    running.setValue(replacementRoute)
                    return replacementRoute
                },
                retireStaleRemoteTunnel: { admitted in
                    guard await admitted() else { return }
                    stops.withValue { $0 += 1 }
                    if running.withValue({ let owned = $0 != nil
                        $0 = nil
                        return owned })
                    {
                        retirements.withValue { $0 += 1 }
                    }
                },
                liveSourceIsCurrent: { source in
                    await MainActor.run { state.gatewayRoutingGeneration == source.routingGeneration }
                })
            if initiallyReady {
                let ready = try await store.requireEndpoint()
                let captured = try #require(ready.sourceSelection)
                let before = await store.currentState()
                observations.setValue(0)
                try invalid.write(to: configURL)
                await #expect(throws: CancellationError.self) {
                    try await store.requireEndpoint(ifSameSourceAs: captured)
                }
                #expect(await store.currentState() == before)
                #expect(store.routeRevision == ready.revision)
                #expect(observations.value == 0 && starts.value == 0 && stops.value == 0)
                #expect(running.value == originalRoute)
            }
            await store.refresh()
            guard case let .unavailable(.remote, reason, _) = await store.currentState() else {
                Issue.record("Current invalid SSH selection must replace stale readiness with unavailable")
                return
            }
            #expect(running.value == nil)
            #expect(stops.value > 0)
            #expect(retirements.value == (initiallyReady ? 1 : 0))
            #expect(reason.contains("Remote mode is not configured"))
            #expect(reason.contains("Check the SSH target in Connection settings."))
            let revision = store.routeRevision
            let capturedInvalid = try await GatewayEndpointStore._testLiveSourceSnapshot(
                state: state, beforeConfigRead: {})
            #expect(capturedInvalid.sshConfiguration == nil)
            func expectActionableFailure(_ operation: () async throws -> Void) async {
                do {
                    try await operation()
                    Issue.record("An invalid SSH selection must not resolve an endpoint")
                } catch {
                    #expect(!(error is CancellationError))
                    #expect((error as NSError).domain == "GatewayEndpoint")
                    #expect(error.localizedDescription.contains("Remote mode is not configured"))
                    #expect(error.localizedDescription.contains("Check the SSH target in Connection settings."))
                }
            }
            await expectActionableFailure { _ = try await store.requireEndpoint() }
            await expectActionableFailure { _ = try await store.ensureRemoteControlTunnel() }
            await expectActionableFailure { try await store.recoverRemoteControlTunnel(
                expectedSource: capturedInvalid,
                failedRouteAuthority: 7)
            }
            #expect(store.routeRevision == revision)
            #expect(observations.value == 0 && starts.value == 0)
            #expect(running.value == nil)
            #expect(retirements.value == (initiallyReady ? 1 : 0))
            try valid.write(to: configURL)
            let corrected = try await store.requireEndpoint()
            #expect(corrected.config.url.port == 49219)
            #expect(corrected.routeAuthority == 8)
            #expect(running.value == replacementRoute)
            #expect(starts.value == 1)
            #expect(corrected.sourceSelection?.sshConfiguration?.target.host == "gateway.example.test")
        }
    }

    @MainActor
    @Test(arguments: [false, true], ["target", "credential"])
    func `canonical SSH edit refuses observation before the watcher advances`(
        initiallyReady: Bool, selection: String) async throws
    {
        let configURL = URL(fileURLWithPath: TestIsolation.tempConfigPath())
        defer { try? FileManager.default.removeItem(at: configURL) }
        func config(target: String, token: String = "synthetic-token") throws -> Data {
            try JSONSerialization.data(withJSONObject: ["gateway": [
                "mode": "remote", "remote": ["transport": "ssh", "sshTarget": target, "token": token],
            ]])
        }
        try config(target: "operator@gateway-a.example.test").write(to: configURL)
        let replacementTarget = selection == "target"
            ? "operator@gateway-b.example.test" : "operator@gateway-a.example.test"
        let replacementToken = selection == "credential" ? "synthetic-replacement-token" : "synthetic-token"
        let replacementConfig = try config(target: replacementTarget, token: replacementToken)
        try await TestIsolation.withIsolatedState(env: [
            "OPENCLAW_CONFIG_PATH": configURL.path, "OPENCLAW_GATEWAY_PORT": nil,
            "OPENCLAW_GATEWAY_TOKEN": nil, "OPENCLAW_GATEWAY_PASSWORD": nil,
            "OPENCLAW_GATEWAY_TLS": nil, "OPENCLAW_GATEWAY_BIND": nil,
        ], defaults: [connectionModeKey: "unconfigured"]) {
            let state = AppState(preview: true)
            let generation = state.gatewayRoutingGeneration
            let editPending = LockIsolated(false)
            let effects = LockIsolated(0)
            let starts = LockIsolated(0)
            let originalRoute = RemoteTunnelManager.Route(localPort: 49218, generation: 7)
            let replacementRoute = RemoteTunnelManager.Route(localPort: 49219, generation: 8)
            let store = GatewayEndpointStore(deps: .init(
                token: { nil },
                password: { nil },
                localPort: { 18789 },
                localUnavailableReason: { nil },
                remoteRouteIfRunning: { expected, admitted in
                    if editPending.withValue({ let edit = $0
                        $0 = false
                        return edit })
                    {
                        try replacementConfig.write(to: configURL)
                    }
                    guard await admitted(), let actual = try? RemotePortTunnel.configuration(), expected == actual
                    else { throw CancellationError() }
                    effects.withValue { $0 += 1 }
                    return actual.target.host == "gateway-b.example.test" ? replacementRoute : originalRoute
                },
                remoteRouteIsCurrent: { observed, expected, admitted in
                    guard await admitted(), let actual = try? RemotePortTunnel.configuration() else { return false }
                    let current = actual.target.host == "gateway-b.example.test" ? replacementRoute : originalRoute
                    return observed == current && expected == actual
                },
                canStartRemoteTunnel: { starts.withValue { $0 += 1 }
                    return false
                },
                ensureRemoteTunnel: { _ in throw CancellationError() },
                liveSourceIsCurrent: { source in
                    await MainActor.run { state.gatewayRoutingGeneration == source.routingGeneration }
                },
                sourceSnapshot: {
                    try await GatewayEndpointStore._testLiveSourceSnapshot(state: state, beforeConfigRead: {})
                }))
            let healthRequests = LockIsolated(0)
            let session = GatewayTestWebSocketSession(taskFactory: {
                GatewayTestWebSocketTask(sendHook: { socket, message, _ in
                    guard GatewayWebSocketTestSupport.requestMethod(from: message) == "health",
                          let id = GatewayWebSocketTestSupport.requestID(from: message) else { return }
                    healthRequests.withValue { $0 += 1 }
                    socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id)))
                })
            })
            let gateway = GatewayConnection(
                testEndpointProvider: { try await store.requireEndpoint() },
                admittedEndpointProvider: { try await store.requireEndpoint(ifSameSourceAs: $0) },
                currentEndpointRevision: { store.routeRevision },
                sessionBox: WebSocketSessionBox(session: session))
            do {
                let originalLease = initiallyReady ? try await gateway.acquireServerLease() : nil
                let before = await store.currentState()
                let revision = store.routeRevision
                let sockets = session.snapshotMakeCount()
                let requests = healthRequests.value
                if let originalLease { #expect(gateway.serverLeaseMatchesCurrentState(originalLease)) }
                effects.setValue(0)
                editPending.setValue(true)
                await #expect(throws: CancellationError.self) { try await gateway.acquireServerLease() }
                #expect(state.gatewayRoutingGeneration == generation)
                #expect(state.remoteTarget == "operator@gateway-a.example.test")
                #expect(await store.currentState() == before)
                #expect(store.routeRevision == revision)
                #expect(effects.value == 0 && starts.value == 0)
                #expect(session.snapshotMakeCount() == sockets && session.snapshotCancelCount() == 0)
                #expect(healthRequests.value == requests)
                if let originalLease { #expect(gateway.serverLeaseMatchesCurrentState(originalLease)) }
                let fresh = try await store.requireEndpoint()
                #expect(fresh.routeAuthority == (selection == "target" ? 8 : 7))
                #expect(effects.value == 1)
                #expect(fresh.config.token == replacementToken)
                #expect(fresh.sourceSelection?.sshConfiguration?.target.host ==
                    (selection == "target" ? "gateway-b.example.test" : "gateway-a.example.test"))
                let freshLease = try await gateway.acquireServerLease()
                #expect(gateway.serverLeaseMatchesCurrentState(freshLease))
                if let originalLease { #expect(!gateway.serverLeaseMatchesCurrentState(originalLease)) }
            } catch {
                await gateway.shutdown()
                throw error
            }
            await gateway.shutdown()
        }
    }

    @MainActor
    @Test func `admitted missing SSH tunnel can retire readiness and reconnect`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let source = self.source(mode: .remote, routingGeneration: 7)
            let running = LockIsolated<RemoteTunnelManager.Route?>(.init(localPort: 49218, generation: 7))
            let successor = RemoteTunnelManager.Route(localPort: 49219, generation: 8)
            let started = LockIsolated(false)
            let changed = AsyncTestSignal()
            let release = AsyncTestGate()
            defer { release.open() }
            let store = self.makeStore(
                sourceSnapshot: { source },
                remoteRouteIfRunning: { running.value },
                remoteRouteIsCurrent: { running.value == $0 },
                ensureRemoteTunnel: {
                    started.setValue(true)
                    changed.notify()
                    await release.wait()
                    running.setValue(successor)
                    return successor
                })
            let original = try await store.requireEndpoint()
            running.setValue(nil)
            let pending = Task { try await store.requireEndpoint() }
            defer { pending.cancel() }
            try await changed.wait("admitted missing tunnel ensure") { started.value }
            if case .connecting = await store.currentState() {
            } else {
                Issue.record("Admitted missing tunnel must enter connecting")
            }
            #expect(store.routeRevision != original.revision)
            release.open()
            let connected = try await pending.value
            #expect(connected.routeAuthority == 8)
            #expect(connected.config.url.port == 49219)
        }
    }

    @MainActor
    @Test func `healthy SSH lookup bounds canonical source rebuilds`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let source = self.source(mode: .remote, routingGeneration: 7)
            let reads = LockIsolated(0)
            let route = RemoteTunnelManager.Route(localPort: 49218, generation: 7)
            let store = GatewayEndpointStore(deps: .init(
                token: { nil },
                password: { nil },
                localPort: { 18789 },
                localUnavailableReason: { nil },
                remoteRouteIfRunning: { _, admitted in
                    guard await admitted(), await admitted() else { throw CancellationError() }
                    return route
                },
                remoteRouteIsCurrent: { observed, _, admitted in
                    await admitted() && observed == route
                },
                canStartRemoteTunnel: { false },
                ensureRemoteTunnel: { _ in throw CancellationError() },
                liveSourceIsCurrent: { $0.routingGeneration == 7 },
                sourceSnapshot: { reads.withValue { $0 += 1 }
                    return source
                }))
            let original = try await store.requireEndpoint()
            reads.setValue(0)
            let unchanged = try await store.requireEndpoint()
            #expect(unchanged.revision == original.revision)
            #expect(reads.value == 5)
        }
    }

    @Test func `exited SSH candidate cannot retire Primary chat`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let source = self.source(mode: .remote)
            let retirements = LockIsolated(0)
            let store = self.makeStore(
                sourceSnapshot: { source },
                remoteRouteIfRunning: { .init(localPort: 49218, generation: 7) },
                remoteRouteIsCurrent: { _ in false },
                preparePrimaryGateway: { _ in
                    retirements.withValue { $0 += 1 }
                    return true
                })
            await #expect(throws: CancellationError.self) { try await store.requireEndpoint() }
            #expect(retirements.value == 0)
        }
    }

    @Test func `SSH ensure checks routes before and after chat retirement`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let source = self.source(mode: .remote)
            let effects = LockIsolated<[String]>([])
            let attempts = LockIsolated<UInt64>(6)
            let store = self.makeStore(
                sourceSnapshot: { source },
                remoteRouteIsCurrent: { route in
                    effects.withValue { $0.append("verify-\(route.generation)") }
                    return route.generation == 8
                },
                ensureRemoteTunnel: {
                    let generation = attempts.withValue { $0 += 1
                        return $0
                    }
                    effects.withValue { $0.append("ensure-\(generation)") }
                    return .init(localPort: 49219, generation: generation)
                },
                preparePrimaryGateway: { _ in
                    effects.withValue { $0.append("retire-chat") }
                    return true
                })
            let endpoint = try await store.requireEndpoint()
            #expect(endpoint.routeAuthority == 8)
            #expect(effects.value == ["ensure-7", "verify-7", "ensure-8", "verify-8", "retire-chat", "verify-8"])
        }
    }

    @Test func `Tailnet fallback rejects a live address change during chat preparation`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let sourceGate = GatewayEndpointSourceGate(self.source(mode: .local, bindMode: "tailnet"))
            let liveHost = LockIsolated("127.0.0.1")
            let store = self.makeStore(
                sourceSnapshot: { await sourceGate.snapshot() },
                preparePrimaryGateway: { source in
                    if source.localHost == "100.64.1.8" { liveHost.setValue("100.64.1.9") }
                    return true
                },
                liveSourceIsCurrent: { GatewayEndpointStore.liveSourceIsCurrent(
                    $0, currentRoutingGeneration: 1, currentTailnetIP: liveHost.value) })
            let loopback = try await store.requireEndpoint()
            let tailnet = self.source(
                mode: .local, localHost: "100.64.1.8", bindMode: "tailnet", routingGeneration: 1)
            liveHost.setValue("100.64.1.8")
            await sourceGate.update(tailnet)
            #expect(await store.maybeFallbackToTailnet(from: loopback.config.url) == nil)
            if case let .ready(_, url, _, _, _) = await store.currentState() {
                #expect(url.host != "100.64.1.8")
            }
        }
    }

    @MainActor
    @Test(arguments: [false, true])
    func `superseded recovery candidate converges on newest same selection route`(publishSuccessor: Bool) async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let source = self.source(mode: .remote)
            let running = LockIsolated(RemoteTunnelManager.Route(localPort: 49219, generation: 8))
            let holdNext = LockIsolated(false)
            let entered = LockIsolated(false)
            let preparing = AsyncTestSignal()
            let release = AsyncTestGate()
            defer { release.open() }
            let store = self.makeStore(
                sourceSnapshot: { source },
                remoteRouteIfRunning: { running.value },
                remoteRouteIsCurrent: { running.value == $0 },
                ensureRemoteTunnel: { running.value },
                preparePrimaryGateway: { _ in
                    if holdNext.withValue({ let hold = $0
                        $0 = false
                        return hold })
                    {
                        entered.setValue(true)
                        preparing.notify()
                        await release.wait()
                    }
                    return true
                })
            _ = try await store.requireEndpoint()
            holdNext.setValue(true)
            let pending = Task { try await store.recoverRemoteControlTunnel(
                expectedSource: source, failedRouteAuthority: 7) }
            defer { pending.cancel() }
            try await preparing.wait("recovery candidate preparation") { entered.value }
            running.setValue(.init(localPort: 49220, generation: 9))
            if publishSuccessor { _ = try await store.requireEndpoint() }
            release.open()
            try await pending.value
            let endpoint = try await store.requireEndpoint()
            #expect(endpoint.routeAuthority == 9)
            #expect(endpoint.config.url.port == 49220)
        }
    }

    @Test func `refused chat preparation cannot return an earlier ready endpoint`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let source = self.source(mode: .local)
            let admitted = LockIsolated(true)
            let store = self.makeStore(
                sourceSnapshot: { source },
                preparePrimaryGateway: { _ in admitted.value })
            let original = try await store.requireEndpoint()
            admitted.setValue(false)
            await #expect(throws: CancellationError.self) { try await store.requireEndpoint() }
            #expect(store.routeRevision == original.revision)
        }
    }

    @Test(arguments: ["observation", "verification"])
    func `retired sources cannot authorize tunnel observation effects`(entrypoint: String) async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let sourceGate = GatewayEndpointSourceGate(self.source(mode: .remote, token: "original-token"))
            let replacement = self.source(mode: .remote, token: "replacement-token")
            let effects = LockIsolated<[String]>([])
            let route = RemoteTunnelManager.Route(localPort: 49218, generation: 7)
            let store = GatewayEndpointStore(deps: .init(
                token: { nil },
                password: { nil },
                localPort: { 18789 },
                localUnavailableReason: { nil },
                remoteRouteIfRunning: { _, admitted in
                    if entrypoint == "observation" { await sourceGate.update(replacement) }
                    guard await admitted() else { throw CancellationError() }
                    return nil
                },
                remoteRouteIsCurrent: { observed, _, admitted in
                    #expect(observed == route)
                    await sourceGate.update(replacement)
                    guard await admitted() else { return false }
                    effects.withValue { $0.append("verify") }
                    return true
                },
                canStartRemoteTunnel: { true },
                ensureRemoteTunnel: { admitted in
                    guard await admitted() else { throw CancellationError() }
                    effects.withValue { $0.append("ensure") }
                    return route
                },
                preparePrimaryGateway: { _ in
                    effects.withValue { $0.append("prepare-chat") }
                    return true
                },
                liveSourceIsCurrent: { _ in true },
                sourceSnapshot: { await sourceGate.snapshot() }))
            await #expect(throws: CancellationError.self) { try await store.requireEndpoint() }
            #expect(effects.value == (entrypoint == "observation" ? [] : ["ensure"]))
        }
    }

    @Test func `captured source lookup refuses before resolving a successor tunnel`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let originalSource = self.source(mode: .remote, token: "same-token", transport: .ssh)
            let sourceGate = GatewayEndpointSourceGate(originalSource)
            let running = LockIsolated<RemoteTunnelManager.Route?>(.init(localPort: 49218, generation: 7))
            let ensures = LockIsolated(0)
            let store = self.makeStore(
                sourceSnapshot: { await sourceGate.snapshot() },
                remoteRouteIfRunning: { running.value },
                ensureRemoteTunnel: {
                    ensures.withValue { $0 += 1 }
                    let route = RemoteTunnelManager.Route(localPort: 49219, generation: 8)
                    running.setValue(route)
                    return route
                })
            let original = try await store.requireEndpoint()
            let captured = try #require(original.sourceSelection)
            running.setValue(nil)
            await sourceGate.update(self.source(
                mode: .remote, token: "same-token", transport: .ssh, sshHostKeyPolicy: "openssh"))
            await #expect(throws: CancellationError.self) {
                try await store.requireEndpoint(ifSameSourceAs: captured)
            }
            #expect(ensures.value == 0)
            #expect(store.routeRevision == original.revision)
            let fresh = try await store.requireEndpoint()
            #expect(ensures.value == 1)
            #expect(fresh.routeAuthority == 8)
        }
    }

    @Test(arguments: ["current", "tls", "ssh", "queued-ssh"])
    func `remote recovery admits source before any tunnel effect`(selection: String) async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let originalSource = self.source(mode: .remote, token: "same-token", transport: .ssh)
            let sourceGate = GatewayEndpointSourceGate(originalSource)
            let running = LockIsolated<RemoteTunnelManager.Route?>(.init(localPort: 49218, generation: 7))
            let effects = LockIsolated<[String]>([])
            let storeBox = LockIsolated<GatewayEndpointStore?>(nil)
            let store = self.makeStore(
                sourceSnapshot: { await sourceGate.snapshot() },
                remoteRouteIfRunning: { running.value },
                ensureRemoteTunnel: {
                    effects.withValue { $0.append("ensure") }
                    let route = RemoteTunnelManager.Route(localPort: 49219, generation: 8)
                    running.setValue(route)
                    return route
                },
                stopRemoteTunnel: { _, admitted in
                    if selection == "queued-ssh" {
                        await sourceGate.update(self.source(
                            mode: .remote,
                            token: "same-token",
                            transport: .ssh,
                            sshHostKeyPolicy: "openssh"))
                        _ = try? await storeBox.value?.requireEndpoint()
                    }
                    guard await admitted() else { return }
                    effects.withValue { $0.append("stop") }
                    running.setValue(nil)
                })
            storeBox.setValue(store)
            let original = try await store.requireEndpoint()
            let captured = try #require(original.sourceSelection)
            if selection != "current" {
                if selection != "queued-ssh" {
                    await sourceGate.update(self.source(
                        mode: .remote,
                        token: "same-token",
                        transport: .ssh,
                        tlsFingerprint: selection == "tls" ? String(repeating: "a", count: 64) : nil,
                        sshHostKeyPolicy: selection == "ssh" ? "openssh" : "strict"))
                }
                await #expect(throws: CancellationError.self) {
                    try await store.recoverRemoteControlTunnel(expectedSource: captured, failedRouteAuthority: 7)
                }
                #expect(effects.value.isEmpty)
                #expect(running.value?.generation == 7)
            } else {
                try await store.recoverRemoteControlTunnel(expectedSource: captured, failedRouteAuthority: 7)
                #expect(effects.value == ["stop", "ensure"])
                let recovered = try await store.requireEndpoint()
                #expect(recovered.routeAuthority == 8)
            }
        }
    }

    @MainActor
    @Test func `canonical token edit before watcher refuses recovery without retiring readiness`() async throws {
        let configPath = TestIsolation.tempConfigPath()
        defer { try? FileManager.default.removeItem(atPath: configPath) }
        func write(_ token: String) throws {
            try JSONSerialization.data(withJSONObject: ["gateway": [
                "mode": "remote", "remote": [
                    "transport": "ssh",
                    "sshTarget": "fixture@gateway.example.test",
                    "token": token,
                ],
            ]]).write(to: URL(fileURLWithPath: configPath))
        }
        try write("synthetic-before")
        try await TestIsolation.withIsolatedState(
            env: ["OPENCLAW_CONFIG_PATH": configPath],
            defaults: [
                connectionModeKey: "unconfigured",
                hostsLocalGatewayWithRemotePrimaryKey: false,
            ]) {
                let state = AppState(preview: true)
                let gate = GatewayEndpointRouteLookupGate()
                let ensures = LockIsolated(0)
                let refusals = LockIsolated(0)
                let store = self.makeStore(
                    sourceSnapshot: { try await GatewayEndpointStore._testLiveSourceSnapshot(
                        state: state,
                        beforeConfigRead: {}) },
                    remoteRouteIfRunning: { .init(localPort: 49218, generation: 7) },
                    ensureRemoteTunnel: { ensures.withValue { $0 += 1 }
                        throw CancellationError()
                    },
                    stopRemoteTunnel: { _, admitted in
                        _ = await gate.lookup()
                        guard await admitted() else { refusals.withValue { $0 += 1 }
                            return
                        }
                        Issue.record("Obsolete canonical selection stopped a tunnel")
                    },
                    liveSourceIsCurrent: { source in
                        await MainActor.run { state.gatewayRoutingGeneration == source.routingGeneration }
                    })
                let original = try await store.requireEndpoint()
                let ready = await store.currentState()
                let captured = try #require(original.sourceSelection)
                let generation = state.gatewayRoutingGeneration
                let recovery = Task { try await store.recoverRemoteControlTunnel(
                    expectedSource: captured,
                    failedRouteAuthority: 7) }
                await gate.waitUntilStarted()
                try write("synthetic-after")
                #expect(state.gatewayRoutingGeneration == generation)
                await gate.release()
                await #expect(throws: CancellationError.self) { try await recovery.value }
                #expect(refusals.value == 1)
                #expect(ensures.value == 0)
                #expect(await store.currentState() == ready)
                #expect(store.routeRevision == original.revision)
            }
    }

    @Test func `older recovery preserves newer same selection readiness when its stop is refused`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let source = self.source(mode: .remote, token: "same-token", transport: .ssh)
            let running = LockIsolated<RemoteTunnelManager.Route?>(.init(localPort: 49218, generation: 7))
            let stops = LockIsolated(0)
            let refusals = LockIsolated(0)
            let ensures = LockIsolated(0)
            let stopGate = GatewayEndpointRouteLookupGate()
            let store = self.makeStore(
                sourceSnapshot: { source },
                remoteRouteIfRunning: { running.value },
                remoteRouteIsCurrent: { running.value == $0 },
                ensureRemoteTunnel: {
                    ensures.withValue { $0 += 1 }
                    let route = RemoteTunnelManager.Route(localPort: 49219, generation: 8)
                    running.setValue(route)
                    return route
                },
                stopRemoteTunnel: { _, admitted in
                    let call = stops.withValue { $0 += 1
                        return $0
                    }
                    if call == 1 { _ = await stopGate.lookup() }
                    guard await admitted() else {
                        refusals.withValue { $0 += 1 }
                        return
                    }
                    running.setValue(nil)
                })
            let original = try await store.requireEndpoint()
            let captured = try #require(original.sourceSelection)
            let older = Task { try await store.recoverRemoteControlTunnel(
                expectedSource: captured,
                failedRouteAuthority: 7) }
            await stopGate.waitUntilStarted()
            try await store.recoverRemoteControlTunnel(expectedSource: captured, failedRouteAuthority: 7)
            let newer = try await store.requireEndpoint()
            let ready = await store.currentState()
            #expect(newer.revision != original.revision)
            #expect(newer.routeAuthority == 8)
            await stopGate.release()
            try await older.value
            #expect(refusals.value == 1)
            #expect(ensures.value == 1)
            #expect(await store.currentState() == ready)
            #expect(store.routeRevision == newer.revision)
            #expect(running.value == .init(localPort: 49219, generation: 8))
            try await store.recoverRemoteControlTunnel(expectedSource: captured, failedRouteAuthority: 7)
            #expect(ensures.value == 1)
            #expect(stops.value == 2)
            #expect(store.routeRevision == newer.revision)
            #expect(running.value == .init(localPort: 49219, generation: 8))
        }
    }

    @Test(arguments: ["tls", "ssh"])
    func `published selection survives tunnel recreation but not policy replacement`(policy: String) async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let originalSource = self.source(mode: .remote, token: "same-token", transport: .ssh)
            let sourceGate = GatewayEndpointSourceGate(originalSource)
            let route = LockIsolated(RemoteTunnelManager.Route(localPort: 49218, generation: 7))
            let store = self.makeStore(
                sourceSnapshot: { await sourceGate.snapshot() },
                remoteRouteIfRunning: { route.value })
            let original = try await store.requireEndpoint()
            route.setValue(.init(localPort: 49219, generation: 8))
            let recreated = try await store.requireEndpoint()
            let originalSelection = try #require(original.sourceSelection)
            let recreatedSelection = try #require(recreated.sourceSelection)
            #expect(original.routeAuthority != recreated.routeAuthority)
            #expect(originalSelection.hasSameConnectionIdentity(as: recreatedSelection))

            let replacementSource = self.source(
                mode: .remote,
                token: "same-token",
                transport: .ssh,
                tlsFingerprint: policy == "tls" ? String(repeating: "a", count: 64) : nil,
                sshHostKeyPolicy: policy == "ssh" ? "openssh" : "strict")
            await sourceGate.update(replacementSource)
            let replaced = try await store.requireEndpoint()
            let replacedSelection = try #require(replaced.sourceSelection)
            #expect(original.config.token == replaced.config.token)
            #expect(!originalSelection.hasSameConnectionIdentity(as: replacedSelection))
        }
    }

    @Test func `ensuring an already running SSH route preserves compatibility ownership`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let source = self.source(mode: .remote, transport: .ssh)
            let route = RemoteTunnelManager.Route(localPort: 49218, generation: 7)
            let ensureCalls = LockIsolated(0)
            let store = self.makeStore(
                sourceSnapshot: { source },
                remoteRouteIfRunning: { route },
                ensureRemoteTunnel: {
                    ensureCalls.withValue { $0 += 1 }
                    return route
                })
            let original = try await store.requireEndpoint()
            var alerts = ControlChannelCompatibilityAlerts()
            _ = alerts.observeEndpoint(revision: store.routeRevision)
            let issue = try #require(GatewayCompatibilityIssue(error: GatewayConnectAuthError(
                message: "protocol mismatch",
                detailCode: "INVALID_REQUEST",
                canRetryWithDeviceToken: false,
                expectedProtocol: 3)))
            let presentation = alerts.prepare(issue, generation: alerts.routeGeneration)
            #expect(presentation != nil)

            let port = try await store.ensureRemoteControlTunnel()
            let reused = try await store.requireEndpoint()
            _ = alerts.observeEndpoint(revision: store.routeRevision)

            #expect(port == route.localPort)
            #expect(ensureCalls.value == 0)
            #expect(reused.revision == original.revision)
            #expect(alerts.presentation == presentation)
        }
    }

    @MainActor
    @Test(arguments: [AppState.RemoteTransport.direct, .ssh])
    func `non-ready route replacement retires the previous compatibility presentation`(
        transport: AppState.RemoteTransport) async throws
    {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let url = try #require(URL(string: "wss://gateway-a.example.test:49217"))
            let sourceA = self.source(mode: .remote, transport: .direct, directURL: url, routingGeneration: 1)
            let sourceGate = GatewayEndpointSourceGate(sourceA)
            let store = self.makeStore(
                sourceSnapshot: { await sourceGate.snapshot() },
                canStartRemoteTunnel: { false })
            var alerts = ControlChannelCompatibilityAlerts()
            await store.refresh()
            _ = alerts.observeEndpoint(revision: store.routeRevision)
            let issue = try #require(GatewayCompatibilityIssue(error: GatewayConnectAuthError(
                message: "protocol mismatch",
                detailCode: "INVALID_REQUEST",
                canRetryWithDeviceToken: false,
                expectedProtocol: 3)))
            let original = alerts.prepare(issue, generation: alerts.routeGeneration)
            #expect(original != nil)

            await sourceGate.update(self.source(
                mode: .remote,
                localHost: "100.64.1.8",
                bindMode: "tailnet",
                scheme: "wss",
                transport: .direct,
                directURL: url,
                routingGeneration: 2))
            await store.refresh()
            _ = alerts.observeEndpoint(revision: store.routeRevision)
            #expect(alerts.presentation == original)

            await sourceGate.update(self.source(mode: .remote, transport: transport, routingGeneration: 3))
            await store.refresh()
            let replacement = await store.currentState()
            #expect(replacement.routeRevision == store.routeRevision)
            _ = alerts.observeEndpoint(revision: store.routeRevision)
            if case .ready = replacement {
                Issue.record("replacement must remain non-ready")
            }
            #expect(alerts.presentation == nil)
            let projected = alerts.updateConnection(
                generation: alerts.routeGeneration,
                state: .degraded("replacement route unavailable"))
            #expect(projected == .degraded("replacement route unavailable"))

            let pendingRoute = alerts.routeGeneration
            await sourceGate.update(self.source(
                mode: .remote, transport: transport, deviceAuthGatewayID: "another-route", routingGeneration: 4))
            await store.refresh()
            #expect(await store.currentState().routeRevision != replacement.routeRevision)
            _ = alerts.observeEndpoint(revision: store.routeRevision)
            let staleSuccess = alerts.updateConnection(generation: pendingRoute, state: .connected)
            #expect(staleSuccess == nil)
        }
    }

    @MainActor
    @Test(arguments: [AppState.ConnectionMode.local, .remote])
    func `first readiness preserves the admitted mismatch and still refreshes the control connection`(
        mode: AppState.ConnectionMode) async throws
    {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let url = try #require(URL(string: "wss://gateway.example.test:49217"))
            let source = self.source(mode: mode, transport: .direct, directURL: url)
            let store = self.makeStore(sourceSnapshot: { source })
            var transitions = GatewayEndpointTransition()
            var alerts = ControlChannelCompatibilityAlerts()
            let initial = await store.currentState()
            #expect(initial.routeRevision > 0)
            let refreshInitially = transitions.shouldRefresh(for: initial)
            #expect(!refreshInitially)
            _ = alerts.observeEndpoint(revision: store.routeRevision)
            let admittedGeneration = alerts.routeGeneration

            let endpoint = try await store.requireEndpoint()
            let ready = await store.currentState()
            #expect(endpoint.revision == initial.routeRevision)
            let refreshOnReady = transitions.shouldRefresh(for: ready)
            let refreshOnDuplicate = transitions.shouldRefresh(for: ready)
            #expect(refreshOnReady)
            #expect(!refreshOnDuplicate)
            _ = alerts.observeEndpoint(revision: store.routeRevision)
            let issue = try #require(GatewayCompatibilityIssue(error: GatewayConnectAuthError(
                message: "protocol mismatch",
                detailCode: "INVALID_REQUEST",
                canRetryWithDeviceToken: false,
                expectedProtocol: 3)))
            let first = alerts.prepare(issue, generation: admittedGeneration)
            #expect(first != nil)

            guard mode == .local else { return }
            await store.setLocalUnavailableReason("Profile port conflict")
            let unavailable = await store.currentState()
            #expect(unavailable.routeRevision != ready.routeRevision)
            let refreshUnavailable = transitions.shouldRefresh(for: unavailable)
            #expect(!refreshUnavailable)
            _ = alerts.observeEndpoint(revision: store.routeRevision)
            #expect(alerts.presentation == nil)
            await store.setLocalUnavailableReason(nil)
            let recovered = await store.currentState()
            #expect(recovered.routeRevision == unavailable.routeRevision)
            let refreshRecovered = transitions.shouldRefresh(for: recovered)
            #expect(refreshRecovered)
        }
    }

    @Test func `remote tunnel waits for primary app launch admission`() async {
        await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let admitted = LockIsolated(false)
            let tunnelStarts = LockIsolated(0)
            let source = self.source(mode: .remote, transport: .ssh)
            let store = self.makeStore(
                sourceSnapshot: { source },
                canStartRemoteTunnel: { admitted.withValue { $0 } },
                ensureRemoteTunnel: {
                    tunnelStarts.withValue { $0 += 1 }
                    return .init(localPort: 18789, generation: 1)
                })

            await store.refresh()
            #expect(tunnelStarts.withValue { $0 } == 0)

            admitted.withValue { $0 = true }
            let port = try? await store.ensureRemoteControlTunnel()
            #expect(port == 18789)
            #expect(tunnelStarts.withValue { $0 } == 1)
        }
    }

    @Test func `concurrent endpoint reads for the same selection both succeed`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let source = self.source(mode: .local, token: "same-token")
            let sourceGate = GatewayEndpointSourceGate(source)
            await sourceGate.suspendNextRead()
            let store = self.makeStore(sourceSnapshot: { await sourceGate.snapshot() })

            let first = Task { try await store.requireEndpoint() }
            await sourceGate.waitUntilSuspendedReadStarts()
            let second = Task { try await store.requireEndpoint() }
            let secondEndpoint = try await second.value
            await sourceGate.releaseSuspendedRead()
            let firstEndpoint = try await first.value

            #expect(firstEndpoint.config.url == secondEndpoint.config.url)
            #expect(firstEndpoint.config.token == "same-token")
            #expect(firstEndpoint.revision == secondEndpoint.revision)
        }
    }

    @Test func `routing generation avoids redundant source reads within each request`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let source = self.source(mode: .local, token: "same-token", routingGeneration: 7)
            let sourceGate = GatewayEndpointSourceGate(source)
            let store = self.makeStore(
                sourceSnapshot: { await sourceGate.snapshot() },
                liveSourceIsCurrent: { $0.routingGeneration == 7 })

            _ = try await store.requireEndpoint()
            #expect(await sourceGate.reads() == 1)

            _ = try await store.requireEndpoint()
            #expect(await sourceGate.reads() == 2)
        }
    }

    @Test func `live source validation rejects tailnet address changes`() {
        let source = self.source(
            mode: .local,
            localHost: "100.64.1.5",
            bindMode: "tailnet",
            routingGeneration: 7)

        #expect(GatewayEndpointStore.liveSourceIsCurrent(
            source,
            currentRoutingGeneration: 7,
            currentTailnetIP: "100.64.1.5"))
        #expect(!GatewayEndpointStore.liveSourceIsCurrent(
            source,
            currentRoutingGeneration: 7,
            currentTailnetIP: "100.64.1.6"))
        #expect(!GatewayEndpointStore.liveSourceIsCurrent(
            source,
            currentRoutingGeneration: 8,
            currentTailnetIP: "100.64.1.5"))
    }

    @Test func `remote TLS fingerprint changes advance endpoint revision`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let url = try #require(URL(string: "wss://gateway.example.invalid"))
            let sourceA = self.source(
                mode: .remote,
                transport: .direct,
                directURL: url,
                tlsFingerprint: String(repeating: "a", count: 64))
            let sourceGate = GatewayEndpointSourceGate(sourceA)
            let store = self.makeStore(sourceSnapshot: { await sourceGate.snapshot() })

            let first = try await store.requireEndpoint()
            await sourceGate.update(self.source(
                mode: .remote,
                transport: .direct,
                directURL: url,
                tlsFingerprint: String(repeating: "b", count: 64)))
            let second = try await store.requireEndpoint()

            let firstRevision = try #require(first.revision)
            let secondRevision = try #require(second.revision)
            #expect(first.tls?.params.expectedFingerprint == String(repeating: "a", count: 64))
            #expect(second.tls?.params.expectedFingerprint == String(repeating: "b", count: 64))
            #expect(secondRevision > firstRevision)
        }
    }

    @Test func `persisting active first use pin keeps endpoint revision stable`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let url = try #require(URL(string: "wss://gateway.example.invalid"))
            let storeKey = GatewayTLSRoute.storeKey(for: url)
            let source = self.source(
                mode: .remote,
                transport: .direct,
                directURL: url)
            let store = self.makeStore(sourceSnapshot: { source })

            let first = try await store.requireEndpoint()
            let fingerprint = String(repeating: "a", count: 64)
            _ = GatewayTLSStore.claimFirstUseFingerprint(fingerprint, stableID: storeKey)
            let second = try await store.requireEndpoint()

            #expect(first.revision == second.revision)
            #expect(second.tls?.params.allowTOFU == false)
            #expect(second.tls?.params.expectedFingerprint == fingerprint)
            #expect(GatewayTLSRoute.hasSameConnectionIdentity(first.tls, second.tls))
        }
    }

    @Test func `require endpoint rejects a source superseded by a different selection`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let sourceA = self.source(mode: .remote, token: "token-a", transport: .ssh)
            let remoteURL = try #require(URL(string: "ws://192.168.1.20:18789"))
            let sourceB = self.source(
                mode: .remote,
                token: "token-b",
                password: "password-b",
                transport: .direct,
                directURL: remoteURL)
            let sourceGate = GatewayEndpointSourceGate(sourceA)
            let routeGate = GatewayEndpointRouteLookupGate()
            let store = self.makeStore(
                sourceSnapshot: { await sourceGate.snapshot() },
                remoteRouteIfRunning: { await routeGate.lookup() })

            let staleRequest = Task { try await store.requireEndpoint() }
            await routeGate.waitUntilStarted()
            await sourceGate.update(sourceB)
            let currentEndpoint = try await store.requireEndpoint()
            await routeGate.release()

            await #expect(throws: CancellationError.self) {
                try await staleRequest.value
            }
            #expect(currentEndpoint.config.url == remoteURL)
            #expect(currentEndpoint.config.token == "token-b")
            #expect(currentEndpoint.config.password == "password-b")
        }
    }

    @Test func `require endpoint rejects a generation superseded after source read`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let remoteURL = try #require(URL(string: "ws://192.168.1.20:18789"))
            let sourceA = self.source(
                mode: .remote,
                token: "same-token",
                transport: .direct,
                directURL: remoteURL,
                routingGeneration: 1)
            let sourceB = self.source(
                mode: .remote,
                token: "replacement-token",
                transport: .direct,
                directURL: remoteURL,
                routingGeneration: 2)
            let currentRoutingGeneration = LockIsolated<UInt64>(1)
            let sourceGate = GatewayEndpointSourceGate(sourceA)
            await sourceGate.suspendNextRead(returningCapturedSource: true)
            let store = self.makeStore(
                sourceSnapshot: { await sourceGate.snapshot() },
                liveSourceIsCurrent: { source in
                    currentRoutingGeneration.withValue { $0 == source.routingGeneration }
                })

            let staleRequest = Task { try await store.requireEndpoint() }
            await sourceGate.waitUntilSuspendedReadStarts()
            currentRoutingGeneration.withValue { $0 = 2 }
            await sourceGate.update(sourceB)
            let currentEndpoint = try await store.requireEndpoint()
            await sourceGate.releaseSuspendedRead()

            await #expect(throws: CancellationError.self) {
                try await staleRequest.value
            }
            #expect(store.routeRevision == currentEndpoint.revision)
            #expect(await store.currentState().routeRevision == store.routeRevision)
            let reused = try await store.requireEndpoint()
            #expect(reused.revision == currentEndpoint.revision)
            #expect(currentEndpoint.config.url == remoteURL)
            #expect(currentEndpoint.config.token == "replacement-token")
        }
    }

    @Test(arguments: [false, true])
    func `newer source survives an older overlapping adoption`(obsoleteOlderSource: Bool) async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let sourceA = self.source(
                mode: obsoleteOlderSource ? .unconfigured : .remote,
                transport: .direct,
                directURL: URL(string: "wss://gateway-a.example.test"),
                routingGeneration: 1)
            let sourceB = self.source(
                mode: .remote,
                transport: .direct,
                directURL: URL(string: "wss://gateway-b.example.test"),
                routingGeneration: 2)
            let older = GatewayEndpointSourceGate(sourceA)
            let newer = GatewayEndpointSourceGate(sourceA)
            await older.suspendNextRead(returningCapturedSource: true)
            await newer.suspendNextRead()
            let reads = LockIsolated(0)
            let currentRoutingGeneration = LockIsolated<UInt64>(1)
            let store = self.makeStore(
                sourceSnapshot: {
                    let read = reads.withValue {
                        $0 += 1
                        return $0
                    }
                    return await (read == 1 ? older : newer).snapshot()
                },
                liveSourceIsCurrent: { source in
                    currentRoutingGeneration.withValue { $0 == source.routingGeneration }
                })

            let oldRequest = Task { try await store.requireEndpoint() }
            await older.waitUntilSuspendedReadStarts()
            let newRequest = Task { try await store.requireEndpoint() }
            await newer.waitUntilSuspendedReadStarts()
            if obsoleteOlderSource {
                currentRoutingGeneration.withValue { $0 = 2 }
            }
            await older.releaseSuspendedRead()
            if obsoleteOlderSource {
                await #expect(throws: CancellationError.self) { try await oldRequest.value }
            } else {
                #expect(try await oldRequest.value.config.url == sourceA.directRemoteURL)
            }
            currentRoutingGeneration.withValue { $0 = 2 }
            await newer.update(sourceB)
            await newer.releaseSuspendedRead()

            let endpoint = try await newRequest.value
            #expect(endpoint.config.url == sourceB.directRemoteURL)
            #expect(await store.currentState().routeRevision == endpoint.revision)
        }
    }

    @Test func `require endpoint rejects cancellation during endpoint resolution`() async {
        await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let sourceGate = GatewayEndpointSourceGate(self.source(mode: .local))
            await sourceGate.suspendNextRead()
            let store = self.makeStore(sourceSnapshot: { await sourceGate.snapshot() })

            let request = Task { try await store.requireEndpoint() }
            await sourceGate.waitUntilSuspendedReadStarts()
            request.cancel()
            await sourceGate.releaseSuspendedRead()

            await #expect(throws: CancellationError.self) {
                try await request.value
            }
        }
    }

    @Test func `tailnet fallback cannot overwrite a replacement remote selection`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "local"]) {
            let fallbackSource = self.source(
                mode: .local,
                token: "local-token",
                localHost: "100.64.1.8",
                bindMode: "tailnet")
            let remoteURL = try #require(URL(string: "ws://192.168.1.20:18789"))
            let remoteSource = self.source(
                mode: .remote,
                token: "remote-token",
                transport: .direct,
                directURL: remoteURL)
            let sourceGate = GatewayEndpointSourceGate(fallbackSource)
            let store = self.makeStore(
                sourceSnapshot: { await sourceGate.snapshot() },
                token: { "local-token" })
            let initialURL = try #require(URL(string: "ws://127.0.0.1:18789"))

            await sourceGate.suspendNextRead()
            let fallback = Task { await store.maybeFallbackToTailnet(from: initialURL) }
            await sourceGate.waitUntilSuspendedReadStarts()
            await sourceGate.update(remoteSource)
            let remoteEndpoint = try await store.requireEndpoint()
            await sourceGate.releaseSuspendedRead()

            #expect(await fallback.value == nil)
            #expect(remoteEndpoint.config.url == remoteURL)
            #expect(remoteEndpoint.config.token == "remote-token")
            let currentEndpoint = try await store.requireEndpoint()
            #expect(currentEndpoint.config.url == remoteURL)
        }
    }

    @Test func `same URL owner replacement publishes a new route revision`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let url = try #require(URL(string: "wss://gateway.example.test"))
            let sourceA = self.source(
                mode: .remote,
                transport: .direct,
                directURL: url,
                deviceAuthGatewayID: "route-a")
            let sourceB = self.source(
                mode: .remote,
                transport: .direct,
                directURL: url,
                deviceAuthGatewayID: "route-b")
            let sourceGate = GatewayEndpointSourceGate(sourceA)
            let store = self.makeStore(sourceSnapshot: { await sourceGate.snapshot() })
            let stream = await store.subscribe(bufferingNewest: 10)
            var iterator = stream.makeAsyncIterator()
            _ = await iterator.next()

            let endpointA = try await store.requireEndpoint()
            let stateA = await iterator.next()
            await sourceGate.update(sourceB)
            let endpointB = try await store.requireEndpoint()
            let stateB = await iterator.next()

            #expect(endpointA.config.url == endpointB.config.url)
            #expect(endpointA.revision != endpointB.revision)
            guard let stateA,
                  let stateB,
                  case let .ready(_, _, _, _, revisionA) = stateA,
                  case let .ready(_, _, _, _, revisionB) = stateB
            else {
                Issue.record("expected ready route revisions")
                return
            }
            #expect(revisionA == endpointA.revision)
            #expect(revisionB == endpointB.revision)
        }
    }

    @Test(arguments: [false, true])
    func `remote recovery publishes its outcome after its only waiter cancels`(fails: Bool) async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let source = self.source(mode: .remote, token: "remote-token", transport: .ssh)
            let oldRoute = LockIsolated<RemoteTunnelManager.Route?>(.init(localPort: 28788, generation: 6))
            let remoteGate = GatewayEndpointRemoteEnsureGate(route: .init(localPort: 28789, generation: 7))
            let store = self.makeStore(
                sourceSnapshot: { source },
                remoteRouteIfRunning: {
                    if let route = oldRoute.value { return route }
                    return await remoteGate.routeIfRunning()
                },
                remoteRouteIsCurrent: { await remoteGate.isCurrent($0) },
                ensureRemoteTunnel: {
                    let route = await remoteGate.ensure()
                    if fails {
                        throw NSError(domain: "TunnelFixture", code: 1, userInfo: [
                            NSLocalizedDescriptionKey: "fixture tunnel unavailable",
                        ])
                    }
                    return route
                })
            let original = try await store.requireEndpoint()
            oldRoute.setValue(nil)
            let stream = await store.subscribe(bufferingNewest: 10)
            let recovery = Task { try await store.ensureRemoteControlTunnel() }
            await remoteGate.waitUntilEnsureStarts()
            let connecting = await store.currentState()
            #expect(connecting.routeRevision != original.revision)
            recovery.cancel()
            await remoteGate.releaseEnsure()
            await #expect(throws: CancellationError.self) { try await recovery.value }

            // Observe publication only. Another endpoint read would hide this bug by
            // completing the abandoned waiter's ready/error publication itself.
            let outcome: GatewayEndpointState? = try await {
                for await state in stream where state.routeRevision == connecting.routeRevision {
                    if case .connecting = state { continue }
                    return state
                }
                Issue.record("Still waiting for remote recovery publication")
                throw CancellationError()
            }()
            if fails {
                #expect(outcome == .unavailable(
                    mode: .remote,
                    reason: "Remote control tunnel failed (fixture tunnel unavailable)",
                    routeRevision: connecting.routeRevision))
            } else {
                #expect(outcome == .ready(
                    mode: .remote,
                    url: URL(string: "ws://127.0.0.1:28789")!,
                    token: "remote-token",
                    password: nil,
                    routeRevision: connecting.routeRevision))
            }
        }
    }

    @Test(arguments: [false, true])
    func `completed remote ensure cannot publish over a replacement selection`(fails: Bool) async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let sourceGate = GatewayEndpointSourceGate(self.source(mode: .remote, token: "token-a", transport: .ssh))
            let remoteGate = GatewayEndpointRemoteEnsureGate(route: .init(localPort: 28789, generation: 7))
            let store = self.makeStore(
                sourceSnapshot: { await sourceGate.snapshot() },
                remoteRouteIfRunning: { await remoteGate.routeIfRunning() },
                remoteRouteIsCurrent: { await remoteGate.isCurrent($0) },
                ensureRemoteTunnel: {
                    let route = await remoteGate.ensure()
                    if fails { throw URLError(.cannotConnectToHost) }
                    return route
                })
            let stale = Task { try await store.requireEndpoint() }
            await remoteGate.waitUntilEnsureStarts()
            let sourceB = self.source(
                mode: .remote,
                token: "token-b",
                transport: .direct,
                directURL: URL(string: "wss://gateway-b.example.test"),
                deviceAuthGatewayID: "route-b")
            await sourceGate.update(sourceB)
            _ = try await store.requireEndpoint()
            let replacement = await store.currentState()
            await remoteGate.releaseEnsure()
            await #expect(throws: CancellationError.self) { try await stale.value }
            #expect(await store.currentState() == replacement)
        }
    }

    @Test func `older tunnel lookup cannot retire a concurrently completed endpoint`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let source = self.source(mode: .remote, token: "remote-token", transport: .ssh)
            let lookupGate = GatewayEndpointRouteLookupGate()
            let route = RemoteTunnelManager.Route(localPort: 28789, generation: 7)
            let remoteGate = GatewayEndpointRemoteEnsureGate(route: route)
            let lookups = LockIsolated(0)
            let store = self.makeStore(
                sourceSnapshot: { source },
                remoteRouteIfRunning: {
                    let first = lookups.withValue { count in
                        count += 1
                        return count == 1
                    }
                    return await (first ? lookupGate.lookup() : remoteGate.routeIfRunning())
                },
                remoteRouteIsCurrent: { await remoteGate.isCurrent($0) },
                ensureRemoteTunnel: {
                    if let running = await remoteGate.routeIfRunning() { return running }
                    return await remoteGate.ensure()
                })
            let olderRefresh = Task { await store.refresh() }
            await lookupGate.waitUntilStarted()
            let request = Task { try await store.requireEndpoint() }
            await remoteGate.waitUntilEnsureStarts()
            await remoteGate.releaseEnsure()
            let endpoint = try await request.value
            await lookupGate.release()
            await olderRefresh.value

            let revision = try #require(endpoint.revision)
            #expect(store.routeRevision == revision)
            #expect(await store.currentState() == .ready(
                mode: .remote,
                url: endpoint.config.url,
                token: "remote-token",
                password: nil,
                routeRevision: revision))
        }
    }

    @Test func `cancelling one remote waiter does not poison a shared tunnel ensure`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let source = self.source(
                mode: .remote,
                token: "remote-token",
                transport: .ssh)
            let remoteGate = GatewayEndpointRemoteEnsureGate(
                route: .init(localPort: 28789, generation: 7))
            let store = self.makeStore(
                sourceSnapshot: { source },
                remoteRouteIfRunning: { await remoteGate.routeIfRunning() },
                remoteRouteIsCurrent: { await remoteGate.isCurrent($0) },
                ensureRemoteTunnel: { await remoteGate.ensure() })

            let cancelledWaiter = Task { try await store.requireEndpoint() }
            await remoteGate.waitUntilEnsureStarts()
            let currentWaiter = Task { try await store.requireEndpoint() }
            await remoteGate.waitUntilLookupCount(2)
            await Task.yield()
            await Task.yield()
            cancelledWaiter.cancel()
            await remoteGate.releaseEnsure()

            await #expect(throws: CancellationError.self) {
                try await cancelledWaiter.value
            }
            let endpoint = try await currentWaiter.value
            #expect(endpoint.config.url.absoluteString == "ws://127.0.0.1:28789")
            #expect(endpoint.config.token == "remote-token")
            #expect(endpoint.routeAuthority == 7)
            let reused = try await store.requireEndpoint()
            #expect(reused.routeAuthority == 7)
        }
    }

    @Test func `concurrent remote waiters join one tunnel ensure and both succeed`() async throws {
        try await TestIsolation.withUserDefaultsValues([connectionModeKey: "unconfigured"]) {
            let source = self.source(
                mode: .remote,
                token: "remote-token",
                transport: .ssh)
            let remoteGate = GatewayEndpointRemoteEnsureGate(
                route: .init(localPort: 28789, generation: 9))
            let store = self.makeStore(
                sourceSnapshot: { source },
                remoteRouteIfRunning: { await remoteGate.routeIfRunning() },
                remoteRouteIsCurrent: { await remoteGate.isCurrent($0) },
                ensureRemoteTunnel: { await remoteGate.ensure() })

            let first = Task { try await store.requireEndpoint() }
            await remoteGate.waitUntilEnsureStarts()
            let second = Task { try await store.requireEndpoint() }
            await remoteGate.waitUntilLookupCount(2)
            await Task.yield()
            await Task.yield()
            await remoteGate.releaseEnsure()

            let firstEndpoint = try await first.value
            let secondEndpoint = try await second.value
            #expect(firstEndpoint.config.url == secondEndpoint.config.url)
            #expect(firstEndpoint.routeAuthority == 9)
            #expect(firstEndpoint.revision == secondEndpoint.revision)
        }
    }

    @Test func `resolve local gateway host uses loopback for auto even with tailnet`() {
        let host = GatewayEndpointStore._testResolveLocalGatewayHost(
            bindMode: "auto",
            tailscaleIP: "100.64.1.2")
        #expect(host == "127.0.0.1")
    }

    @Test func `resolve local gateway host uses loopback for auto without tailnet`() {
        let host = GatewayEndpointStore._testResolveLocalGatewayHost(
            bindMode: "auto",
            tailscaleIP: nil)
        #expect(host == "127.0.0.1")
    }

    @Test func `resolve local gateway host prefers tailnet for tailnet mode`() {
        let host = GatewayEndpointStore._testResolveLocalGatewayHost(
            bindMode: "tailnet",
            tailscaleIP: "100.64.1.5")
        #expect(host == "100.64.1.5")
    }

    @Test func `resolve local gateway host falls back to loopback for tailnet mode`() {
        let host = GatewayEndpointStore._testResolveLocalGatewayHost(
            bindMode: "tailnet",
            tailscaleIP: nil)
        #expect(host == "127.0.0.1")
    }

    @Test func `resolve local gateway host uses custom bind host`() {
        let host = GatewayEndpointStore._testResolveLocalGatewayHost(
            bindMode: "custom",
            tailscaleIP: "100.64.1.9",
            customBindHost: "192.168.1.10")
        #expect(host == "192.168.1.10")
    }

    @Test func `local config uses local gateway auth and host resolution`() throws {
        let snapshot = self.makeLaunchAgentSnapshot(
            env: [:],
            token: "launchd-token",
            password: "launchd-pass")
        let root: [String: Any] = [
            "gateway": [
                "bind": "tailnet",
                "tls": ["enabled": true],
                "auth": ["mode": "token"],
                "remote": [
                    "url": "wss://remote.example:443",
                    "token": "remote-token",
                ],
            ],
        ]

        let config = try GatewayEndpointStore._testLocalConfig(
            root: root,
            env: [:],
            launchdSnapshot: snapshot,
            tailscaleIP: "100.64.1.8")

        #expect(config.url.absoluteString == "wss://100.64.1.8:\(GatewayEnvironment.gatewayPort())")
        #expect(config.token == "launchd-token")
        #expect(config.password == nil)
    }

    @Test func `dashboard URL uses local base path in local mode`() throws {
        let url = try self.dashboardURL(
            "ws://127.0.0.1:18789",
            mode: .local,
            localBasePath: " control ")
        #expect(url.absoluteString == "http://127.0.0.1:18789/control/")
    }

    @Test func `dashboard URL skips local base path in remote mode`() throws {
        let url = try self.dashboardURL(
            "ws://gateway.example:18789",
            mode: .remote,
            localBasePath: "/local-ui")
        #expect(url.absoluteString == "http://gateway.example:18789/")
    }

    @Test func `dashboard URL prefers path from config URL`() throws {
        let url = try self.dashboardURL(
            "wss://gateway.example:443/remote-ui",
            mode: .remote,
            localBasePath: "/local-ui")
        #expect(url.absoluteString == "https://gateway.example:443/remote-ui/")
    }

    @Test func `dashboard URL uses fragment token and omits password`() throws {
        let url = try self.dashboardURL(
            "ws://127.0.0.1:18789",
            mode: .local,
            localBasePath: "/control",
            token: "abc123",
            password: "sekret") // pragma: allowlist secret
        #expect(url.absoluteString == "http://127.0.0.1:18789/control/#token=abc123")
    }

    @Test func `dashboard URL can use native auth token override`() throws {
        let url = try self.dashboardURL(
            "ws://127.0.0.1:18789",
            mode: .local,
            localBasePath: "/control",
            password: "sekret", // pragma: allowlist secret
            authToken: "device-token")
        #expect(url.absoluteString == "http://127.0.0.1:18789/control/#token=device-token")
    }

    @Test func `normalize gateway url adds default port for loopback ws`() {
        let url = GatewayRemoteConfig.normalizeGatewayUrl("ws://127.0.0.1")
        #expect(url?.absoluteString == "ws://127.0.0.1:18789")
    }

    @Test func `normalize gateway url accepts private network ws`() {
        let url = GatewayRemoteConfig.normalizeGatewayUrl("ws://192.168.0.202:18789")
        #expect(url?.absoluteString == "ws://192.168.0.202:18789")
    }

    @Test func `normalize gateway url accepts tailnet ws`() {
        let url = GatewayRemoteConfig.normalizeGatewayUrl("ws://100.123.224.76:18789")
        #expect(url?.absoluteString == "ws://100.123.224.76:18789")
    }

    @Test func `gateway url validation guidance matches trusted plaintext policy`() {
        let accepted = [
            "ws://localhost:18789",
            "ws://192.168.0.202:18789",
            "ws://169.254.20.1:18789",
            "ws://gateway.local:18789",
            "ws://gateway.example.ts.net:18789",
            "ws://100.123.224.76:18789",
        ]
        for rawURL in accepted {
            #expect(GatewayRemoteConfig.normalizeGatewayUrl(rawURL) != nil)
        }
        #expect(GatewayRemoteConfig.normalizeGatewayUrl("ws://gateway.example:18789") == nil)

        let message = GatewayRemoteConfig.directGatewayUrlValidationMessage
        #expect(message.contains("public hosts"))
        #expect(message.contains("localhost"))
        #expect(message.contains("LAN"))
        #expect(message.contains("link-local"))
        #expect(message.contains(".local"))
        #expect(message.contains("Tailnet"))
        #expect(!message.contains("only for localhost"))
    }

    @Test func `missing transport infers direct from private remote URL`() {
        let root: [String: Any] = [
            "gateway": [
                "remote": [
                    "url": "ws://192.168.0.202:18789",
                ],
            ],
        ]

        let resolution = GatewayRemoteConfig.resolveTransportResolution(root: root)
        #expect(resolution.transport == .direct)
        #expect(resolution.source == .inferredRemoteURL)
        #expect(resolution.directURL?.absoluteString == "ws://192.168.0.202:18789")
    }

    @Test func `legacy loopback URL keeps SSH even with trusted SSH target`() {
        let root: [String: Any] = [
            "gateway": [
                "remote": [
                    "url": "ws://127.0.0.1:18789",
                    "sshTarget": "steipete@192.168.0.202",
                ],
            ],
        ]

        let resolution = GatewayRemoteConfig.resolveTransportResolution(root: root)
        #expect(resolution.transport == .ssh)
        #expect(resolution.source == .legacySSH)
        #expect(resolution.directURL == nil)
    }

    @Test func `explicit ssh keeps legacy tunnel even when target is direct capable`() {
        let root: [String: Any] = [
            "gateway": [
                "remote": [
                    "transport": "ssh",
                    "url": "ws://127.0.0.1:18789",
                    "sshTarget": "steipete@192.168.0.202",
                ],
            ],
        ]

        let resolution = GatewayRemoteConfig.resolveTransportResolution(root: root)
        #expect(resolution.transport == .ssh)
        #expect(resolution.source == .explicit)
        #expect(resolution.directURL == nil)
    }

    @Test func `ssh restart backoff propagates cancellation`() async {
        await #expect(throws: CancellationError.self) {
            try await RemoteTunnelManager._testWaitForRestartBackoff(seconds: 2) { _ in
                throw CancellationError()
            }
        }
    }

    @Test func `normalize gateway url rejects private ipv4 suffix host bypasses`() {
        #expect(GatewayRemoteConfig.normalizeGatewayUrl("ws://192.168.0.202.attacker.example:18789") == nil)
        #expect(GatewayRemoteConfig.normalizeGatewayUrl("ws://100.123.224.76.attacker.example:18789") == nil)
    }

    @Test func `normalize gateway url rejects ipv6 prefix hostname bypasses`() {
        #expect(GatewayRemoteConfig.normalizeGatewayUrl("ws://fcorp.example:18789") == nil)
        #expect(GatewayRemoteConfig.normalizeGatewayUrl("ws://fd-example.com:18789") == nil)
    }

    @Test func `normalize gateway url rejects prefix bypass loopback host`() {
        let url = GatewayRemoteConfig.normalizeGatewayUrl("ws://127.attacker.example")
        #expect(url == nil)
    }

    @Test func `resolve tls fingerprint trims remote config value`() {
        let root: [String: Any] = [
            "gateway": [
                "remote": [
                    "tlsFingerprint": " sha256:ABC123 ",
                ],
            ],
        ]

        #expect(GatewayRemoteConfig.resolveTLSFingerprint(root: root) == "sha256:ABC123")
    }

    @Test func `resolve tls fingerprint ignores blank or non string values`() {
        let blank: [String: Any] = [
            "gateway": [
                "remote": [
                    "tlsFingerprint": "   ",
                ],
            ],
        ]
        let nonString: [String: Any] = [
            "gateway": [
                "remote": [
                    "tlsFingerprint": 123,
                ],
            ],
        ]

        #expect(GatewayRemoteConfig.resolveTLSFingerprint(root: blank) == nil)
        #expect(GatewayRemoteConfig.resolveTLSFingerprint(root: nonString) == nil)
    }
}
