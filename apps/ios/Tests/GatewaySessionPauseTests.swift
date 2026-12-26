import Foundation
import OpenClawKit
import Synchronization
import Testing
@testable import OpenClaw

@Suite(.serialized, .testWaitLimit) struct GatewaySessionPauseTests {
    @Test(.timeLimit(.minutes(1))) @MainActor func `approval refreshes work on the same socket`() async throws {
        let pulls = Mutex(0)
        let configure: (NativeGatewayWebSocketFixture) -> Void = { server in
            server.requestHandler = { _, method, _ in
                guard method == "node.pending.pull" else { return [:] }
                pulls.withLock { $0 += 1 }
                return ["actions": []]
            }
            server.eventsBeforeResponse = { method in
                guard method == "node.pending.pull", pulls.withLock({ $0 }) == 1 else { return [] }
                return [["type": "event", "event": "node.pair.resolved", "payload": ["decision": "approved"]]]
            }
        }
        try await Self.withFixtureGateway(configure: configure) { server, _ in
            try await TestWait.state("pending work refreshed") { pulls.withLock { $0 } >= 2 }
            #expect(server.roles == ["node"])
        }
    }

    @Test func `pairing retry respects cooldown and inactivity`() {
        var retry = GatewayPairingRetry()
        let now = ContinuousClock.now
        let results = [0, 2, 3, 7, 8, 14, 15].map { seconds in
            retry.isDue(active: seconds != 14, now: now.advanced(by: .seconds(seconds)))
        }
        #expect(results == [false, true, false, false, true, false, false])
    }

    @Test @MainActor func `disconnect retires pending pairing retry`() async throws {
        try await Self.withFixtureGateway(connectFailures: [0: .pairingRequired]) { server, appModel in
            try await TestWait.observed("node pairing pause") { appModel.connection.isPausedOnlyForPairing }
            appModel.disconnectGateway()
            await appModel.waitForGatewaySessionResetIfNeeded()
            try await Task.sleep(for: .seconds(3))
            #expect(server.roles == ["node"])
        }
    }

    @Test(.timeLimit(.minutes(1)))
    @MainActor func `foreground pairing resumes without an onboarding view`() async throws {
        try await Self.withFixtureGateway(connectFailures: [0: .pairingRequired]) { server, appModel in
            try await TestWait.observed("node pairing pause") { appModel.connection.isPausedOnlyForPairing }
            try await TestWait.observed("approval picked up by the node loop") {
                appModel.gatewayConnected
            }
            #expect(server.roles == ["node", "node"])
        }
    }

    @Test(.timeLimit(.minutes(1)))
    @MainActor func `inactive pairing waits for foreground before retrying`() async throws {
        try await Self.withFixtureGateway(connectFailures: [0: .pairingRequired]) { server, appModel in
            try await TestWait.observed("node pairing pause") { appModel.connection.isPausedOnlyForPairing }
            appModel.setScenePhase(.inactive)
            try await Task.sleep(for: .seconds(3))
            #expect(server.roles == ["node"])
            appModel.setScenePhase(.active)
            try await TestWait.observed("foreground approval") { appModel.gatewayConnected }
            #expect(server.roles == ["node", "node"])
        }
    }

    @Test @MainActor func `same config connect restarts a paused route`() async throws {
        try await Self.withFixtureGateway(connectFailures: [0: .pairingRequired]) { server, appModel in
            try await TestWait.observed("node pairing pause") { !appModel.canAutoReconnect }
            let config = try #require(appModel.activeGatewayConnectConfig)

            // Retry reapplies the unchanged config; an explicit connect leaves the pause.
            appModel.applyGatewayConnectConfig(config)

            try await TestWait.observed("node connected after retry") { appModel.gatewayConnected }
            #expect(server.roles == ["node", "node"])
        }
    }

    @Test @MainActor func `stale route events are dropped`() throws {
        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        try appModel.applyGatewayConnectConfig(Self.config(
            url: #require(URL(string: "ws://127.0.0.1:1")),
            stableID: "manual|current|1"))
        let problem = try Self.rateLimitProblem()

        let applied = appModel.apply(
            .failed(problem),
            to: .operator,
            route: (generation: 1, stableID: "manual|stale|1"))

        #expect(!applied)
        #expect(appModel.canAutoReconnect)
    }

    @Test func `node role approval leaves operator reconnect available unless credentials block it`() throws {
        let upgrade = GatewayConnectionProblem(
            kind: .pairingRoleUpgradeRequired,
            owner: .gateway,
            title: "Additional approval required",
            message: "Approve the node role.",
            retryable: false,
            pauseReconnect: true)
        var connection = GatewayConnection(node: .paused(upgrade), operator: .connecting(reconnect: true))
        #expect(connection.allowsOperatorReconnect)
        #expect(connection.isPausedOnlyForPairing)
        connection.operator = try .paused(Self.rateLimitProblem())
        #expect(!connection.allowsOperatorReconnect)
        #expect(!connection.isPausedOnlyForPairing)
    }

    @Test @MainActor func `operator cancellation echo does not block recovery after approval`() {
        let model = NodeAppModel()
        defer { model.disconnectGateway() }
        let problem = Self.approvalProblem(.pairingScopeUpgradeRequired)
        model.applyOperatorGatewayConnectionProblem(problem, route: nil)
        let shown = model._test_applyNodeGatewayConnectionError(URLError(.cancelled))
        #expect(shown == problem)
        #expect(model.connection.node.pausedProblem == nil)
        model.resumeAfterUserAction(only: .operator)
        #expect(model.canAutoReconnect)
    }

    @Test func `approval upgrades retry but mismatched device credentials do not`() {
        for kind in [GatewayConnectionProblem.Kind.pairingScopeUpgradeRequired, .pairingMetadataUpgradeRequired] {
            let connection = GatewayConnection(operator: .paused(Self.approvalProblem(kind)))
            #expect(connection.isPausedOnlyForPairing)
        }
        let mismatch = GatewayConnection(node: .paused(Self.approvalProblem(.deviceTokenScopeMismatch)))
        #expect(!mismatch.isPausedOnlyForPairing)
    }

    private static func approvalProblem(_ kind: GatewayConnectionProblem.Kind) -> GatewayConnectionProblem {
        GatewayConnectionProblem(
            kind: kind,
            owner: .gateway,
            title: "Approval required",
            message: "Review the request.",
            retryable: false,
            pauseReconnect: true)
    }

    @Test func `automatic pairing retry waits while a credential pause is live`() throws {
        let pairing = GatewayConnectionProblem(
            kind: .pairingRequired,
            owner: .gateway,
            title: "Pairing required",
            message: "Approve this device on the gateway.",
            requestId: "req-mixed",
            retryable: false,
            pauseReconnect: true)
        let rateLimit = try Self.rateLimitProblem()

        #expect(GatewayConnection(node: .paused(pairing), operator: .connecting(reconnect: true))
            .isPausedOnlyForPairing)
        #expect(GatewayConnection(node: .paused(pairing), operator: .paused(pairing)).isPausedOnlyForPairing)
        #expect(!GatewayConnection(node: .paused(pairing), operator: .paused(rateLimit)).isPausedOnlyForPairing)
        #expect(!GatewayConnection(node: .paused(rateLimit), operator: .idle).isPausedOnlyForPairing)
        #expect(!GatewayConnection().isPausedOnlyForPairing)
    }

    @Test @MainActor func `a dropped node stays down while the operator is paused`() async throws {
        try await Self.withFixtureGateway { server, appModel in
            try await TestWait.observed("node connected") { appModel.gatewayConnected }
            try appModel.applyOperatorGatewayConnectionProblem(Self.rateLimitProblem(), route: nil)
            // A connected session keeps its socket through the other session's pause.
            #expect(appModel.gatewayConnected)

            // Neither the node loop nor the socket's own watchdog may reconnect into a locked Gateway.
            server.closeConnection(at: 0)
            try await TestWait.observed("node dropped") { !appModel.gatewayConnected }
            try await Task.sleep(for: .seconds(2))
            #expect(server.roles == ["node"])
            #expect(appModel.lastGatewayProblem?.kind == .authRateLimited)
        }
    }

    @Test @MainActor func `credential handoff pause survives node loop exit`() async throws {
        let state = try TemporaryOpenClawState(instanceID: UUID().uuidString)
        defer { state.restore() }
        let stableID = "manual|handoff-\(UUID().uuidString)|1"
        let options = Self.nodeOptions(stableID: stableID, allowStoredDeviceAuth: false)
        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        try appModel.applyGatewayConnectConfig(Self.config(
            url: #require(URL(string: "ws://127.0.0.1:1")),
            stableID: stableID,
            bootstrapToken: "one-time-bootstrap",
            nodeOptions: options))

        // No operator credential arrived, so the handoff pauses the route and cancels its loops.
        _ = await appModel._test_completeSuccessfulGatewayAuthHandoff(
            authRoles: (["node"], ["node"]),
            nodeOptions: options)
        let problem = try #require(appModel.lastGatewayProblem)
        try await Task.sleep(for: .milliseconds(500))

        #expect(!appModel.canAutoReconnect)
        #expect(appModel.lastGatewayProblem == problem)
        #expect(appModel.connectedGatewayID == stableID)
    }

    @Test @MainActor func `operator-only resume keeps a node pause`() throws {
        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        try appModel.applyGatewayConnectConfig(Self.config(
            url: #require(URL(string: "ws://127.0.0.1:1")),
            stableID: "manual|operator-resume|1"))
        let problem = try Self.rateLimitProblem()
        appModel.apply(.failed(problem), to: .node, route: nil)
        appModel.apply(.failed(problem), to: .operator, route: nil)

        // Talk's background poll resumes only the operator session it owns.
        appModel.resumeAfterUserAction(only: .operator)

        #expect(!appModel.canAutoReconnect)
        #expect(appModel.connection.node.pausedProblem == problem)
        #expect(appModel.connection.operator.pausedProblem == nil)
    }

    @Test @MainActor func `resume restarts reconnect attempts after a pause`() async throws {
        try await Self.withFixtureGateway(connectFailures: [0: .pairingRequired]) { server, appModel in
            try await TestWait.observed("node pairing pause") { !appModel.canAutoReconnect }
            // The paused loop waits instead of creating another pairing request.
            try await Task.sleep(for: .milliseconds(1500))
            #expect(server.roles == ["node"])

            appModel.resumeAfterUserAction()

            try await TestWait.observed("node connected after resume") { appModel.gatewayConnected }
            #expect(server.roles == ["node", "node"])
        }
    }

    private static func rateLimitProblem() throws -> GatewayConnectionProblem {
        try #require(GatewayConnectionProblemMapper.map(error: GatewayConnectAuthError(
            message: "too many failed authentication attempts",
            detailCode: "AUTH_RATE_LIMITED",
            canRetryWithDeviceToken: false)))
    }

    /// A real node session against a local Gateway fixture that issues no operator credential.
    @MainActor
    static func withFixtureGateway(
        connectFailures: [Int: NativeGatewayWebSocketFixture.ConnectFailure] = [:],
        configure: (NativeGatewayWebSocketFixture) -> Void = { _ in },
        _ body: (NativeGatewayWebSocketFixture, NodeAppModel) async throws -> Void) async throws
    {
        let registryIsolation = await GatewayRegistryTestIsolation()
        defer { registryIsolation.restore() }
        let state = try TemporaryOpenClawState(instanceID: "pause-\(UUID().uuidString)")
        defer { state.restore() }
        try await withUserDefaults(["gateway.autoconnect": false]) {
            let server = try await NativeGatewayWebSocketFixture.start(
                issuedDeviceTokens: [],
                connectFailures: connectFailures)
            defer { server.stop() }
            configure(server)
            let appModel = NodeAppModel(audioAdmissionInitiallyAllowed: false)
            appModel.setScenePhase(.active)
            appModel.applyGatewayConnectConfig(Self.config(url: server.url(), stableID: "pause-\(UUID().uuidString)"))
            do {
                try await body(server, appModel)
            } catch {
                appModel.disconnectGateway()
                await appModel.waitForGatewaySessionResetIfNeeded()
                throw error
            }
            appModel.disconnectGateway()
            await appModel.waitForGatewaySessionResetIfNeeded()
        }
    }

    private static func config(
        url: URL,
        stableID: String,
        bootstrapToken: String? = nil,
        nodeOptions: GatewayConnectOptions? = nil) -> GatewayConnectConfig
    {
        GatewayConnectConfig(
            url: url,
            stableID: stableID,
            tls: nil,
            token: nil,
            bootstrapToken: bootstrapToken,
            password: nil,
            nodeOptions: nodeOptions ?? self.nodeOptions(stableID: stableID))
    }

    private static func nodeOptions(stableID: String, allowStoredDeviceAuth: Bool = true) -> GatewayConnectOptions {
        GatewayConnectOptions(
            role: "node",
            scopes: [],
            caps: [],
            commands: [],
            permissions: [:],
            clientId: "openclaw-ios",
            clientMode: "node",
            clientDisplayName: "Pause Test",
            allowStoredDeviceAuth: allowStoredDeviceAuth,
            deviceAuthGatewayID: stableID)
    }
}
