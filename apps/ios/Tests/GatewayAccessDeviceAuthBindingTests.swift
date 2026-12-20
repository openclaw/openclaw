import Foundation
import Testing
@testable import OpenClaw
@testable import OpenClawKit

@Suite(.serialized, .testWaitLimit)
@MainActor
struct GatewayAccessDeviceAuthBindingTests {
    private final class MemoryStore {
        var values: [String: String] = [:]
        var deviceAuth: GatewayAccessDeviceAuthBindingStore.StoredDeviceAuth?

        var persistence: GatewayAccessDeviceAuthBindingStore.Persistence {
            .init(
                load: { self.values[$0] },
                save: {
                    self.values[$0] = $1
                    return true
                })
        }
    }

    private func bindingStore(
        memory: MemoryStore,
        role expectedRole: String = "operator") -> GatewayAccessDeviceAuthBindingStore
    {
        .init(persistence: memory.persistence, loadDeviceAuth: { role, gatewayID, profile in
            guard role == expectedRole,
                  gatewayID == self.gatewayID,
                  profile == .primary
            else { return nil }
            return memory.deviceAuth
        })
    }

    private let gatewayID = "gateway-stable-id"
    private let deviceID = "test-iphone"

    private func principal(
        tokens: CloudflareAccessTestTokens,
        subject: String,
        application: CloudflareAccessApplication,
        gatewayRoles: [String]? = nil) throws -> CloudflareAccessPrincipal
    {
        let session = try tokens.session(
            subject: subject,
            application: application,
            gatewayRoles: gatewayRoles)
        return try CloudflareAccessPrincipal.verified(from: session)
    }

    private func storedToken(_ token: String, role: String = "operator") -> GatewayAccessDeviceAuthBindingStore
    .StoredDeviceAuth {
        GatewayAccessDeviceAuthBindingStore.StoredDeviceAuth(
            deviceID: self.deviceID,
            entry: DeviceAuthEntry(
                token: token,
                role: role,
                scopes: role == "operator" ? ["operator.admin"] : [],
                updatedAtMs: 100,
                gatewayID: self.gatewayID))
    }

    @Test func `legacy operator admin token requires explicit Gateway role confirmation`() throws {
        let tokens = try CloudflareAccessTestTokens()
        let application = try CloudflareAccessTestTokens.application()
        let owner = try principal(
            tokens: tokens,
            subject: "owner-A",
            application: application,
            gatewayRoles: ["admin"])
        let nonowner = try principal(
            tokens: tokens,
            subject: "nonowner-B",
            application: application)
        let memory = MemoryStore()
        let legacy = self.storedToken("legacy-admin-token")
        memory.deviceAuth = legacy
        let store = self.bindingStore(memory: memory)

        #expect(!store.allowsStoredDeviceAuth(
            entry: legacy,
            principal: owner,
            gatewayID: self.gatewayID,
            role: "operator",
            profile: .primary,
            fallbackAllowed: true))
        #expect(!IOSDashboardNativeGatewayAuthProvider.accessBindingAllowsDeviceToken(
            legacy.entry.token,
            principal: owner,
            gatewayID: self.gatewayID,
            profile: .primary,
            store: store))
        #expect(!store.allowsStoredDeviceAuth(
            entry: legacy,
            principal: nonowner,
            gatewayID: self.gatewayID,
            role: "operator",
            profile: .primary,
            fallbackAllowed: true))
        #expect(store.authorizedScopes(
            entry: legacy,
            principal: owner,
            gatewayID: self.gatewayID,
            role: "operator",
            profile: .primary).isEmpty)
        let legacyVersion = store.tokenVersion(for: memory.deviceAuth)
        #expect(legacyVersion != nil)
        #expect(!store.bindCurrentTokenAfterHandshake(
            principal: owner,
            gatewayID: self.gatewayID,
            role: "operator",
            profile: .primary,
            previousVersion: legacyVersion))
        #expect(!store.bindGatewayIssuedToken(
            principal: owner,
            gatewayID: self.gatewayID,
            role: "operator",
            profile: .primary,
            persistedRoles: ["node"]))
        #expect(!store.allowsStoredDeviceAuth(
            entry: memory.deviceAuth,
            principal: owner,
            gatewayID: self.gatewayID,
            role: "operator",
            profile: .primary,
            fallbackAllowed: true))
        #expect(store.bindGatewayIssuedToken(
            principal: owner,
            gatewayID: self.gatewayID,
            role: "operator",
            profile: .primary,
            persistedRoles: ["operator"]))
        #expect(store.allowsStoredDeviceAuth(
            entry: memory.deviceAuth,
            principal: owner,
            gatewayID: self.gatewayID,
            role: "operator",
            profile: .primary,
            fallbackAllowed: true))
        #expect(IOSDashboardNativeGatewayAuthProvider.accessBindingAllowsDeviceToken(
            legacy.entry.token,
            principal: owner,
            gatewayID: self.gatewayID,
            profile: .primary,
            store: store))
        #expect(!store.allowsStoredDeviceAuth(
            entry: memory.deviceAuth,
            principal: nonowner,
            gatewayID: self.gatewayID,
            role: "operator",
            profile: .primary,
            fallbackAllowed: true))
        #expect(!IOSDashboardNativeGatewayAuthProvider.accessBindingAllowsDeviceToken(
            legacy.entry.token,
            principal: nonowner,
            gatewayID: self.gatewayID,
            profile: .primary,
            store: store))
        #expect(memory.values.count == 1)
        #expect(memory.values.values.allSatisfy { !$0.contains("legacy-admin-token") })
    }

    @Test func `same verified principal renewal may reuse only the bound unrotated token`() throws {
        let tokens = try CloudflareAccessTestTokens()
        let application = try CloudflareAccessTestTokens.application()
        let first = try tokens.session(
            subject: "owner-A",
            expires: Date().addingTimeInterval(1800),
            application: application)
        let renewal = try tokens.session(
            subject: "owner-A",
            expires: Date().addingTimeInterval(7200),
            application: application,
            gatewayRoles: ["admin"])
        let principal = try CloudflareAccessPrincipal.verified(from: first)
        let renewedPrincipal = try CloudflareAccessPrincipal.verified(from: renewal)
        let other = try self.principal(
            tokens: tokens,
            subject: "nonowner-B",
            application: application,
            gatewayRoles: ["admin"])
        let memory = MemoryStore()
        let store = GatewayAccessDeviceAuthBindingStore(persistence: memory.persistence)
        #expect(store.bind(
            "gateway-admin-A",
            principal: principal,
            deviceID: self.deviceID,
            gatewayID: self.gatewayID,
            role: "operator",
            profile: .primary))

        #expect(renewedPrincipal == principal)
        #expect(store.allowsStoredDeviceAuth(
            entry: self.storedToken("gateway-admin-A"),
            principal: renewedPrincipal,
            gatewayID: self.gatewayID,
            role: "operator",
            profile: .primary,
            fallbackAllowed: true))
        #expect(!store.allowsStoredDeviceAuth(
            entry: self.storedToken("rotated-gateway-token"),
            principal: renewedPrincipal,
            gatewayID: self.gatewayID,
            role: "operator",
            profile: .primary,
            fallbackAllowed: true))
        #expect(!store.allowsStoredDeviceAuth(
            entry: self.storedToken("gateway-admin-A"),
            principal: other,
            gatewayID: self.gatewayID,
            role: "operator",
            profile: .primary,
            fallbackAllowed: true))
    }

    @Test func `identity switch blocks A until gateway reauthorizes the current token for B`() throws {
        let tokens = try CloudflareAccessTestTokens()
        let application = try CloudflareAccessTestTokens.application()
        let ownerA = try principal(
            tokens: tokens,
            subject: "owner-A",
            application: application)
        let nonownerB = try principal(
            tokens: tokens,
            subject: "nonowner-B",
            application: application,
            gatewayRoles: ["admin"])
        let memory = MemoryStore()
        memory.deviceAuth = self.storedToken("gateway-admin-A")
        let store = self.bindingStore(memory: memory)
        let tokenVersionA = store.tokenVersion(for: memory.deviceAuth)
        #expect(store.bindGatewayIssuedToken(
            principal: ownerA,
            gatewayID: self.gatewayID,
            role: "operator",
            profile: .primary,
            persistedRoles: ["operator"]))
        #expect(!store.allowsStoredDeviceAuth(
            entry: memory.deviceAuth,
            principal: nonownerB,
            gatewayID: self.gatewayID,
            role: "operator",
            profile: .primary,
            fallbackAllowed: true))
        #expect(store.allowsStoredDeviceAuth(
            entry: memory.deviceAuth,
            principal: ownerA,
            gatewayID: self.gatewayID,
            role: "operator",
            profile: .primary,
            fallbackAllowed: true))

        memory.deviceAuth = self.storedToken("gateway-admin-B")
        #expect(store.bindCurrentTokenAfterHandshake(
            principal: nonownerB,
            gatewayID: self.gatewayID,
            role: "operator",
            profile: .primary,
            previousVersion: tokenVersionA))
        #expect(store.allowsStoredDeviceAuth(
            entry: self.storedToken("gateway-admin-B"),
            principal: nonownerB,
            gatewayID: self.gatewayID,
            role: "operator",
            profile: .primary,
            fallbackAllowed: true))
        #expect(!store.allowsStoredDeviceAuth(
            entry: self.storedToken("gateway-admin-B"),
            principal: ownerA,
            gatewayID: self.gatewayID,
            role: "operator",
            profile: .primary,
            fallbackAllowed: true))
    }

    @Test(arguments: [GatewayConnectionProblem.Kind.pairingRequired, .authRateLimited, .operatorAccessDenied])
    func `shared node upgrade follows operator refusal`(_ rejection: GatewayConnectionProblem.Kind) async throws {
        let isolation = await GatewayRegistryTestIsolation()
        defer { isolation.restore() }
        let gatewayID = "shared-node-pending-\(UUID().uuidString)"
        let state = try TemporaryOpenClawState(instanceID: gatewayID)
        defer { state.restore() }
        let headerName = "x-shared-iphone-ingress"
        let marker = UUID().uuidString
        let headers = [headerName: marker]
        let allowsNode = rejection != .authRateLimited
        let detail = switch rejection {
        case .pairingRequired: GatewayConnectAuthDetailCode.pairingRequired.rawValue
        case .authRateLimited: GatewayConnectAuthDetailCode.authRateLimited.rawValue
        default: "OPERATOR_ACCESS_DENIED"
        }
        let failure = NativeGatewayWebSocketFixture.ConnectFailure(
            message: "Operator connect refused", detailCode: detail, requestId: UUID().uuidString,
            code: rejection == .operatorAccessDenied ? "FORBIDDEN" : "AUTH_UNAUTHORIZED",
            retryable: rejection == .operatorAccessDenied ? false : nil)
        var transient = failure
        transient.retryable = true
        let terminal = rejection == .operatorAccessDenied
        let server = try await NativeGatewayWebSocketFixture.start(
            issuedDeviceTokens: [],
            connectFailures: terminal ? [0: transient, 1: failure, 2: .pairingRequired] : [:],
            tls: true,
            requiredWebSocketHeaders: headers)
        defer { server.stop() }
        if !terminal { server.connectFailuresByRole = ["operator": failure] }
        let fingerprint = try #require(server.fingerprint)
        let tokens = try CloudflareAccessTestTokens()
        let application = try CloudflareAccessApplication(
            origin: CloudflareAccessOrigin(server.url()),
            issuer: #require(URL(string: "https://example.cloudflareaccess.com")),
            audience: "shared-iphone")
        let principal = try self.principal(tokens: tokens, subject: "member", application: application)
        let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        var providerCalls = 0
        let authorization = GatewayIngressAuthorization(
            origin: application.origin, principal: principal, revision: 1, registrationID: UUID(),
            headers: { @MainActor url in
                #expect(url == server.url())
                providerCalls += 1
                if providerCalls == (terminal ? 3 : 2) {
                    #expect(model.connection.operator.pausedProblem?.requestId == failure.requestId)
                    #expect(server.roles == (terminal ? ["operator", "operator"] : ["operator"]))
                }
                return headers
            },
            isCurrent: { true }, dashboardCookie: { _ in nil }, checkResponse: { _ in },
            load: { request, operation in try await operation(request) })
        let config = GatewayConnectConfig(
            url: server.url(), stableID: gatewayID,
            tls: GatewayTLSParams(required: true, expectedFingerprint: fingerprint, allowTOFU: false, storeKey: nil),
            token: nil, bootstrapToken: nil, password: nil,
            nodeOptions: GatewayConnectOptions(
                role: "node", scopes: [], caps: [], commands: [], permissions: [:],
                clientId: "openclaw-ios", clientMode: "node", clientDisplayName: "Shared iPhone",
                deviceAuthGatewayID: gatewayID),
            ingressAuthorization: authorization)
        try await withUserDefaults([
            "gateway.autoconnect": false, "gateway.backgroundAlive.lastSuccessAtMs": nil,
            "gateway.backgroundAlive.lastTrigger": nil,
        ]) {
            model.setScenePhase(.active)
            model.applyGatewayConnectConfig(config)
            @MainActor func disconnect() async {
                model.disconnectGateway()
                await model.waitForGatewaySessionResetIfNeeded()
            }
            do {
                try await TestWait.observed("operator refusal from the pinned listener") {
                    model.connection.operator.pausedProblem?.requestId == failure.requestId
                }
                if terminal {
                    try await TestWait.observed("node awaits approval while operator remains denied") {
                        model.connection.node.pausedProblem?.kind == .pairingRequired
                    }
                    #expect(model.connection.operator.pausedProblem?.kind == .operatorAccessDenied)
                }
                if allowsNode {
                    try await TestWait.observed("shared node connected") { model.gatewayConnected }
                }
                #expect(model.connection.operator.pausedProblem?.kind == rejection)
                #expect(model.gatewayConnected == allowsNode)
                if !allowsNode { #expect(providerCalls == 1) }
                if terminal {
                    let beacon = AsyncTestGate()
                    server.requestHandler = { role, method, params in
                        guard role == "node", method == "node.event",
                              params["event"] as? String == "node.presence.alive",
                              let json = params["payloadJSON"] as? String,
                              let payload = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any],
                              payload["trigger"] as? String == "bg_app_refresh"
                        else { return nil }
                        beacon.open()
                        return ["handled": true]
                    }
                    model.setScenePhase(.background)
                    try #require(await model.handleBackgroundRefreshWake())
                    try await beacon.wait("node received the background refresh beacon")
                    #expect(model.connection.operator.pausedProblem?.kind == .operatorAccessDenied)
                    model.suppressBackgroundReconnect(reason: "test_idle")
                    try await TestWait.observed("background node suspended") { !model.gatewayConnected }
                    let generation = model.gatewayConnectGeneration
                    try #require(await model.handleBackgroundRefreshWake())
                    #expect(model.gatewayConnected)
                    #expect(model.gatewayConnectGeneration == generation)
                    model.backgroundGraceTimerFired()
                    #expect(!model.backgroundReconnectSuppressed)
                    #expect(model.connection.operator.pausedProblem?.kind == .operatorAccessDenied)
                    let limit = try #require(GatewayConnectionProblemMapper.map(error: GatewayConnectAuthError(
                        message: "Too many attempts", detailCode: "AUTH_RATE_LIMITED", canRetryWithDeviceToken: false)))
                    model.resumeAfterUserAction(only: .operator)
                    model.applyOperatorGatewayConnectionProblem(limit, route: nil)
                    #expect(model.gatewayConnected)
                    try await TestWait.observed("renewed lease expires while both retries are rate limited") {
                        model.backgroundReconnectSuppressed && !model.gatewayConnected
                    }
                }
            } catch {
                await disconnect()
                throw error
            }
            await disconnect()
            let roles = terminal
                ? ["operator", "operator", "node", "node", "node"]
                : (allowsNode ? ["operator", "node"] : ["operator"])
            #expect(server.roles == roles)
            let upgrades = server.requests.filter(\.isWebSocket)
            #expect(upgrades.count == roles.count)
            #expect(upgrades.allSatisfy { $0.headers[headerName] == marker })
        }
    }

    #if DEBUG
    @Test(arguments: [false, true])
    func `route-less operator RPC preserves the SDK refusal for session observation and retry`(
        holdDisconnect: Bool) async throws
    {
        let transient = NativeGatewayWebSocketFixture.ConnectFailure(
            message: "Retry operator connect",
            detailCode: "OPERATOR_ACCESS_DENIED",
            requestId: UUID().uuidString,
            code: "FORBIDDEN",
            retryable: true)
        let terminal = NativeGatewayWebSocketFixture.ConnectFailure(
            message: "Operator refused",
            detailCode: "OPERATOR_ACCESS_DENIED",
            requestId: UUID().uuidString,
            code: "FORBIDDEN",
            retryable: false)
        let server = try await NativeGatewayWebSocketFixture.start(
            issuedDeviceTokens: [],
            connectFailures: [0: transient, 1: terminal])
        defer { server.stop() }
        server.acceptedOperatorScopes = []
        server.requestHandler = { _, _, _ in ["ok": true] }
        let refused = AsyncTestGate()
        let releaseDisconnect = AsyncTestGate()
        let channel = GatewayChannelActor(
            url: server.url(),
            token: nil,
            connectOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions,
            disconnectHandler: { _, generation in
                if holdDisconnect, generation == 2 {
                    refused.open()
                    await releaseDisconnect.wait()
                }
            },
            networkPathUpdates: nil)
        await channel._test_setConnectRunFinishedHandler {
            if !holdDisconnect, server.roles.count == 2 { refused.open() }
        }

        func expectRefusal(_ id: String, operation: () async throws -> Void) async throws {
            do {
                try await operation()
                Issue.record("Expected a typed refusal")
            } catch let error as GatewayConnectAuthError {
                #expect(error.requestId == id)
            }
        }
        do {
            try await expectRefusal(transient.requestId) {
                try await channel.connect(observingSessionDenial: true)
            }
            try await refused.wait("the SDK retry received the terminal refusal")
            try await expectRefusal(terminal.requestId) {
                _ = try await channel.request(method: "health", params: nil)
            }
            try #require(server.requests.filter(\.isWebSocket).count == 2)
            try await expectRefusal(terminal.requestId) {
                try await channel.connect(observingSessionDenial: true)
            }
            if holdDisconnect {
                var returned = false
                let retry = Task { @MainActor in
                    defer { returned = true }
                    try await channel.connect(observingSessionDenial: true)
                }
                defer { retry.cancel() }
                try await TestWait.state("manual retry arrived during terminal disconnect cleanup") {
                    let waiters = await channel._test_connectWaiterCount()
                    return returned || waiters > 1
                }
                #expect(server.requests.filter(\.isWebSocket).count == 2)
                releaseDisconnect.open()
                try await TestWait.value(of: retry, "manual retry completed")
            } else {
                try await channel.connect(observingSessionDenial: true)
            }
            #expect(await channel.currentConnectionGeneration() == 3)
            #expect(server.roles == ["operator", "operator", "operator"])
            #expect(server.requests.filter(\.isWebSocket).count == 3)
        } catch {
            releaseDisconnect.open()
            await channel.shutdown()
            throw error
        }
        await channel.shutdown()
    }
    #endif

    @Test func `explicit operator retry does not replay a denial already delivered to the session`() async throws {
        let refusal = NativeGatewayWebSocketFixture.ConnectFailure(
            message: "Operator refused",
            detailCode: "OPERATOR_ACCESS_DENIED",
            requestId: UUID().uuidString,
            code: "FORBIDDEN",
            retryable: false)
        let server = try await NativeGatewayWebSocketFixture.start(
            issuedDeviceTokens: [],
            connectFailures: [0: refusal])
        defer { server.stop() }
        server.acceptedOperatorScopes = []
        server.requestHandler = { _, _, _ in ["ok": true] }
        let session = GatewayNodeSession()
        @MainActor func connect() async throws {
            try await session.connect(
                url: server.url(),
                credentials: .init(),
                connectOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions,
                sessionBox: nil,
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { .init(id: $0.id, ok: true) })
        }
        do {
            do {
                try await connect()
                Issue.record("Expected the first operator connection to be refused")
            } catch let error as GatewayConnectAuthError {
                let problem = try #require(GatewayConnectionProblemMapper.map(error: error))
                #expect(problem.kind == .operatorAccessDenied && problem.requestId == refusal.requestId)
            }
            do {
                _ = try await session.request(method: "health", params: nil)
                Issue.record("An implicit request must not retry the refused session")
            } catch let error as GatewayConnectAuthError {
                #expect(error.requestId == refusal.requestId)
            }
            try #require(server.roles == ["operator"])
            try await connect()
            #expect(await session.currentRoute() != nil)
            #expect(server.roles == ["operator", "operator"])
        } catch {
            await session.disconnect()
            throw error
        }
        await session.disconnect()
    }

    @Test(arguments: [false, true])
    func `fresh node without an ingress principal waits before its upgrade`(tls: Bool) async throws {
        let isolation = await GatewayRegistryTestIsolation()
        defer { isolation.restore() }
        let gatewayID = "ordered-node-\(UUID().uuidString)"
        let state = try TemporaryOpenClawState(instanceID: gatewayID)
        defer { state.restore() }
        let header = ["x-node-order": UUID().uuidString]
        try #require(GatewaySettingsStore.saveGatewayCustomHeaders(header, gatewayStableID: gatewayID))
        defer { _ = GatewaySettingsStore.clearGatewayCustomHeaders(gatewayStableID: gatewayID) }
        let server = try await NativeGatewayWebSocketFixture.start(
            issuedDeviceTokens: [], tls: tls, requiredWebSocketHeaders: tls ? header : [:])
        defer { server.stop() }
        server.acceptedOperatorScopes = []
        server.requestHandler = { _, _, _ in nil }
        let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        let entered = AsyncTestGate()
        let release = AsyncTestGate()
        let config = GatewayConnectConfig(
            url: server.url(), stableID: gatewayID,
            tls: server.fingerprint.map {
                GatewayTLSParams(required: true, expectedFingerprint: $0, allowTOFU: false, storeKey: nil)
            },
            token: tls ? nil : "fixture-shared",
            nodeOptions: .init(role: "node", scopes: [], caps: [], commands: [], permissions: [:],
                               clientId: "openclaw-ios", clientMode: "node", clientDisplayName: "Ordered iPhone",
                               deviceAuthGatewayID: gatewayID))
        try await withUserDefaults(["gateway.autoconnect": false]) {
            model.setScenePhase(.active)
            try await model.operatorSession.connect(
                url: server.url(), credentials: .init(),
                connectOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions,
                sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession()),
                onConnected: {}, onDisconnected: { _ in }, onInvoke: { .init(id: $0.id, ok: true) },
                onRouteInvalidated: {
                    entered.open()
                    await release.wait()
                })
            model.applyGatewayConnectConfig(config)
            do {
                try await entered.wait("operator socket held before first hello")
                #expect(server.requests.filter(\.isWebSocket).isEmpty)
                release.open()
                try await TestWait.observed("ordered node connected") { model.gatewayConnected }
                #expect(server.roles == ["operator", "node"])
                let upgrades = server.requests.filter(\.isWebSocket)
                #expect(upgrades.count == 2)
                #expect(upgrades.allSatisfy { $0.headers["x-node-order"] == (tls ? header["x-node-order"] : nil) })
            } catch {
                release.open()
                model.disconnectGateway()
                await model.waitForGatewaySessionResetIfNeeded()
                throw error
            }
            model.disconnectGateway()
            await model.waitForGatewaySessionResetIfNeeded()
        }
    }

    @Test func `node reconnect withholds another principal's token and binds actual Gateway rotation`() async throws {
        let isolation = await GatewayRegistryTestIsolation()
        defer { isolation.restore() }
        let state = try TemporaryOpenClawState(instanceID: "node-binding-\(UUID().uuidString)")
        defer { state.restore() }
        let server = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [])
        defer { server.stop() }
        server.acceptedOperatorScopes = []
        let gatewayID = "node-binding-\(UUID().uuidString)"
        let tokens = try CloudflareAccessTestTokens()
        let application = try CloudflareAccessTestTokens.application()
        let ownerA = try principal(tokens: tokens, subject: "owner-A", application: application)
        let memberB = try principal(tokens: tokens, subject: "member-B", application: application)
        let store = GatewayAccessDeviceAuthBindingStore.shared
        let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        model.setScenePhase(.active)
        func allows(_ principal: CloudflareAccessPrincipal) -> Bool {
            store.allowsStoredDeviceAuth(
                entry: store.storedDeviceAuth(role: "node", gatewayID: gatewayID, profile: .primary),
                principal: principal,
                gatewayID: gatewayID,
                role: "node",
                profile: .primary,
                fallbackAllowed: true)
        }
        func reconnect(
            as principal: CloudflareAccessPrincipal?,
            issuing token: String?) async throws -> NativeGatewayWebSocketFixture.ConnectAuth
        {
            // Reset the channel too: its internal reconnect can reuse a newly persisted token
            // without exercising NodeAppModel's next-attempt binding decision.
            await model.resetGatewaySessionsForForcedReconnect()
            let previousNodeCount = server.roles.filter { $0 == "node" }.count
            server.issuedDeviceTokensByRole = token.map { ["node": $0] } ?? [:]
            let authorization = principal.map { principal in
                GatewayIngressAuthorization(
                    origin: application.origin,
                    principal: principal,
                    revision: 1,
                    registrationID: UUID(),
                    headers: { _ in [:] },
                    isCurrent: { true },
                    dashboardCookie: { _ in nil },
                    checkResponse: { _ in },
                    load: { request, operation in try await operation(request) })
            }
            model.applyGatewayConnectConfig(GatewayConnectConfig(
                url: server.url(),
                stableID: gatewayID,
                tls: GatewayTLSParams(required: false, expectedFingerprint: nil, allowTOFU: false, storeKey: nil),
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
                    clientDisplayName: "Binding Test",
                    deviceAuthGatewayID: gatewayID),
                ingressAuthorization: authorization))
            try await TestWait.observed("native node connected") { model.gatewayConnected }
            try await TestWait.state("node connect frame") {
                server.roles.filter { $0 == "node" }.count > previousNodeCount
            }
            let nodeIndex = try #require(server.roles.indices.filter { server.roles[$0] == "node" }
                .dropFirst(previousNodeCount).first)
            return try #require(server.capturedAuth(at: nodeIndex))
        }
        let empty = NativeGatewayWebSocketFixture.ConnectAuth(token: nil, bootstrapToken: nil, deviceToken: nil)
        do {
            #expect(try await reconnect(as: ownerA, issuing: "gateway-node-A") == empty)
            // Connected state precedes post-handshake binding; observe it before resetting.
            try await TestWait.state("issued A token bound") { allows(ownerA) }
            #expect(try await reconnect(as: memberB, issuing: nil) == empty)
            #expect(store.storedDeviceAuth(role: "node", gatewayID: gatewayID, profile: .primary)?.entry.token ==
                "gateway-node-A")
            #expect(!allows(memberB))
            #expect(try await reconnect(as: memberB, issuing: "gateway-node-B") == empty)
            try await TestWait.state("issued B token bound") { allows(memberB) }
            #expect(!allows(ownerA))
            #expect(try await reconnect(as: memberB, issuing: nil) == .init(
                token: "gateway-node-B", bootstrapToken: nil, deviceToken: nil))
            #expect(try await reconnect(as: ownerA, issuing: nil) == empty)
            #expect(try await reconnect(as: nil, issuing: nil) == .init(
                token: "gateway-node-B", bootstrapToken: nil, deviceToken: nil))
        } catch {
            model.disconnectGateway()
            await model.waitForGatewaySessionResetIfNeeded()
            throw error
        }
        model.disconnectGateway()
        await model.waitForGatewaySessionResetIfNeeded()
    }

    @Test func `principal identity includes access origin issuer audience and subject`() throws {
        let tokens = try CloudflareAccessTestTokens()
        let application = try CloudflareAccessTestTokens.application()
        let otherOrigin = try CloudflareAccessApplication(
            origin: CloudflareAccessOrigin(#require(URL(string: "https://other.example.test:8443"))),
            issuer: application.issuer,
            audience: application.audience)
        let otherIssuer = try CloudflareAccessApplication(
            origin: application.origin,
            issuer: #require(URL(string: "https://other.cloudflareaccess.com")),
            audience: application.audience)
        let otherAudience = try CloudflareAccessApplication(
            origin: application.origin,
            issuer: application.issuer,
            audience: "different-audience")
        let baseline = try principal(
            tokens: tokens,
            subject: "same-subject",
            application: application)
        #expect(try self.principal(
            tokens: tokens,
            subject: "same-subject",
            application: otherOrigin) != baseline)
        #expect(try self.principal(
            tokens: tokens,
            subject: "same-subject",
            application: otherIssuer) != baseline)
        #expect(try self.principal(
            tokens: tokens,
            subject: "same-subject",
            application: otherAudience) != baseline)
        #expect(try self.principal(
            tokens: tokens,
            subject: "different-subject",
            application: application) != baseline)
    }
}
