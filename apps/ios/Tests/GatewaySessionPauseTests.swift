import Foundation
import Synchronization
import Testing
@testable import OpenClaw
@testable import OpenClawKit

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

    @Test @MainActor func `a paired node reconnects through saved headers without starting an operator`() async throws {
        let gatewayID = "proxy-node-\(UUID().uuidString)"
        let header = ["x-node-proxy": UUID().uuidString]
        let token = "node-\(UUID().uuidString)"
        defer { _ = GatewaySettingsStore.clearGatewayCustomHeaders(gatewayStableID: gatewayID) }
        try await Self.withFixtureGateway(makeTLSConfig: { server, _ in
            let pin = try #require(server.fingerprint)
            let identity = try #require(DeviceIdentityStore.loadOrCreatePersisted(profile: .primary))
            try #require(DeviceAuthStore.storeTokenPersisted(
                deviceId: identity.deviceId, role: "node", token: token, gatewayID: gatewayID))
            try #require(GatewaySettingsStore.saveGatewayCustomHeaders(header, gatewayStableID: gatewayID))
            server.connectFailuresByRole = ["operator": .init(
                message: "Operator token missing", detailCode: "AUTH_TOKEN_MISSING", requestId: "unused")]
            return GatewayConnectConfig(
                url: server.url(), stableID: gatewayID,
                tls: .init(required: true, expectedFingerprint: pin, allowTOFU: false, storeKey: nil),
                token: nil, nodeOptions: Self.nodeOptions(stableID: gatewayID))
        }) { server, model in
            try await TestWait.observed("first proxied node connected") { model.gatewayConnected }
            try #require(server.roles == ["node"])
            let rotated = "renewed-\(UUID().uuidString)"
            server.issuedDeviceTokensByRole = ["node": rotated]
            server.closeConnection(at: 0)
            try await TestWait.state("reconnected node accepted its new token") {
                model.gatewayConnected && GatewayAccessDeviceAuthBindingStore.shared.storedDeviceAuth(
                    role: "node", gatewayID: gatewayID, profile: .primary)?.entry.token == rotated
            }
            #expect(server.roles == ["node", "node"])
            for index in 0..<2 {
                #expect(server.capturedAuth(at: index) == .init(token: token, bootstrapToken: nil, deviceToken: nil))
            }
            let upgrades = server.requests.filter(\.isWebSocket)
            #expect(upgrades.count == 2)
            #expect(upgrades.allSatisfy { $0.headers["x-node-proxy"] == header["x-node-proxy"] })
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
        #expect(mismatch.pairingRetryRole == nil)
        let scope = GatewaySessionPhase.paused(Self.approvalProblem(.deviceTokenScopeMismatch))
        let operatorMismatch = GatewayConnection(operator: scope)
        #expect(operatorMismatch.isPaused(for: .operator))
        #expect(!operatorMismatch.isPaused(for: .node))
        #expect(operatorMismatch.pairingRetryRole == nil)
        let pendingNode = GatewayConnection(node: .paused(Self.approvalProblem(.pairingRequired)), operator: scope)
        #expect(pendingNode.pairingRetryRole == .node)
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

    @Test func `pairing pauses only its own role while credential pauses stop both`() throws {
        let pairing = GatewayConnectionProblem(
            kind: .pairingRequired, owner: .gateway, title: "Pairing required",
            message: "Approve this device on the gateway.", requestId: "role-pairing",
            retryable: false, pauseReconnect: true)
        let operatorPairing = GatewayConnection(operator: .paused(pairing))
        #expect(operatorPairing.isPaused)
        #expect(operatorPairing.isPaused(for: .operator))
        #expect(!operatorPairing.isPaused(for: .node))
        let nodePairing = GatewayConnection(node: .paused(pairing))
        #expect(nodePairing.isPaused(for: .node))
        #expect(!nodePairing.isPaused(for: .operator))
        let mixed = try GatewayConnection(node: .paused(Self.rateLimitProblem()), operator: .paused(pairing))
        #expect(mixed.isPaused(for: .node))
        #expect(mixed.isPaused(for: .operator))
        #expect(mixed.pairingRetryRole == nil)
        let limited = try GatewayConnection(node: .paused(pairing), operator: .paused(Self.rateLimitProblem()))
        #expect(limited.pairingRetryRole == nil)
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

    @Test @MainActor func `forced reset refuses held node headers before SDK node retirement`() async throws {
        try await Self.withHeldNodeHeaders { server, model, headers in
            let retiringOperator = AsyncTestGate()
            let finishRetirement = AsyncTestGate()
            defer { finishRetirement.open() }
            let config = try #require(model.activeGatewayConnectConfig)
            server.acceptedOperatorScopes = []
            try await model.operatorSession.connect(
                url: server.url(), credentials: .init(),
                connectOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions,
                sessionBox: config.webSocketSessionBox(),
                onConnected: {}, onDisconnected: { _ in }, onInvoke: { .init(id: $0.id, ok: true) },
                onRouteInvalidated: {
                    retiringOperator.open()
                    await finishRetirement.wait()
                })
            try #require(server.roles == ["operator"])

            let reset = Task { await model.resetGatewaySessionsForForcedReconnect() }
            try await retiringOperator.wait("forced reset reached operator teardown")
            headers.release.open()
            try await TestWait.state("original node upgrade or next SDK attempt") {
                headers.attempts > 1 || server.requests.filter(\.isWebSocket).count > 1
            }
            #expect(!headers.firstCancelled)
            #expect(server.requests.filter(\.isWebSocket).count == 1)
            #expect(server.roles == ["operator"])
            finishRetirement.open()
            await reset.value
        }
    }

    @Test @MainActor func `resuming the node before pause cleanup preserves its original upgrade`() async throws {
        try await Self.withHeldNodeHeaders { server, model, headers in
            let operatorSession = model.operatorSession
            let initial = await operatorSession._test_admissionGeneration()
            let pairing = GatewayConnectionProblem(
                kind: .pairingRequired, owner: .gateway, title: "Pairing required",
                message: "Approve this device on the gateway.", requestId: "retire-operator",
                retryable: false, pauseReconnect: true)
            model.apply(.failed(pairing), to: .operator, route: nil)
            try await TestWait.state("initial operator pause cleanup") {
                await operatorSession._test_admissionGeneration() > initial
            }

            let paused = await operatorSession._test_admissionGeneration()
            try model.apply(.failed(Self.rateLimitProblem()), to: .node, route: nil)
            model.resumeAfterUserAction(only: .node)
            try await TestWait.state("retained operator pause cleanup after node resume") {
                await operatorSession._test_admissionGeneration() > paused
            }
            headers.release.open()
            try await TestWait.state("original node attempt retired or admitted") {
                headers.firstCancelled || headers.attempts > 1 || server.roles.contains("node")
            }
            #expect(!headers.firstCancelled)
            #expect(server.roles.contains("node"))
            #expect(server.requests.contains { $0.isWebSocket && $0.headers["cf-access-token"] != nil })
        }
    }

    enum ApprovalReply: CaseIterable, Sendable {
        case missing, socketLost, stoppedBeforeReceive, ackAfterRetirement, refusedAfterRetirement, refused,
             replacedRequest, disconnected
    }

    @Test(arguments: ApprovalReply.allCases)
    @MainActor func `personal approval reconciles only an acknowledged or unknown current request`(
        _ reply: ApprovalReply) async throws
    {
        var removePairing: (@MainActor () -> Void)?
        defer { removePairing?() }
        try await Self.withHeldNodeHeaders { server, model, headers in
            model.setScenePhase(.inactive)
            let approvals = Mutex(0)
            let received = AsyncTestGate()
            let release = AsyncTestGate()
            defer { release.open() }
            let failure = NativeGatewayWebSocketFixture.ConnectFailure.pairingRequired
            let method = "device.pair.approvePersonal"
            server.connectFailuresByRole = ["node": failure]
            headers.allowReconnect = true
            let socket = GatewayTestWebSocketTask(sendHook: { socket, message, _ in
                guard GatewayWebSocketTestSupport.requestMethod(from: message) == method else { return }
                let id = try #require(GatewayWebSocketTestSupport.requestID(from: message))
                guard case let .data(data) = message else { throw URLError(.cannotParseResponse) }
                let frame = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
                try #require(frame["params"] as? [String: String] == ["requestId": failure.requestId])
                approvals.withLock { $0 += 1 }
                if reply != .refused { server.connectFailuresByRole = [:] }
                received.open()
                await release.wait()
                switch reply {
                case .missing, .stoppedBeforeReceive: break
                case .socketLost: socket.emitReceiveFailure()
                case .ackAfterRetirement, .replacedRequest, .disconnected:
                    socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id)))
                case .refused, .refusedAfterRetirement:
                    try socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.errorResponseData(
                        id: id, code: "FORBIDDEN", message: "Approval refused", details: [:])))
                }
            }, receiveHook: { socket, index in
                if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                return .data(GatewayWebSocketTestSupport.connectOkData(
                    id: socket.snapshotConnectRequestID() ?? "connect", methods: [method]))
            })
            let transport = GatewayTestWebSocketSession(taskFactory: {
                socket.state == .suspended ? socket : GatewayTestWebSocketTask()
            })
            let box = WebSocketSessionBox(session: transport)
            func connectOperator() async throws {
                try await model.operatorSession.connect(
                    url: server.url(), credentials: .init(),
                    connectOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions,
                    sessionBox: box,
                    onConnected: {}, onDisconnected: { _ in }, onInvoke: { .init(id: $0.id, ok: true) })
            }
            try await connectOperator()
            headers.release.open()
            try await received.wait("exact personal approval request")
            try #require(model.isApprovingPersonalNode)
            try #require(server.roles == ["node"])
            if reply == .ackAfterRetirement || reply == .refusedAfterRetirement {
                let original = try #require(await model.operatorSession.currentRoute())
                await model.operatorSession._test_handleChannelDisconnected(
                    "fixture socket retirement", socketGeneration: 1)
                try #require(await model.operatorSession.supportsServerMethod(method, ifCurrentRoute: original) == nil)
            }
            let replacementID = UUID().uuidString
            if reply == .replacedRequest {
                let next = GatewayConnectionProblem(
                    kind: .pairingRequired, owner: .gateway, title: "Pairing required", message: "New request",
                    requestId: replacementID, retryable: false, pauseReconnect: true)
                model.resumeAfterUserAction(only: .node)
                model.apply(.failed(next), to: .node, route: nil)
            }
            if reply == .disconnected { model.disconnectGateway() }
            let receiveCount = socket.snapshotCallbackReceiveCount()
            if reply == .stoppedBeforeReceive {
                socket.state = .completed
                release.open()
                do {
                    try await connectOperator()
                } catch is CancellationError {
                    try Task.checkCancellation()
                }
                try #require(transport.snapshotMakeCount() == 2)
            } else {
                release.open()
            }
            switch reply {
            case .missing, .socketLost, .stoppedBeforeReceive, .ackAfterRetirement:
                try await TestWait.state("new signed node connect after unknown approval result") {
                    server.roles.count == 2
                }
                #expect(server.roles == ["node", "node"])
                #expect(server.requests.filter(\.isWebSocket).allSatisfy { $0.headers["cf-access-token"] != nil })
            case .refused, .refusedAfterRetirement, .replacedRequest:
                try await TestWait.state("approval response consumed") {
                    socket.snapshotCallbackReceiveCount() > receiveCount && !model.isApprovingPersonalNode
                }
                let expected = reply == .replacedRequest ? replacementID : failure.requestId
                #expect(model.connection.node.pausedProblem?.requestId == expected)
                #expect(server.roles == ["node"])
                if reply == .refused {
                    model.setScenePhase(.active)
                    try await TestWait.state("a new signed poll sees the same pending node") {
                        server.roles.count >= 2 && model.connection.node.pausedProblem?.requestId == expected
                            && !model.isApprovingPersonalNode
                    }
                    #expect(approvals.withLock { $0 } == 1)
                    let config = try #require(model.activeGatewayConnectConfig)
                    let authorization = try #require(config.ingressAuthorization)
                    removePairing = try seedPairedIngressNode(
                        for: config.nodeOptions.deviceAuthGatewayID ?? config.effectiveStableID,
                        authorization: authorization)
                    server.connectFailuresByRole = [:]
                    try await TestWait.observed("external approval restores the node") { model.gatewayConnected }
                    #expect(approvals.withLock { $0 } == 1)
                }
            case .disconnected:
                await model.waitForGatewaySessionResetIfNeeded()
                #expect(!model.gatewayConnected)
                #expect(server.roles == ["node"])
            }
        }
    }

    @MainActor private final class HeldNodeHeaders {
        let entered = AsyncTestGate()
        let release = AsyncTestGate()
        private(set) var attempts = 0
        private(set) var firstCancelled = false
        var allowReconnect = false

        func values(token: String) async throws -> [String: String] {
            self.attempts += 1
            if self.attempts == 1 {
                self.entered.open()
                await self.release.wait()
                self.firstCancelled = Task.isCancelled
            } else if !self.allowReconnect {
                throw GatewayExternalAuthorizationError()
            }
            return ["Cf-Access-Token": token]
        }
    }

    @MainActor private static func withHeldNodeHeaders(
        _ body: (NativeGatewayWebSocketFixture, NodeAppModel, HeldNodeHeaders) async throws -> Void) async throws
    {
        let headers = HeldNodeHeaders()
        try await self.withFixtureGateway(makeTLSConfig: { server, stableID in
            let origin = try CloudflareAccessOrigin(server.url())
            let issuer = try CloudflareAccessTestTokens.application()
            let application = CloudflareAccessApplication(
                origin: origin, issuer: issuer.issuer, audience: issuer.audience)
            let session = try CloudflareAccessTestTokens().session(application: application)
            let fingerprint = try #require(server.fingerprint)
            return try GatewayConnectConfig(
                url: server.url(), stableID: stableID,
                tls: .init(required: true, expectedFingerprint: fingerprint, allowTOFU: false, storeKey: nil),
                token: nil, bootstrapToken: "fixture-bootstrap", password: nil,
                nodeOptions: self.nodeOptions(stableID: stableID),
                ingressAuthorization: .init(
                    origin: origin, principal: CloudflareAccessPrincipal.verified(from: session),
                    revision: 1, registrationID: UUID(), headers: { url in
                        let token = try #require(session.authorizationHeader(for: url))
                        return try await headers.values(token: token)
                    },
                    isCurrent: { true }, dashboardCookie: { _ in nil }, checkResponse: { _ in },
                    load: { request, operation in try await operation(request) }))
        }) { server, model in
            defer { headers.release.open() }
            try await headers.entered.wait("initial signed node header request")
            try await TestWait.state("bootstrap-only route released its unused operator") {
                await model.operatorSession._test_admissionGeneration() > 0
            }
            try await body(server, model, headers)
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
        makeTLSConfig: (@MainActor (NativeGatewayWebSocketFixture, String) throws -> GatewayConnectConfig)? = nil,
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
                connectFailures: connectFailures,
                tls: makeTLSConfig != nil)
            defer { server.stop() }
            configure(server)
            let appModel = NodeAppModel(audioAdmissionInitiallyAllowed: false)
            appModel.setScenePhase(.active)
            let stableID = "pause-\(UUID().uuidString)"
            let config = try makeTLSConfig?(server, stableID) ?? Self.config(url: server.url(), stableID: stableID)
            appModel.applyGatewayConnectConfig(config)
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
