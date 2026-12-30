import ConcurrencyExtras
import CryptoKit
import Foundation
import Observation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import OSLog
import Synchronization

private let gatewayConnectionLogger = Logger(subsystem: "ai.openclaw", category: "gateway.connection")

/// Owns one Gateway websocket shared by its callers. The primary app runtime
/// uses `.shared`; saved-profile windows use independent connections.
actor GatewayConnection: Observable {
    nonisolated let chatSendOwnership = OpenClawChatSendOwnership()
    var nativeChatSubscriptionOwners: [UUID: OpenClawChatSessionTarget] = [:]
    var nativeChatSubscribedScopes: Set<OpenClawChatSendOwnership.Scope> = []
    var nativeChatSubscriptionLease: ServerLease?
    var nativeChatSubscriptionTail: Task<Void, Error>?

    static let shared: GatewayConnection = {
        #if DEBUG
        // Rendered test views can request previews through the shared connection.
        // Only explicitly injected test routes may reach a transport or credentials.
        if ProcessInfo.processInfo.isRunningTests {
            return GatewayConnection(testEndpointProvider: { throw URLError(.notConnectedToInternet) })
        }
        #endif
        return GatewayConnection(
            endpointProvider: GatewayConnection.defaultEndpointProvider,
            admittedEndpointProvider: GatewayConnection.defaultAdmittedEndpointProvider,
            currentEndpointRevision: { GatewayEndpointStore.shared.routeRevision })
    }()

    @MainActor private weak var approvalQueueStore: ExecApprovalQueueStore?

    @MainActor var approvalQueue: ExecApprovalQueueStore {
        if let store = self.approvalQueueStore { return store }
        let store = ExecApprovalQueueStore(gateway: self)
        self.approvalQueueStore = store
        return store
    }

    nonisolated static let operatorClientCaps = [
        OpenClawGatewayClientCapability.agentKind,
        OpenClawGatewayClientCapability.inlineWidgets,
        OpenClawGatewayClientCapability.personalSessionPins,
        OpenClawGatewayClientCapability.modelSelectionPolicy,
        OpenClawGatewayClientCapability.sessionEditorAttachmentWarnings,
        OpenClawGatewayClientCapability.ultrafast,
        OpenClawGatewayClientCapability.usageRefreshing,
    ]

    typealias Config = (url: URL, token: String?, password: String?)

    enum OpenClawIDTransport: Sendable {
        case native(WebSocketSessionBox)
        case browser(OpenClawIDNodeTunnel)
    }

    struct BrowserOnly: LocalizedError {
        fileprivate let tunnel: OpenClawIDNodeTunnel
        let revision: UInt64?

        var isConnected: Bool {
            self.tunnel.isConnected
        }

        func probe(on connection: GatewayConnection) async throws {
            if self.isConnected {
                try await self.tunnel.checkLiveness()
            } else {
                try await self.tunnel.authenticate()
            }
            guard self.revision == connection.selectedEndpointRevision else {
                throw OpenClawIDNodeTransportError.closed
            }
        }

        var errorDescription: String? {
            "Open the dashboard to use this OpenClaw ID connection."
        }
    }

    struct EndpointSnapshot {
        let config: Config
        let tls: GatewayTLSRoute?
        let routeAuthority: UInt64?
        let deviceAuthGatewayID: String?
        let revision: UInt64?
        let browserSession: GatewayBrowserSession?
        let sourceSelection: GatewayEndpointStore.SourceSnapshot?
        /// The OpenClaw ID operator tunnel serving this route; its generation is `routeAuthority`.
        let openClawIDTransport: OpenClawIDTransport?

        init(
            config: Config,
            tls: GatewayTLSRoute? = nil,
            routeAuthority: UInt64?,
            deviceAuthGatewayID: String? = nil,
            revision: UInt64? = nil,
            browserSession: GatewayBrowserSession? = nil,
            openClawIDTransport: OpenClawIDTransport? = nil,
            sourceSelection: GatewayEndpointStore.SourceSnapshot? = nil)
        {
            self.config = config
            self.tls = tls
            self.routeAuthority = routeAuthority
            self.deviceAuthGatewayID = deviceAuthGatewayID
            self.revision = revision
            self.browserSession = browserSession
            self.openClawIDTransport = openClawIDTransport
            self.sourceSelection = sourceSelection
        }

        func hasSameSourceSelection(as other: Self) -> Bool {
            switch (self.sourceSelection, other.sourceSelection) {
            case let (source?, otherSource?): source.hasSameConnectionIdentity(as: otherSource)
            case (nil, nil): true
            default: false
            }
        }
    }

    typealias EndpointProvider = @Sendable () async throws -> EndpointSnapshot
    typealias AdmittedEndpointProvider = @Sendable (GatewayEndpointStore.SourceSnapshot) async throws
        -> EndpointSnapshot
    typealias SessionProvider = @Sendable (GatewayTLSRoute?) -> WebSocketSessionBox?

    struct Route: Equatable, Sendable {
        fileprivate let generation: UInt64
        let authority: UInt64?
        let url: URL
        fileprivate let token: String?
        fileprivate let password: String?
        let tls: GatewayTLSRoute?
        let deviceAuthGatewayID: String?
        let browserSession: GatewayBrowserSession?
        let isOpenClawIDTunnel: Bool
        let activationOwnershipFingerprint: String?

        fileprivate init(
            endpoint: EndpointSnapshot,
            generation: UInt64,
            activationBindingKey: SymmetricKey?,
            authBinding: GatewayAuthBinding? = nil)
        {
            self.generation = generation
            self.authority = endpoint.routeAuthority
            self.url = endpoint.config.url
            self.token = endpoint.config.token
            self.password = endpoint.config.password
            self.tls = endpoint.tls
            self.deviceAuthGatewayID = endpoint.deviceAuthGatewayID
            self.browserSession = endpoint.browserSession
            self.isOpenClawIDTunnel = endpoint.openClawIDTransport != nil
            self.activationOwnershipFingerprint = GatewayConnection.activationOwnershipFingerprint(
                config: endpoint.config,
                browserSession: endpoint.browserSession,
                authBinding: authBinding,
                key: activationBindingKey)
        }

        func matches(config: Config) -> Bool {
            self.url == config.url && self.token == config.token && self.password == config.password
        }

        fileprivate func matches(_ endpoint: EndpointSnapshot) -> Bool {
            self.authority == endpoint.routeAuthority &&
                self.matches(config: endpoint.config) &&
                GatewayTLSRoute.hasSameConnectionIdentity(self.tls, endpoint.tls) &&
                self.deviceAuthGatewayID == endpoint.deviceAuthGatewayID &&
                self.browserSession == endpoint.browserSession
        }
    }

    struct ReadOnlyPreflight: Sendable {
        let route: Route
        let source: GatewayEndpointStore.SourceSnapshot?
    }

    /// One connected Gateway server, not merely an endpoint configuration.
    /// A reconnect at the same URL creates a different lease.
    struct ServerLease: Sendable, Hashable {
        // Managed-image HTTP reuses this captured route from its focused extension file.
        // Carrying the snapshot forward prevents endpoint or TLS rediscovery after suspension.
        let route: Route
        let socketGeneration: UInt64
        let endpointRevision: UInt64?
        fileprivate let client: GatewayChannelActor

        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.client === rhs.client && lhs.route.generation == rhs.route.generation &&
                lhs.socketGeneration == rhs.socketGeneration && lhs.endpointRevision == rhs.endpointRevision
        }

        func hash(into hasher: inout Hasher) {
            hasher.combine(ObjectIdentifier(self.client))
            hasher.combine(self.route.generation)
            hasher.combine(self.socketGeneration)
            hasher.combine(self.endpointRevision)
        }
    }

    struct PushDelivery: Sendable {
        enum Event: Sendable {
            case push(GatewayPush)
            /// Retirement is also an exact-source cleanup receipt. It grants no
            /// action or current-status authority when isCurrent is false.
            case disconnected(String?)
        }

        let event: Event
        let serverLease: ServerLease
        let mainSessionKey: String?
        fileprivate let currentOwner: @Sendable () -> Bool

        /// Gateway events whose payload is the complete current value, so a newer
        /// one of the same name fully replaces an older one still queued.
        fileprivate var latestWinsEventName: String? {
            guard case let .push(.event(frame)) = self.event else { return nil }
            switch frame.event {
            case "tick", "health", "presence", "voicewake.changed": return frame.event
            default: return nil
            }
        }

        /// Capacity counts Gateway events. Connection lifecycle and gaps are rare and
        /// carry state consumers cannot refetch, so they are never evicted.
        fileprivate var isGatewayEvent: Bool {
            guard case .push(.event) = self.event else { return false }
            return true
        }

        fileprivate func isGap(for lease: ServerLease) -> Bool {
            guard case .push(.seqGap) = self.event else { return false }
            return self.serverLease == lease
        }

        fileprivate var isHello: Bool {
            guard case .push(.snapshot) = self.event else { return false }
            return true
        }

        /// Terminal chat outcomes retain route ownership; RPCs still validate the exact server lease.
        var isCurrent: Bool {
            self.currentOwner()
        }

        var push: GatewayPush? {
            guard case let .push(push) = self.event else { return nil }
            return push
        }
    }

    private struct AdmittedConnection: Sendable {
        let lease: ServerLease
        let mainSessionKey: String?
    }

    private enum ConnectionPublication: Sendable {
        case connected(AdmittedConnection)
        case disconnected(ServerLease)
        case retired(ServerLease)
    }

    enum Method: String {
        case agent
        case setHeartbeats = "set-heartbeats"
        case health
        case configGet = "config.get"
        case configSet = "config.set"
        case talkConfig = "talk.config"
        case talkMode = "talk.mode"
        case talkSpeak = "talk.speak"
        case agentsList = "agents.list"
        case agentIdentityGet = "agent.identity.get"
        case sessionsPreview = "sessions.preview"
        case skillsStatus = "skills.status"
        case voicewakeGet = "voicewake.get"
        case voicewakeSet = "voicewake.set"
        case nodePairApprove = "node.pair.approve"
        case nodePairReject = "node.pair.reject"
        case devicePairList = "device.pair.list"
        case devicePairApprove = "device.pair.approve"
        case devicePairReject = "device.pair.reject"
        case execApprovalResolve = "exec.approval.resolve"
        case approvalResolve = "approval.resolve"
        case cronList = "cron.list"
    }

    private let endpointProvider: EndpointProvider
    private let admittedEndpointProvider: AdmittedEndpointProvider?
    private nonisolated let currentEndpointRevision: (@Sendable () -> UInt64)?
    private nonisolated let endpointObservation = ObservationRegistrar()
    struct SharedEndpointRecovery: Sendable {
        var mode: @Sendable () async -> AppState.ConnectionMode
        var activateLocal: @Sendable () async -> Void
        var fallbackToTailnet: @Sendable (URL) async -> EndpointSnapshot?
        var recoverRemoteTunnel: @Sendable (EndpointSnapshot) async throws -> Void

        static let live = Self(
            mode: { await MainActor.run { AppStateStore.shared.connectionMode } },
            activateLocal: { await MainActor.run {
                GatewayProcessManager.shared.setActive(true, source: .recovery)
            } },
            fallbackToTailnet: { await GatewayEndpointStore.shared.maybeFallbackToTailnet(from: $0) },
            recoverRemoteTunnel: { endpoint in
                guard let source = endpoint.sourceSelection else { throw CancellationError() }
                try await GatewayEndpointStore.shared.recoverRemoteControlTunnel(
                    expectedSource: source, failedRouteAuthority: endpoint.routeAuthority)
            })
    }

    private let sharedEndpointRecovery: SharedEndpointRecovery
    private let supportsSharedEndpointRecovery: Bool
    private let activationBindingKeyProvider: @Sendable () -> SymmetricKey?
    let includeDeviceIdentity: Bool
    private let sessionProvider: SessionProvider
    private let clientShutdown: @Sendable (GatewayChannelActor) async -> Void
    private let decoder = JSONDecoder()
    private var browserSessionExpiryTask: Task<Void, Never>?
    var sourceResources: (lease: ServerLease, revision: UInt64, loader: OpenClawChatSourceResources)?
    var sourceResourceRevision: UInt64 = 0
    var managedMediaTransfers: [UUID: Task<(Data, URLResponse), Error>] = [:]

    private struct ConfiguredConnection {
        let client: GatewayChannelActor
        var endpoint: EndpointSnapshot
        let tlsMetadataProvider: (any GatewayTLSRouteMetadataProviding)?
        let shutdownGeneration: UInt64
        let activationBindingKey: SymmetricKey?

        func matches(endpoint: EndpointSnapshot, shutdownGeneration: UInt64) -> Bool {
            self.endpoint.config.url == endpoint.config.url &&
                self.endpoint.config.token == endpoint.config.token &&
                self.endpoint.config.password == endpoint.config.password &&
                self.endpoint.browserSession == endpoint.browserSession &&
                GatewayTLSRoute.hasSameConnectionIdentity(self.endpoint.tls, endpoint.tls) &&
                self.endpoint.deviceAuthGatewayID == endpoint.deviceAuthGatewayID &&
                self.endpoint.routeAuthority == endpoint.routeAuthority &&
                self.endpoint.hasSameSourceSelection(as: endpoint) &&
                self.shutdownGeneration == shutdownGeneration
        }
    }

    private nonisolated let connectionPublication = LockIsolated<ConnectionPublication?>(nil)
    private var configuredConnection: ConfiguredConnection? {
        didSet { self.publishConnectedServerLease() }
    }

    private var highestEndpointRevision: UInt64?
    private var routeGeneration: UInt64 = 0
    /// Unbound operations capture this before their first suspension. Shutdown
    /// advances it so delayed config and retry work cannot recreate a route.
    private var shutdownGeneration: UInt64 = 0
    /// Callback work keeps the physical socket epoch that decoded it. Retiring
    /// that epoch prevents delayed pushes from entering a replacement socket.
    private(set) var socketGenerationState = GatewaySocketGenerationState()

    private struct Subscriber {
        /// Owned by the consumer's stream; releasing that stream ends the subscription.
        weak var queue: PushSubscriberQueue?
        let matches: @Sendable (EventFrame) -> Bool
        var coalescedCount = 0
        var lostCount = 0
    }

    private var subscribers: [UUID: Subscriber] = [:]
    #if DEBUG
    private var subscriberWaitersForTesting: [CheckedContinuation<Void, Never>] = []
    #endif
    var realtimeTalkSubscribers: [UInt64: [UUID: AsyncStream<PushDelivery>.Continuation]] = [:]
    var lastSnapshot: HelloOk? {
        didSet { self.publishConnectedServerLease() }
    }

    /// Whether the connected Gateway granted `scope` (admin grants all). A hello without a scope
    /// list predates scope reporting and is treated as granting it, as before.
    func grantsScope(_ scope: String) -> Bool {
        guard let scopes = self.lastSnapshot?.advertisedOperatorScopes() else { return true }
        return scopes.contains(scope) || scopes.contains("operator.admin")
    }

    nonisolated var connectedEndpointRevision: UInt64? {
        guard case let .connected(connection) = self.connectionPublication.value else { return nil }
        return connection.lease.endpointRevision
    }

    nonisolated var hasConnectedServer: Bool {
        guard case let .connected(connection) = self.connectionPublication.value else { return false }
        return self.serverLeaseMatchesCurrentState(connection.lease)
    }

    private func publishConnectedServerLease() {
        // Retirement clears authority before changing any other actor state.
        // Only a fully admitted handshake may replace that terminal publication.
        guard self.lastSnapshot != nil, let connection = self.configuredConnection,
              let socketGeneration = self.socketGenerationState.activeGeneration
        else { return }
        let endpoint = connection.endpoint
        let lease = ServerLease(
            route: Route(
                endpoint: endpoint,
                generation: self.routeGeneration,
                activationBindingKey: connection.activationBindingKey),
            socketGeneration: socketGeneration,
            endpointRevision: endpoint.revision,
            client: connection.client)
        let admitted = AdmittedConnection(lease: lease, mainSessionKey: self.cachedMainSessionKey())
        self.connectionPublication.withValue { $0 = .connected(admitted) }
    }

    var canvasPluginSurfaceURL: String?

    struct CanvasPluginSurfaceRefresh {
        let id: UUID
        let task: Task<GatewayCanvasHostRoute?, Never>
    }

    var canvasPluginSurfaceRefresh: CanvasPluginSurfaceRefresh?

    init(
        endpointProvider: EndpointProvider? = nil,
        admittedEndpointProvider: AdmittedEndpointProvider? = nil,
        currentEndpointRevision: (@Sendable () -> UInt64)? = nil,
        supportsSharedEndpointRecovery: Bool = true,
        sharedEndpointRecovery: SharedEndpointRecovery = .live,
        activationBindingKeyProvider: @escaping @Sendable () -> SymmetricKey? =
            GatewayConnection.defaultActivationBindingKey,
        sessionBox: WebSocketSessionBox? = nil,
        sessionProvider: SessionProvider? = nil,
        clientShutdown: @escaping @Sendable (GatewayChannelActor) async -> Void = { client in
            await client.shutdown()
        })
    {
        if let endpointProvider {
            self.endpointProvider = endpointProvider
            self.admittedEndpointProvider = admittedEndpointProvider
        } else {
            self.endpointProvider = GatewayConnection.defaultEndpointProvider
            self.admittedEndpointProvider = admittedEndpointProvider ?? GatewayConnection
                .defaultAdmittedEndpointProvider
        }
        self.currentEndpointRevision = currentEndpointRevision
        self.supportsSharedEndpointRecovery = supportsSharedEndpointRecovery
        self.sharedEndpointRecovery = sharedEndpointRecovery
        self.activationBindingKeyProvider = activationBindingKeyProvider
        self.includeDeviceIdentity = true
        self.sessionProvider = Self.resolveSessionProvider(
            sessionBox: sessionBox,
            sessionProvider: sessionProvider)
        self.clientShutdown = clientShutdown
    }

    #if DEBUG
    private static let testingActivationBindingKey = SymmetricKey(size: .bits256)

    init(
        configProvider: @escaping @Sendable () async throws -> Config,
        activationBindingKeyProvider: @escaping @Sendable () -> SymmetricKey? = {
            GatewayConnection.testingActivationBindingKey
        },
        sessionBox: WebSocketSessionBox? = nil,
        sessionProvider: SessionProvider? = nil,
        clientShutdown: @escaping @Sendable (GatewayChannelActor) async -> Void = { client in
            await client.shutdown()
        })
    {
        self.endpointProvider = {
            try await EndpointSnapshot(config: configProvider(), routeAuthority: nil)
        }
        self.admittedEndpointProvider = nil
        self.currentEndpointRevision = nil
        self.supportsSharedEndpointRecovery = false
        self.sharedEndpointRecovery = .live
        self.activationBindingKeyProvider = activationBindingKeyProvider
        // Mock WebSocket routes do not exercise device authentication and must not
        // depend on the process-global persisted identity store.
        self.includeDeviceIdentity = false
        self.sessionProvider = Self.resolveSessionProvider(
            sessionBox: sessionBox,
            sessionProvider: sessionProvider)
        self.clientShutdown = clientShutdown
    }

    init(
        testEndpointProvider: @escaping EndpointProvider,
        admittedEndpointProvider: AdmittedEndpointProvider? = nil,
        currentEndpointRevision: (@Sendable () -> UInt64)? = nil,
        sessionBox: WebSocketSessionBox? = nil)
    {
        self.endpointProvider = testEndpointProvider
        self.admittedEndpointProvider = admittedEndpointProvider
        self.currentEndpointRevision = currentEndpointRevision
        self.supportsSharedEndpointRecovery = false
        self.sharedEndpointRecovery = .live
        self.activationBindingKeyProvider = { GatewayConnection.testingActivationBindingKey }
        // Mock WebSocket routes do not exercise device authentication and must not
        // depend on the process-global persisted identity store.
        self.includeDeviceIdentity = false
        self.sessionProvider = Self.resolveSessionProvider(
            sessionBox: sessionBox,
            sessionProvider: nil)
        self.clientShutdown = { client in await client.shutdown() }
    }
    #endif

    private static func resolveSessionProvider(
        sessionBox: WebSocketSessionBox?,
        sessionProvider: SessionProvider?) -> SessionProvider
    {
        if let sessionProvider {
            return sessionProvider
        }
        if let sessionBox {
            return { _ in sessionBox }
        }
        return { route in
            route.map { WebSocketSessionBox(session: GatewayTLSPinningSession(params: $0.params)) }
        }
    }

    // MARK: - Low-level request

    func request(
        method: String,
        params: [String: AnyCodable]?,
        timeoutMs: Double? = nil,
        retryTransportFailures: Bool = true,
        retryRejectedConnection: Bool = false,
        preflightRoute: Route? = nil) async throws -> Data
    {
        try await self.request(
            method: method,
            params: params,
            timeoutMs: timeoutMs,
            retryTransportFailures: retryTransportFailures,
            retryRejectedConnection: retryRejectedConnection,
            preflight: preflightRoute.map {
                ReadOnlyPreflight(route: $0, source: self.configuredConnection?.endpoint.sourceSelection)
            },
            recoveredRoute: nil)
    }

    private nonisolated static func requireRecoverySelection(
        _ endpoint: EndpointSnapshot, matching original: EndpointSnapshot) throws
    {
        if original.sourceSelection?.mode == .remote || endpoint.sourceSelection?.mode == .remote {
            guard endpoint.hasSameSourceSelection(as: original) else { throw CancellationError() }
        }
        guard endpoint.config.token == original.config.token,
              endpoint.config.password == original.config.password,
              endpoint.deviceAuthGatewayID == original.deviceAuthGatewayID,
              endpoint.browserSession == original.browserSession else { throw CancellationError() }
    }

    private func completeRequest(
        _ data: Data,
        client: GatewayChannelActor,
        shutdownGeneration: UInt64,
        recoveredRoute: ((ReadOnlyPreflight) -> Void)?) -> Data
    {
        if let recoveredRoute,
           self.shutdownGeneration == shutdownGeneration,
           let connection = self.configuredConnection,
           connection.client === client
        {
            recoveredRoute(ReadOnlyPreflight(
                route: Route(
                    endpoint: connection.endpoint,
                    generation: self.routeGeneration,
                    activationBindingKey: connection.activationBindingKey),
                source: connection.endpoint.sourceSelection))
        }
        return data
    }

    private func request(
        method: String,
        params: [String: AnyCodable]?,
        timeoutMs: Double?,
        retryTransportFailures: Bool,
        retryRejectedConnection: Bool,
        preflight: ReadOnlyPreflight?,
        recoveredRoute: ((ReadOnlyPreflight) -> Void)?) async throws -> Data
    {
        let shutdownGeneration = shutdownGeneration
        let endpoint = try await currentEndpoint(ifSameSourceAs: preflight?.source)
        if let preflight {
            try self.requireCurrentPreflightRoute(
                preflight.route,
                endpoint: endpoint,
                shutdownGeneration: shutdownGeneration,
                admittedSource: preflight.source)
        }
        let cfg = endpoint.config
        let capturesLease = recoveredRoute != nil
        let client = try await configure(
            endpoint: endpoint,
            shutdownGeneration: shutdownGeneration)
        let route = Route(
            endpoint: endpoint,
            generation: self.routeGeneration,
            activationBindingKey: self.configuredConnection?.activationBindingKey)

        if retryRejectedConnection, await client.rejectedCredentialsAreFinal {
            try await client.connect()
            try self.requireCurrentShutdownGeneration(shutdownGeneration)
        }
        do {
            let data = try await client.request(method: method, params: params, timeoutMs: timeoutMs)
            return self.completeRequest(
                data,
                client: client,
                shutdownGeneration: shutdownGeneration,
                recoveredRoute: recoveredRoute)
        } catch {
            try Task.checkCancellation()
            if GatewayCompatibilityIssue(error: error) != nil { throw error }
            // Rejected credentials are not a transport failure: retries and local recovery would
            // resend them into the gateway's auth rate limit.
            if await client.rejectedCredentialsAreFinal { throw error }
            if let tlsError = error as? GatewayTLSValidationError,
               let replacement = try await self.renewLearnedPin(
                   after: tlsError.failure,
                   route: route,
                   shutdownGeneration: shutdownGeneration,
                   admittedSource: endpoint.sourceSelection)
            {
                // The typed handshake failure precedes dispatch. Retry it once;
                // never recursively discover a different endpoint or repair again.
                let data = try await replacement.request(method: method, params: params, timeoutMs: timeoutMs)
                return self.completeRequest(
                    data,
                    client: replacement,
                    shutdownGeneration: shutdownGeneration,
                    recoveredRoute: recoveredRoute)
            }
            if !retryTransportFailures || error is GatewayResponseError || error is GatewayDecodingError {
                throw error
            }
            try requireCurrentShutdownGeneration(shutdownGeneration)
            // Profile-bound windows own a fixed endpoint. Shared recovery reads global
            // connection-mode state and may legitimately retarget only the primary app route.
            guard self.supportsSharedEndpointRecovery else { throw error }

            // Auto-recover in local mode by spawning/attaching a gateway and retrying a few times.
            // Canvas interactions should "just work" even if the local gateway isn't running yet.
            let mode = await self.sharedEndpointRecovery.mode()
            try requireCurrentShutdownGeneration(shutdownGeneration)
            switch mode {
            case .local:
                await self.sharedEndpointRecovery.activateLocal()
                try requireCurrentShutdownGeneration(shutdownGeneration)

                let lastError: Error
                do {
                    let data = try await self.retryRequest(
                        after: error,
                        shutdownGeneration: shutdownGeneration)
                    {
                        try await client.request(method: method, params: params, timeoutMs: timeoutMs)
                    }
                    return self.completeRequest(
                        data,
                        client: client,
                        shutdownGeneration: shutdownGeneration,
                        recoveredRoute: recoveredRoute)
                } catch {
                    lastError = error
                }

                let nsError = lastError as NSError
                if nsError.domain == URLError.errorDomain,
                   let fallback = await self.sharedEndpointRecovery.fallbackToTailnet(cfg.url)
                {
                    if capturesLease { try Self.requireRecoverySelection(fallback, matching: endpoint) }
                    try acceptEndpointRevision(fallback.revision)
                    let fallbackClient = try await configure(
                        endpoint: fallback,
                        shutdownGeneration: shutdownGeneration)
                    let data = try await self.retryRequest(
                        after: lastError,
                        shutdownGeneration: shutdownGeneration)
                    {
                        try await fallbackClient.request(method: method, params: params, timeoutMs: timeoutMs)
                    }
                    return self.completeRequest(
                        data,
                        client: fallbackClient,
                        shutdownGeneration: shutdownGeneration,
                        recoveredRoute: recoveredRoute)
                }

                throw lastError
            case .remote:
                let nsError = error as NSError
                guard nsError.domain == URLError.errorDomain else { throw error }

                var lastError: Error = error
                do {
                    try await self.sharedEndpointRecovery.recoverRemoteTunnel(endpoint)
                    try requireCurrentShutdownGeneration(shutdownGeneration)
                } catch {
                    try requireCurrentShutdownGeneration(shutdownGeneration)
                    if error is CancellationError { throw error }
                    lastError = error
                }

                let response = try await self.retryRequest(
                    after: lastError,
                    shutdownGeneration: shutdownGeneration)
                {
                    let replacementEndpoint = try await self.currentEndpoint(ifSameSourceAs: endpoint.sourceSelection)
                    if capturesLease { try Self.requireRecoverySelection(replacementEndpoint, matching: endpoint) }
                    let client = try await self.configure(
                        endpoint: replacementEndpoint,
                        shutdownGeneration: shutdownGeneration)
                    let data = try await client.request(method: method, params: params, timeoutMs: timeoutMs)
                    return (data: data, client: client)
                }
                return self.completeRequest(
                    response.data,
                    client: response.client,
                    shutdownGeneration: shutdownGeneration,
                    recoveredRoute: recoveredRoute)
            case .unconfigured:
                throw error
            }
        }
    }

    /// A delayed TLS failure has no authority to repair credentials or a route that
    /// changed while the handshake was in flight. Returns the renewed route's client.
    private func renewLearnedPin(
        after failure: GatewayTLSValidationFailure,
        route: Route,
        shutdownGeneration: UInt64,
        admittedSource: GatewayEndpointStore.SourceSnapshot?) async throws -> GatewayChannelActor?
    {
        let current = try await self.currentEndpoint(ifSameSourceAs: admittedSource)
        try self.requireCurrentPreflightRoute(
            route,
            endpoint: current,
            shutdownGeneration: shutdownGeneration,
            admittedSource: admittedSource)
        guard GatewayTLSRepairCoordinator.repairOnCurrentExecutor(route: route.tls, url: route.url, failure: failure)
        else { return nil }
        let refreshed = try await self.currentEndpoint(ifSameSourceAs: admittedSource)
        try self.requireCurrentPreflightRoute(
            route,
            endpoint: refreshed,
            shutdownGeneration: shutdownGeneration,
            admittedSource: admittedSource)
        return try await self.configure(endpoint: refreshed, shutdownGeneration: shutdownGeneration)
    }

    /// Automatic reconnects have no request to retry: renew through the same owner
    /// checks, then reconnect only the replacement socket.
    private func renewLearnedPinAfterReconnectFailure(
        _ error: GatewayTLSValidationError,
        routeGeneration: UInt64) async
    {
        guard routeGeneration == self.routeGeneration, let connection = self.configuredConnection else { return }
        let route = Route(
            endpoint: connection.endpoint,
            generation: routeGeneration,
            activationBindingKey: connection.activationBindingKey)
        guard let replacement = try? await self.renewLearnedPin(
            after: error.failure,
            route: route,
            shutdownGeneration: connection.shutdownGeneration,
            admittedSource: connection.endpoint.sourceSelection)
        else { return }
        // Retiring the old channel cancels the task that reported this failure.
        Task { try? await replacement.connect() }
    }

    /// Read-only preflight retains the admitted source across transport retirement.
    /// Connected routes and mutations remain bound to their physical route.
    private func requireCurrentPreflightRoute(
        _ route: Route,
        endpoint: EndpointSnapshot,
        shutdownGeneration: UInt64,
        admittedSource: GatewayEndpointStore.SourceSnapshot?) throws
    {
        try self.requireCurrentShutdownGeneration(shutdownGeneration)
        try Task.checkCancellation()
        guard route.token == endpoint.config.token,
              route.password == endpoint.config.password,
              route.deviceAuthGatewayID == endpoint.deviceAuthGatewayID,
              route.browserSession == endpoint.browserSession,
              GatewayTLSRoute.hasSameTrustPolicy(route.tls, endpoint.tls)
        else { throw CancellationError() }
        if let admittedSource, let source = endpoint.sourceSelection {
            guard admittedSource.hasSameConnectionIdentity(as: source) else { throw CancellationError() }
            return
        }
        guard let configuredConnection,
              route.matches(config: endpoint.config),
              route.authority == endpoint.routeAuthority,
              route.matches(configuredConnection.endpoint),
              configuredConnection.endpoint.hasSameSourceSelection(as: endpoint),
              route.generation == self.routeGeneration else { throw CancellationError() }
    }

    private func retryRequest<T: Sendable>(
        after initialError: Error,
        shutdownGeneration: UInt64,
        operation: @Sendable () async throws -> T) async throws -> T
    {
        var lastError = initialError
        for delayMs in Self.requestRetryDelaysMs {
            try await Task.sleep(nanoseconds: UInt64(delayMs) * 1_000_000)
            try requireCurrentShutdownGeneration(shutdownGeneration)
            do {
                return try await operation()
            } catch {
                try requireCurrentShutdownGeneration(shutdownGeneration)
                if error is CancellationError { throw error }
                // Preserve the authoritative rejection before a later retry can
                // replace update guidance with an unrelated transport failure.
                if GatewayCompatibilityIssue(error: error) != nil { throw error }
                if await self.configuredClientRejectedCredentials() { throw error }
                lastError = error
            }
        }
        throw lastError
    }

    /// True while the configured channel holds a final token or password rejection. It clears
    /// when new credentials replace the channel or an explicit connect succeeds.
    func configuredClientRejectedCredentials() async -> Bool {
        guard let client = self.configuredConnection?.client else { return false }
        return await client.rejectedCredentialsAreFinal
    }

    /// Route-bound requests never reconfigure or retry on another endpoint.
    /// Durable outbox rows must remain owned by the gateway that created them.
    func request(
        method: String,
        params: [String: AnyCodable]?,
        timeoutMs: Double? = nil,
        ifCurrentRoute route: Route,
        distinguishPreDispatchRouteChange: Bool = false) async throws -> Data
    {
        let endpoint: EndpointSnapshot
        do {
            endpoint = try await currentEndpoint(ifCurrentRoute: route)
        } catch is CancellationError {
            if distinguishPreDispatchRouteChange, !Task.isCancelled {
                throw OpenClawChatTransportSendError.notDispatched
            }
            throw CancellationError()
        }
        guard self.routeMatchesCurrentState(route, endpoint: endpoint),
              let client = self.configuredConnection?.client
        else {
            if distinguishPreDispatchRouteChange {
                throw OpenClawChatTransportSendError.notDispatched
            }
            throw CancellationError()
        }
        let result: Result<Data, Error>
        do {
            result = try await .success(client.request(method: method, params: params, timeoutMs: timeoutMs))
        } catch {
            result = .failure(error)
        }
        // A late error has the same route authority as a late payload.
        // Revalidate before either outcome reaches a replacement owner.
        guard await self.isCurrentRoute(route), self.configuredConnection?.client === client else {
            throw CancellationError()
        }
        return try result.get()
    }

    /// Server-bound requests never reconfigure, reconnect, or cross onto a
    /// replacement socket at the same endpoint.
    func request(
        method: String,
        params: [String: AnyCodable]?,
        timeoutMs: Double? = nil,
        ifCurrentServerLease lease: ServerLease) async throws -> Data
    {
        guard await isCurrentServerLease(lease) else {
            throw OpenClawChatTransportSendError.notDispatched
        }
        // Untagged channel cancellation can follow a send. Only the guard above
        // proves this wrapper rejected the request before dispatch.
        let result: Result<Data, Error>
        do {
            result = try await .success(lease.client.request(
                method: method,
                params: params,
                timeoutMs: timeoutMs,
                ifCurrentConnectionGeneration: lease.socketGeneration))
        } catch {
            result = .failure(error)
        }
        // A late error has the same route authority as a late payload.
        // Revalidate before either outcome reaches a replacement owner.
        guard await self.isCurrentServerLease(lease) else {
            throw CancellationError()
        }
        return try result.get()
    }
}

extension GatewayConnection {
    enum WizardCancellationOutcome: Equatable {
        case cancelled
        case absent
        case unresolved
    }

    /// Cancel on the socket that created the wizard, or a replacement socket on
    /// the same route. Absence stays distinct so callers can reconcile a commit.
    @discardableResult
    func cancelWizardSession(
        _ sessionID: String,
        on lease: ServerLease) async -> WizardCancellationOutcome
    {
        let initial = await sendWizardCancellation(sessionID, on: lease)
        if initial != .unresolved {
            return initial
        }
        guard let replacement = try? await acquireServerLease(
            ifSameRouteAs: lease,
            timeoutMs: 5000)
        else { return .unresolved }
        return await self.sendWizardCancellation(sessionID, on: replacement)
    }

    private func sendWizardCancellation(
        _ sessionID: String,
        on lease: ServerLease) async -> WizardCancellationOutcome
    {
        do {
            let data = try await lease.client.request(
                method: "wizard.cancel",
                params: ["sessionId": AnyCodable(sessionID)],
                timeoutMs: 10000,
                ifCurrentConnectionGeneration: lease.socketGeneration)
            let status = try decoder.decode(WizardCancellationStatus.self, from: data)
            return switch status.status {
            case "cancelled": .cancelled
            case "running": .unresolved
            default: .absent
            }
        } catch {
            return Self.wizardCancellationOutcome(after: error)
        }
    }

    static func wizardCancellationOutcome(after error: Error) -> WizardCancellationOutcome {
        guard let response = error as? GatewayResponseError else { return .unresolved }
        let sessionIsAbsent = response.method == "wizard.cancel" &&
            response.code == "INVALID_REQUEST" &&
            response.message == "wizard not found"
        return sessionIsAbsent ? .absent : .unresolved
    }

    private struct WizardCancellationStatus: Decodable {
        let status: String
    }

    func requestRaw(
        method: Method,
        params: [String: AnyCodable]? = nil,
        timeoutMs: Double? = nil) async throws -> Data
    {
        try await self.request(method: method.rawValue, params: params, timeoutMs: timeoutMs)
    }

    func requestDecoded<T: Decodable>(
        method: Method,
        params: [String: AnyCodable]? = nil,
        timeoutMs: Double? = nil,
        ifCurrentRoute route: Route? = nil) async throws -> T
    {
        let data: Data
        if let route {
            data = try await self.request(
                method: method.rawValue,
                params: params,
                timeoutMs: timeoutMs,
                ifCurrentRoute: route,
                distinguishPreDispatchRouteChange: true)
            guard await self.isCurrentRoute(route) else {
                throw GatewayRouteChangedAfterDispatchError(method: method.rawValue)
            }
        } else {
            data = try await self.requestRaw(method: method, params: params, timeoutMs: timeoutMs)
        }
        do {
            return try self.decoder.decode(T.self, from: data)
        } catch {
            throw GatewayDecodingError(method: method.rawValue, message: error.localizedDescription)
        }
    }

    func requestVoid(
        method: Method,
        params: [String: AnyCodable]? = nil,
        timeoutMs: Double? = nil) async throws
    {
        _ = try await self.requestRaw(method: method, params: params, timeoutMs: timeoutMs)
    }

    /// Ensure the underlying socket is configured (and replaced if config changed).
    func refresh() async throws {
        let shutdownGeneration = shutdownGeneration
        let endpoint = try await currentEndpoint()
        _ = try await self.configure(
            endpoint: endpoint,
            shutdownGeneration: shutdownGeneration)
    }

    func captureRoute() async -> Route? {
        try? await self.captureRequiredRoute()
    }

    func captureRequiredRoute() async throws -> Route {
        try await self.captureReadOnlyPreflight().route
    }

    func captureReadOnlyPreflight() async throws -> ReadOnlyPreflight {
        let shutdownGeneration = shutdownGeneration
        let endpoint = try await currentEndpoint()
        _ = try await self.configure(
            endpoint: endpoint,
            shutdownGeneration: shutdownGeneration)
        return ReadOnlyPreflight(
            route: Route(
                endpoint: endpoint,
                generation: self.routeGeneration,
                activationBindingKey: self.configuredConnection?.activationBindingKey),
            source: endpoint.sourceSelection)
    }

    /// Connect and bind subsequent work to the hello snapshot's physical
    /// socket. The read-only health preflight intentionally uses the ordinary
    /// recovery path so a fresh local Gateway can start and a remote tunnel can
    /// recover before onboarding freezes the successful physical connection.
    func acquireServerLease(retryRejectedConnection: Bool = false) async throws -> ServerLease {
        try await self.acquireServerLease(
            timeoutMs: 15000,
            retryTransportFailures: true,
            retryRejectedConnection: retryRejectedConnection)
    }

    /// Captures the currently connected physical socket without probing or
    /// reconnecting. Queued mutations use this so waiting cannot retarget them.
    func captureServerLease() async -> ServerLease? {
        guard let route = await self.captureRoute(),
              let client = self.configuredConnection?.client,
              let socketGeneration = self.socketGenerationState.activeGeneration
        else { return nil }
        let lease = ServerLease(
            route: route,
            socketGeneration: socketGeneration,
            endpointRevision: self.configuredConnection?.endpoint.revision,
            client: client)
        guard await self.isCurrentServerLease(lease) else { return nil }
        return lease
    }

    private func leaseAcquisitionFailure(
        client: GatewayChannelActor,
        endpoint: EndpointSnapshot,
        routeGeneration: UInt64,
        shutdownGeneration: UInt64) async -> Error
    {
        let failure = await client.disconnectionError()
        guard !Task.isCancelled,
              self.routeGeneration == routeGeneration,
              self.shutdownGeneration == shutdownGeneration,
              let current = try? await self.currentEndpoint(ifSameSourceAs: endpoint.sourceSelection),
              self.routeGeneration == routeGeneration,
              self.shutdownGeneration == shutdownGeneration,
              self.configuredClient(endpoint: current, shutdownGeneration: shutdownGeneration) === client,
              self.configuredConnection?.matches(endpoint: endpoint, shutdownGeneration: shutdownGeneration) == true,
              let failure else { return OpenClawChatTransportSendError.notDispatched }
        return failure
    }

    func acquireServerLease(
        timeoutMs: Double,
        retryTransportFailures: Bool,
        retryRejectedConnection: Bool = false,
        preflight: ReadOnlyPreflight? = nil) async throws -> ServerLease
    {
        let shutdownGeneration = self.shutdownGeneration
        let admitted: ReadOnlyPreflight = if let preflight {
            preflight
        } else {
            try await self.captureReadOnlyPreflight()
        }
        var expected = admitted
        _ = try await self.request(
            method: Method.health.rawValue,
            params: nil,
            timeoutMs: timeoutMs,
            retryTransportFailures: retryTransportFailures,
            retryRejectedConnection: retryRejectedConnection,
            preflight: admitted,
            recoveredRoute: { recovered in
                guard recovered.route.token == expected.route.token,
                      recovered.route.password == expected.route.password,
                      recovered.route.deviceAuthGatewayID == expected.route.deviceAuthGatewayID,
                      recovered.route.browserSession == expected.route.browserSession else { return }
                expected = recovered
            })
        try self.requireCurrentShutdownGeneration(shutdownGeneration)
        let endpoint = try await currentEndpoint(ifSameSourceAs: expected.source)
        guard self.routeMatchesCurrentState(expected.route, endpoint: endpoint),
              let client = configuredClient(
                  endpoint: endpoint,
                  shutdownGeneration: shutdownGeneration)
        else {
            throw OpenClawChatTransportSendError.notDispatched
        }
        let generation = self.routeGeneration
        guard let socketGeneration = await client.currentConnectionGeneration() else {
            throw await self.leaseAcquisitionFailure(
                client: client,
                endpoint: endpoint,
                routeGeneration: generation,
                shutdownGeneration: shutdownGeneration)
        }
        guard let authBinding = await client.authBinding(
            ifCurrentConnectionGeneration: socketGeneration)
        else {
            throw await self.leaseAcquisitionFailure(
                client: client,
                endpoint: endpoint,
                routeGeneration: generation,
                shutdownGeneration: shutdownGeneration)
        }
        let lease = ServerLease(
            route: Route(
                endpoint: endpoint,
                generation: routeGeneration,
                activationBindingKey: self.configuredConnection?.activationBindingKey,
                authBinding: authBinding),
            socketGeneration: socketGeneration,
            endpointRevision: endpoint.revision,
            client: client)
        guard await self.isCurrentServerLease(lease) else {
            throw await self.leaseAcquisitionFailure(
                client: client,
                endpoint: endpoint,
                routeGeneration: generation,
                shutdownGeneration: shutdownGeneration)
        }
        return lease
    }

    /// Reconnect one physical socket without crossing the route that owned the
    /// original request. Endpoint or credential changes must start fresh work.
    func acquireServerLease(
        ifSameRouteAs previous: ServerLease,
        timeoutMs: Double) async throws -> ServerLease
    {
        guard await self.isCurrentRoute(previous.route) else {
            throw OpenClawChatTransportSendError.notDispatched
        }
        // Restart reconciliation owns its overall deadline. One short, non-retrying
        // health request keeps a failed attempt from consuming the whole budget.
        let replacement = try await acquireServerLease(
            timeoutMs: timeoutMs,
            retryTransportFailures: false)
        guard replacement.route.generation == previous.route.generation,
              replacement.route.url == previous.route.url,
              replacement.route.token == previous.route.token,
              replacement.route.password == previous.route.password,
              replacement.route.browserSession == previous.route.browserSession,
              GatewayTLSRoute.hasSameConnectionIdentity(replacement.route.tls, previous.route.tls),
              replacement.route.deviceAuthGatewayID == previous.route.deviceAuthGatewayID
        else {
            throw OpenClawChatTransportSendError.notDispatched
        }
        return replacement
    }

    func isCurrentRoute(_ route: Route) async -> Bool {
        guard let endpoint = try? await currentEndpoint(ifCurrentRoute: route) else { return false }
        return self.routeMatchesCurrentState(route, endpoint: endpoint)
    }

    func supportsServerCapability(
        _ capability: GatewayServerCapability,
        ifCurrentRoute route: Route) async -> Bool?
    {
        guard let endpoint = try? await currentEndpoint(ifCurrentRoute: route) else { return nil }
        guard self.routeMatchesCurrentState(route, endpoint: endpoint),
              let snapshot = lastSnapshot
        else { return nil }
        return snapshot.supportsServerCapability(capability)
    }

    func supportsServerCapability(
        _ capability: GatewayServerCapability,
        ifCurrentServerLease lease: ServerLease) async -> Bool?
    {
        guard await self.isCurrentServerLease(lease),
              self.serverLeaseMatchesCurrentState(lease),
              let snapshot = lastSnapshot
        else { return nil }
        return snapshot.supportsServerCapability(capability)
    }

    func supportsServerMethod(
        _ method: String,
        ifCurrentServerLease lease: ServerLease) async -> Bool?
    {
        guard await self.isCurrentServerLease(lease),
              self.serverLeaseMatchesCurrentState(lease),
              let snapshot = lastSnapshot
        else { return nil }
        return snapshot.advertisedServerMethods()?.contains(method)
    }

    func isCurrentServerLease(_ lease: ServerLease) async -> Bool {
        guard self.serverLeaseMatchesCurrentState(lease),
              let source = self.configuredConnection?.endpoint,
              let endpoint = try? await currentEndpoint(ifSameSourceAs: source.sourceSelection),
              serverLeaseMatchesCurrentState(lease),
              lease.route.matches(endpoint),
              await lease.client.currentConnectionGeneration() == lease.socketGeneration,
              serverLeaseMatchesCurrentState(lease)
        else { return false }
        return true
    }

    func activationOwnershipFingerprint(
        ifCurrentServerLease lease: ServerLease) async -> String?
    {
        guard await self.isCurrentServerLease(lease) else { return nil }
        return lease.route.activationOwnershipFingerprint
    }

    nonisolated var selectedEndpointRevision: UInt64? {
        self.endpointObservation.access(self, keyPath: \.selectedEndpointRevision)
        return self.currentEndpointRevision?()
    }

    nonisolated func serverLeaseMatchesCurrentState(_ lease: ServerLease) -> Bool {
        self.publicationIsCurrent(lease, connected: true)
    }

    /// Durable intents survive socket reconnects, but not configured-client retirement.
    /// Reads and ephemeral approvals still require the exact connected server lease.
    nonisolated func serverLeaseMatchesCurrentRoute(_ lease: ServerLease) -> Bool {
        guard lease.route.browserSession.map({ $0.expiresAt > Date() }) ?? true else { return false }
        let current: ServerLease
        switch self.connectionPublication.value {
        case let .connected(connection): current = connection.lease
        case let .disconnected(disconnected): current = disconnected
        case .retired, nil: return false
        }
        guard current.client === lease.client, current.route.generation == lease.route.generation else { return false }
        return self.selectedEndpointRevision.map { $0 == current.endpointRevision } ?? true
    }

    private nonisolated func publicationIsCurrent(_ lease: ServerLease, connected: Bool) -> Bool {
        guard lease.route.browserSession.map({ $0.expiresAt > Date() }) ?? true else { return false }
        let current: ServerLease? = switch (self.connectionPublication.value, connected) {
        case let (.connected(connection), true): connection.lease
        case let (.disconnected(lease), false), let (.retired(lease), false): lease
        default: nil
        }
        guard current == lease else { return false }
        return self.selectedEndpointRevision.map { $0 == lease.endpointRevision } ?? true
    }

    private func routeMatchesCurrentState(_ route: Route, endpoint: EndpointSnapshot) -> Bool {
        guard let configuredConnection else { return false }
        return route.matches(endpoint) && route.generation == self.routeGeneration &&
            route.matches(configuredConnection.endpoint)
    }

    func sessionRoutingIdentity(
        ifCurrentRoute route: Route) async throws -> OpenClawChatSessionRoutingIdentity
    {
        let data = try await request(
            OpenClawChatGatewayRequests.agentsList(),
            ifCurrentRoute: route)
        return try OpenClawChatGatewayPayloadCodec.decodeSessionRoutingIdentity(data)
    }

    func configuredGatewayURL() -> URL? {
        self.configuredConnection?.endpoint.config.url
    }

    func configuredTLSFingerprintSHA256() -> String? {
        self.configuredConnection?.tlsMetadataProvider?.effectiveTLSFingerprintSHA256
    }

    func authSource() async -> GatewayAuthSource? {
        guard let connection = self.configuredConnection else { return nil }
        return await connection.client.authSource()
    }

    func clearConnectFailureBackoff() async {
        await self.configuredConnection?.client.clearConnectFailureBackoff()
    }

    func shutdown(ifCurrent: @Sendable () -> Bool = { true }) async {
        // Revalidate at the socket owner, after the actor hop: a superseded
        // credential save must not disconnect a newer same-account renewal.
        guard ifCurrent() else { return }
        let client = self.retireConfiguredConnection(disconnection: .disconnected(nil))
        self.shutdownGeneration &+= 1
        if let client {
            await self.clientShutdown(client)
        }
    }

    private func configure(
        endpoint: EndpointSnapshot,
        shutdownGeneration: UInt64) async throws -> GatewayChannelActor
    {
        try self.requireCurrentShutdownGeneration(shutdownGeneration)
        let operatorSession: WebSocketSessionBox?
        switch endpoint.openClawIDTransport {
        case let .browser(tunnel):
            throw BrowserOnly(tunnel: tunnel, revision: endpoint.revision)
        case let .native(session): operatorSession = session
        case nil: operatorSession = nil
        }
        let config = endpoint.config
        let browserSession = endpoint.browserSession
        try browserSession?.validate(for: config.url)
        if let client = configuredClient(
            endpoint: endpoint,
            shutdownGeneration: shutdownGeneration)
        {
            return client
        }
        let previousClient = self.retireConfiguredConnection()
        let configuredRouteGeneration = self.routeGeneration
        if let previousClient {
            await self.clientShutdown(previousClient)
        }
        try self.requireCurrentShutdownGeneration(shutdownGeneration)
        if self.routeGeneration != configuredRouteGeneration {
            if let client = configuredClient(
                endpoint: endpoint,
                shutdownGeneration: shutdownGeneration)
            {
                return client
            }
            throw CancellationError()
        }
        let activationBindingKey = self.activationBindingKeyProvider()
        let sessionBox = operatorSession ??
            self.sessionProvider(browserSession == nil ? endpoint.tls : nil) ?? browserSession.map { _ in
                WebSocketSessionBox(session: GatewayTLSPinningSession(
                    params: GatewayTLSParams(
                        required: true, expectedFingerprint: nil, allowTOFU: false, storeKey: nil),
                    allowsRedirects: false,
                    allowsStoredCredentials: false))
            }
        let client = GatewayChannelActor(
            url: config.url,
            token: browserSession == nil ? config.token : nil,
            password: browserSession == nil ? config.password : nil,
            authBindingKey: activationBindingKey,
            session: sessionBox,
            connectSnapshotAdmissionHandler: { [weak self] snapshot, socketGeneration in
                await self?.admitConnectSnapshot(
                    snapshot,
                    routeGeneration: configuredRouteGeneration,
                    socketGeneration: socketGeneration)
            },
            pushHandler: { [weak self] push, socketGeneration in
                await self?.handle(
                    push: push,
                    routeGeneration: configuredRouteGeneration,
                    socketGeneration: socketGeneration)
            },
            connectOptions: GatewayConnectOptions(
                role: "operator",
                scopes: GatewayChannelActor.defaultOperatorConnectScopes,
                caps: Self.operatorClientCaps,
                commands: [],
                permissions: [:],
                clientId: "openclaw-macos",
                clientMode: "ui",
                clientDisplayName: InstanceIdentity.displayName,
                includeDeviceIdentity: self.includeDeviceIdentity,
                allowStoredDeviceAuth: browserSession == nil && endpoint.deviceAuthGatewayID != nil,
                deviceAuthGatewayID: browserSession == nil ? endpoint.deviceAuthGatewayID : nil),
            disconnectHandler: { [weak self] reason, socketGeneration in
                await self?.handleDisconnect(
                    routeGeneration: configuredRouteGeneration,
                    socketGeneration: socketGeneration,
                    reason: reason)
            },
            extraHeadersProvider: browserSession.map { session in
                { @Sendable in (try? session.headers(for: config.url)) ?? [:] }
            },
            reconnectTLSFailureHandler: { [weak self] error in
                await self?.renewLearnedPinAfterReconnectFailure(error, routeGeneration: configuredRouteGeneration)
            })
        self.configuredConnection = ConfiguredConnection(
            client: client,
            endpoint: endpoint,
            tlsMetadataProvider: sessionBox?.session as? GatewayTLSRouteMetadataProviding,
            shutdownGeneration: shutdownGeneration,
            activationBindingKey: activationBindingKey)
        if let browserSession {
            self.browserSessionExpiryTask = Task { [weak self] in
                do {
                    try await Task.sleep(for: .seconds(max(0, browserSession.expiresAt.timeIntervalSinceNow)))
                    await self?.expireBrowserSession(routeGeneration: configuredRouteGeneration)
                } catch {}
            }
        }
        return client
    }

    private func expireBrowserSession(routeGeneration: UInt64) async {
        guard self.routeGeneration == routeGeneration,
              self.configuredConnection?.endpoint.browserSession != nil else { return }
        let reason = GatewayBrowserSessionError.expired.localizedDescription
        if let client = self.retireConfiguredConnection(disconnection: .disconnected(reason)) {
            await self.clientShutdown(client)
        }
    }

    private func configuredClient(
        endpoint: EndpointSnapshot,
        shutdownGeneration: UInt64) -> GatewayChannelActor?
    {
        guard let connection = self.configuredConnection,
              connection.matches(
                  endpoint: endpoint,
                  shutdownGeneration: shutdownGeneration)
        else { return nil }
        // Equivalent routes can acquire a new endpoint revision without reconnecting.
        // An older waiter must not roll the recorded connection owner backward.
        if endpoint.revision == self.highestEndpointRevision {
            self.configuredConnection?.endpoint = endpoint
        }
        return connection.client
    }

    /// Invalidate every route-owned fact before shutdown can suspend; otherwise
    /// reentrant work could continue on a client whose replacement is in flight.
    private func retireConfiguredConnection(disconnection: PushDelivery.Event? = nil) -> GatewayChannelActor? {
        self.browserSessionExpiryTask?.cancel()
        self.browserSessionExpiryTask = nil
        self.retirePublication(disconnection: disconnection, retiresRoute: true)
        self.routeGeneration &+= 1
        self.finishRealtimeTalkSubscribers()
        self.socketGenerationState = GatewaySocketGenerationState()
        self.lastSnapshot = nil
        self.resetCanvasPluginSurfaceState()
        let client = self.configuredConnection?.client
        self.configuredConnection = nil
        return client
    }

    private func requireCurrentShutdownGeneration(_ shutdownGeneration: UInt64) throws {
        guard self.shutdownGeneration == shutdownGeneration else {
            throw CancellationError()
        }
    }

    private func handle(
        push: GatewayPush,
        routeGeneration: UInt64,
        socketGeneration: UInt64)
    {
        guard routeGeneration == self.routeGeneration,
              self.socketGenerationState.admit(socketGeneration)
        else { return }
        broadcast(push)
    }

    /// Short connect-path admission only. Subscriber delivery stays on the
    /// ordinary push task so connect never waits on downstream UI work.
    private func admitConnectSnapshot(
        _ snapshot: HelloOk,
        routeGeneration: UInt64,
        socketGeneration: UInt64)
    {
        guard routeGeneration == self.routeGeneration,
              self.socketGenerationState.admit(socketGeneration)
        else { return }
        self.lastSnapshot = snapshot
        self.installCanvasPluginSurfaceURL(from: snapshot)
    }

    private func handleDisconnect(
        routeGeneration: UInt64,
        socketGeneration: UInt64,
        reason: String = "gateway disconnected")
    {
        guard routeGeneration == self.routeGeneration,
              retireSocketGeneration(socketGeneration, reason: reason)
        else { return }
        self.finishRealtimeTalkSubscribers(socketGeneration: socketGeneration)
        self.lastSnapshot = nil
        self.resetCanvasPluginSurfaceState()
    }
}

extension GatewayConnection {
    private func retireSocketGeneration(_ socketGeneration: UInt64, reason: String) -> Bool {
        guard self.socketGenerationState.accepts(socketGeneration) else { return false }
        self.retirePublication(disconnection: .disconnected(reason), retiresRoute: false)
        return self.socketGenerationState.retire(socketGeneration)
    }

    #if DEBUG
    func _test_routeGeneration() -> UInt64 {
        self.routeGeneration
    }

    func _test_configuredURL() -> URL? {
        self.configuredConnection?.endpoint.config.url
    }

    func _test_waitForSubscriber() async {
        guard self.subscribers.isEmpty else { return }
        await withCheckedContinuation { continuation in
            self.subscriberWaitersForTesting.append(continuation)
        }
    }

    @discardableResult
    func _test_handlePush(
        _ push: GatewayPush,
        routeGeneration: UInt64? = nil,
        socketGeneration: UInt64) -> [Int]
    {
        self.handle(
            push: push,
            routeGeneration: routeGeneration ?? self.routeGeneration,
            socketGeneration: socketGeneration)
        return self.subscribers.values.map(\.lostCount).sorted()
    }

    func _test_handleDisconnect(
        routeGeneration: UInt64? = nil,
        socketGeneration: UInt64)
    {
        self.handleDisconnect(
            routeGeneration: routeGeneration ?? self.routeGeneration,
            socketGeneration: socketGeneration)
    }
    #endif

    private static func defaultEndpointProvider() async throws -> EndpointSnapshot {
        try await GatewayEndpointStore.shared.requireEndpoint()
    }

    func adoptSelectedEndpoint() async throws {
        while true {
            let revision = self.currentEndpointRevision?()
            try self.acceptEndpointRevision(revision)
            guard let revision, let connection = self.configuredConnection,
                  connection.endpoint.revision != revision else { return }
            // Retire before shutdown suspends, including selections that never become ready.
            if let client = self.retireConfiguredConnection() { await self.clientShutdown(client) }
            // A newer selection or configured client may have arrived during shutdown.
        }
    }

    private static func defaultAdmittedEndpointProvider(
        _ source: GatewayEndpointStore.SourceSnapshot) async throws -> EndpointSnapshot
    {
        try await GatewayEndpointStore.shared.requireEndpoint(ifSameSourceAs: source)
    }

    private func currentEndpoint(ifCurrentRoute route: Route) async throws -> EndpointSnapshot {
        guard let original = self.configuredConnection?.endpoint,
              self.routeMatchesCurrentState(route, endpoint: original) else { throw CancellationError() }
        return try await self.currentEndpoint(ifSameSourceAs: original.sourceSelection)
    }

    private func currentEndpoint(
        ifSameSourceAs source: GatewayEndpointStore.SourceSnapshot? = nil) async throws -> EndpointSnapshot
    {
        try await self.adoptSelectedEndpoint()
        let endpoint: EndpointSnapshot
        do {
            if let source {
                guard let admittedEndpointProvider = self.admittedEndpointProvider else { throw CancellationError() }
                endpoint = try await admittedEndpointProvider(source)
            } else {
                endpoint = try await self.endpointProvider()
            }
        } catch {
            try await self.adoptSelectedEndpoint()
            throw error
        }
        try await self.adoptSelectedEndpoint()
        try self.acceptEndpointRevision(endpoint.revision)
        try endpoint.browserSession?.validate(for: endpoint.config.url)
        return endpoint
    }

    private func acceptEndpointRevision(_ revision: UInt64?) throws {
        guard let revision else { return }
        if let highestEndpointRevision, revision < highestEndpointRevision {
            throw CancellationError()
        }
        if highestEndpointRevision.map({ revision > $0 }) ?? true {
            // Cached UI reads use the live revision; admission also invalidates
            // observers when the old source never produced a physical lease.
            self.endpointObservation.withMutation(of: self, keyPath: \.selectedEndpointRevision) {
                self.highestEndpointRevision = revision
            }
        }
    }
}

// MARK: - Snapshot cache and subscriptions

extension GatewayConnection {
    func controlUiAuthBinding(ifCurrentServerLease lease: ServerLease) async throws -> GatewayAuthBinding {
        guard await self.isCurrentServerLease(lease),
              let binding = await lease.client.authBinding(ifCurrentConnectionGeneration: lease.socketGeneration),
              await self.isCurrentServerLease(lease)
        else { throw CancellationError() }
        return binding
    }

    func sourceResourceBearer(ifCurrentServerLease lease: ServerLease) async throws -> String? {
        guard await self.isCurrentServerLease(lease) else { throw CancellationError() }
        let bearer = await lease.client.httpResourceBearer(ifCurrentConnectionGeneration: lease.socketGeneration)
        guard await self.isCurrentServerLease(lease) else { throw CancellationError() }
        return bearer
    }

    func controlUiAutoAuthToken(config: Config) async -> String? {
        guard self.hasConnectedServer,
              let original = self.configuredConnection?.endpoint,
              original.config.url == config.url,
              original.config.token == config.token,
              original.config.password == config.password,
              let endpoint = try? await currentEndpoint(ifSameSourceAs: original.sourceSelection),
              endpoint.browserSession == nil,
              endpoint.config.url == config.url,
              endpoint.config.token == config.token,
              endpoint.config.password == config.password,
              let client = self.configuredConnection?.client,
              let socketGeneration = self.socketGenerationState.activeGeneration,
              controlUiRouteIsLive(
                  endpoint: endpoint,
                  client: client,
                  socketGeneration: socketGeneration),
              await client.currentConnectionGeneration() == socketGeneration,
              controlUiRouteIsLive(
                  endpoint: endpoint,
                  client: client,
                  socketGeneration: socketGeneration),
              let authBinding = await client.authBinding(
                  ifCurrentConnectionGeneration: socketGeneration),
              controlUiRouteIsLive(
                  endpoint: endpoint,
                  client: client,
                  socketGeneration: socketGeneration)
        else { return nil }

        switch authBinding.source {
        case .sharedToken:
            return config.token?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
        case .deviceToken:
            guard let gatewayID = configuredConnection?.endpoint.deviceAuthGatewayID?
                .trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
            else { return nil }
            if let deviceToken = lastSnapshot?.auth["deviceToken"]?.value as? String,
               let token = deviceToken.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
            {
                return token
            }
            guard let identity = DeviceIdentityStore.loadOrCreatePersisted() else { return nil }
            return DeviceAuthStore.loadToken(
                deviceId: identity.deviceId,
                role: "operator",
                gatewayID: gatewayID)?.token
                .trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
        case .bootstrapToken, .password, .none:
            return nil
        }
    }

    private func controlUiRouteIsLive(
        endpoint: EndpointSnapshot,
        client: GatewayChannelActor,
        socketGeneration: UInt64) -> Bool
    {
        self.configuredConnection?.matches(
            endpoint: endpoint,
            shutdownGeneration: self.shutdownGeneration) == true &&
            self.configuredConnection?.client === client &&
            self.socketGenerationState.activeGeneration == socketGeneration &&
            self.lastSnapshot != nil
    }

    private func sessionDefaultString(_ defaults: [String: OpenClawProtocol.AnyCodable]?, key: String) -> String {
        let raw = defaults?[key]?.value as? String
        return (raw ?? "").trimmingCharacters(in: CharacterSet.whitespacesAndNewlines)
    }

    func cachedMainSessionKey() -> String? {
        guard let snapshot = lastSnapshot else { return nil }
        let trimmed = self.sessionDefaultString(snapshot.snapshot.sessiondefaults, key: "mainSessionKey")
        return trimmed.isEmpty ? nil : trimmed
    }

    func cachedGatewayVersion() -> String? {
        (self.lastSnapshot?.server["version"]?.value as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
    }

    func connectionSummary() -> (connected: Bool, gatewayVersion: String?) {
        guard case .connected = self.connectionPublication.value else { return (false, nil) }
        return (true, self.cachedGatewayVersion())
    }

    func currentAttachmentLimits() -> GatewayAttachmentLimits? {
        // Staging reads the admitted hello; endpoint recovery must not delay local file preparation.
        guard case let .connected(connection) = self.connectionPublication.value,
              self.serverLeaseMatchesCurrentState(connection.lease)
        else { return nil }
        return self.lastSnapshot?.advertisedAttachmentLimits()
    }

    func cachedGatewayVersion(ifCurrentServerLease lease: ServerLease) async -> String? {
        guard await self.isCurrentServerLease(lease) else { return nil }
        return self.cachedGatewayVersion()
    }

    func subscribe(
        bufferingNewest: Int = 100,
        matching: @escaping @Sendable (EventFrame) -> Bool = { _ in true }) -> AsyncStream<PushDelivery>
    {
        let id = UUID()
        let connection = self
        let queue = PushSubscriberQueue(capacity: bufferingNewest) {
            Task { await connection.removeSubscriber(id) }
        }
        self.subscribers[id] = Subscriber(queue: queue, matches: matching)
        if let snapshot = self.lastSnapshot, let delivery = self.makePushDelivery(.snapshot(snapshot)) {
            self.yield(delivery, to: id)
        }
        #if DEBUG
        let waiters = self.subscriberWaitersForTesting
        self.subscriberWaitersForTesting.removeAll()
        for waiter in waiters {
            waiter.resume()
        }
        #endif
        return AsyncStream(unfolding: { await queue.next() }, onCancel: { queue.finish() })
    }

    private func removeSubscriber(_ id: UUID) {
        guard let subscriber = self.subscribers.removeValue(forKey: id),
              subscriber.coalescedCount > 0 || subscriber.lostCount > 0 else { return }
        // At most two content-free records per subscriber: first loss and lifetime totals.
        gatewayConnectionLogger.warning(
            """
            push subscriber ended; coalesced=\(subscriber.coalescedCount, privacy: .public) \
            lost=\(subscriber.lostCount, privacy: .public)
            """)
    }

    private func yield(_ delivery: PushDelivery, to id: UUID) {
        guard let queue = self.subscribers[id]?.queue else {
            self.removeSubscriber(id)
            return
        }
        let outcome = queue.push(delivery)
        // Accepted: while disconnected nothing can be refetched; the next hello resets the consumer.
        if outcome.lost != nil, let gap = self.makePushDelivery(.seqGap(expected: 0, received: 0)) {
            queue.recover(with: gap)
        }
        guard !outcome.terminated else {
            self.removeSubscriber(id)
            return
        }
        guard outcome.coalesced > 0 || outcome.lostCount > 0, var subscriber = self.subscribers[id] else { return }
        subscriber.coalescedCount &+= outcome.coalesced
        subscriber.lostCount &+= outcome.lostCount
        if let lost = outcome.lost, subscriber.lostCount == outcome.lostCount {
            let kind = switch lost.event {
            case .disconnected: "disconnect"
            case .push(.snapshot): "hello"
            case .push(.seqGap): "sequence gap"
            case .push(.event) where lost.latestWinsEventName != nil: "latest-wins event"
            case .push(.event): "event"
            }
            gatewayConnectionLogger.warning(
                "push subscriber overflow lost a \(kind, privacy: .public); consumer resyncs, further losses counted")
        }
        self.subscribers[id] = subscriber
    }

    func makePushDelivery(_ push: GatewayPush) -> PushDelivery? {
        guard case let .connected(connection) = self.connectionPublication.value else { return nil }
        let lease = connection.lease
        let terminal = push.isTerminalChatEvent
        return PushDelivery(
            event: .push(push),
            serverLease: lease,
            mainSessionKey: connection.mainSessionKey,
            currentOwner: { [weak self] in
                // Accepted outcomes outlive socket recovery, but never their configured route.
                if terminal {
                    return self?.serverLeaseMatchesCurrentRoute(lease) == true
                }
                return self?.serverLeaseMatchesCurrentState(lease) == true
            })
    }

    private func retirePublication(disconnection: PushDelivery.Event?, retiresRoute: Bool) {
        self.invalidateSourceResources()
        let lease = self.connectionPublication.withValue { publication -> ServerLease? in
            let lease: ServerLease? = switch publication {
            case let .connected(connection): connection.lease
            case let .disconnected(lease), let .retired(lease): lease
            case nil: nil
            }
            // Keep intentional shutdown visible without preserving its ended route.
            publication = disconnection == nil ? nil : lease.map {
                retiresRoute ? .retired($0) : .disconnected($0)
            }
            return lease
        }
        // HTTP media belongs to this socket lease just like its ticket RPC.
        // Cancel before notifying observers, including requests still waiting for headers.
        for transfer in self.managedMediaTransfers.values {
            transfer.cancel()
        }
        self.managedMediaTransfers.removeAll()
        guard let lease else { return }
        // The terminal outcome survives its socket, but a replacement owner
        // invalidates it before it can degrade the newly selected Gateway.
        let delivery = PushDelivery(
            event: disconnection ?? .disconnected(nil),
            serverLease: lease,
            mainSessionKey: nil,
            currentOwner: { [weak self] in
                self?.publicationIsCurrent(lease, connected: false) == true
            })
        for id in self.subscribers.keys {
            self.yield(delivery, to: id)
        }
    }

    private func invalidateSourceResources() {
        self.sourceResourceRevision &+= 1
        let loader = self.sourceResources?.loader
        self.sourceResources = nil
        if let loader { Task { await loader.invalidate() } }
    }

    private func broadcast(_ push: GatewayPush) {
        if case let .event(event) = push,
           event.event == "chat.metadata.changed" || event.event == "config.changed"
        {
            self.invalidateSourceResources()
        }
        if case let .snapshot(snapshot) = push {
            self.lastSnapshot = snapshot
            if self.canvasPluginSurfaceURL == nil {
                self.installCanvasPluginSurfaceURL(from: snapshot)
            }
        }
        guard let delivery = self.makePushDelivery(push) else { return }
        for (id, subscriber) in self.subscribers {
            // Filter only server events, before buffering. Snapshots, sequence gaps,
            // and route/disconnect publications retain their delivery contracts.
            if case let .event(event) = push, !subscriber.matches(event) { continue }
            self.yield(delivery, to: id)
        }
        if case .event = push, let socketGeneration = self.socketGenerationState.activeGeneration {
            for (id, continuation) in self.realtimeTalkSubscribers[socketGeneration] ?? [:] {
                if case .enqueued = continuation.yield(delivery) { continue }
                continuation.finish()
                self.removeRealtimeTalkSubscriber(id, socketGeneration: socketGeneration)
            }
        }
    }

    private func canonicalizeSessionKey(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return trimmed }
        guard let defaults = lastSnapshot?.snapshot.sessiondefaults else { return trimmed }
        let mainSessionKey = self.sessionDefaultString(defaults, key: "mainSessionKey")
        guard !mainSessionKey.isEmpty else { return trimmed }
        let mainKey = self.sessionDefaultString(defaults, key: "mainKey")
        let defaultAgentId = self.sessionDefaultString(defaults, key: "defaultAgentId")
        let isMainAlias =
            trimmed == "main" ||
            (!mainKey.isEmpty && trimmed == mainKey) ||
            trimmed == mainSessionKey ||
            (!defaultAgentId.isEmpty &&
                (trimmed == "agent:\(defaultAgentId):main" ||
                    (mainKey.isEmpty == false && trimmed == "agent:\(defaultAgentId):\(mainKey)")))
        return isMainAlias ? mainSessionKey : trimmed
    }
}

// MARK: - Typed gateway API

extension GatewayConnection {
    func setHeartbeatsEnabled(_ enabled: Bool) async -> Bool {
        do {
            try await self.requestVoid(method: .setHeartbeats, params: ["enabled": AnyCodable(enabled)])
            return true
        } catch {
            gatewayConnectionLogger.error("setHeartbeatsEnabled failed \(error.localizedDescription, privacy: .public)")
            return false
        }
    }

    func sendAgent(_ invocation: GatewayAgentInvocation) async -> (ok: Bool, error: String?) {
        let trimmed = invocation.message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return (false, "message empty") }
        let sessionKey = self.canonicalizeSessionKey(invocation.sessionKey)

        var params: [String: AnyCodable] = [
            "message": AnyCodable(trimmed),
            "sessionKey": AnyCodable(sessionKey),
            "deliver": AnyCodable(invocation.deliver),
            "to": AnyCodable(invocation.to ?? ""),
            "channel": AnyCodable(invocation.channel.rawValue),
            "idempotencyKey": AnyCodable(invocation.idempotencyKey),
        ]
        if let thinking = invocation.thinking?.trimmingCharacters(in: .whitespacesAndNewlines),
           !thinking.isEmpty
        {
            params["thinking"] = AnyCodable(thinking)
        }
        if let timeout = invocation.timeoutSeconds {
            params["timeout"] = AnyCodable(timeout)
        }
        if let trigger = invocation.voiceWakeTrigger {
            params["voiceWakeTrigger"] = AnyCodable(
                trigger.trimmingCharacters(in: .whitespacesAndNewlines))
        }

        do {
            try await self.requestVoid(method: .agent, params: params)
            return (true, nil)
        } catch {
            return (false, error.localizedDescription)
        }
    }

    // MARK: - Health

    func healthOK(timeoutMs: Int = 8000) async throws -> Bool {
        let data = try await requestRaw(method: .health, timeoutMs: Double(timeoutMs))
        return (try? self.decoder.decode(OpenClawGatewayHealthOK.self, from: data))?.ok ?? true
    }

    // MARK: - Sessions

    func sessionsPreview(
        keys: [String],
        limit: Int? = nil,
        maxChars: Int? = nil,
        timeoutMs: Int? = nil,
        ifCurrentServerLease lease: ServerLease) async throws -> OpenClawSessionsPreviewPayload
    {
        let resolvedKeys = keys
            .map { self.canonicalizeSessionKey($0) }
            .filter { !$0.isEmpty }
        if resolvedKeys.isEmpty {
            return OpenClawSessionsPreviewPayload(ts: 0, previews: [])
        }
        var params: [String: AnyCodable] = ["keys": AnyCodable(resolvedKeys)]
        if let limit {
            params["limit"] = AnyCodable(limit)
        }
        if let maxChars {
            params["maxChars"] = AnyCodable(maxChars)
        }
        let data = try await self.request(
            method: Method.sessionsPreview.rawValue,
            params: params,
            timeoutMs: timeoutMs.map { Double($0) },
            ifCurrentServerLease: lease)
        do {
            return try self.decoder.decode(OpenClawSessionsPreviewPayload.self, from: data)
        } catch {
            throw GatewayDecodingError(method: Method.sessionsPreview.rawValue, message: error.localizedDescription)
        }
    }

    // MARK: - Chat

    func agentIdentity(sessionKey: String, timeoutMs: Double = 10000) async throws -> AgentIdentityResult {
        // Identity and chat.send must resolve aliases to the same canonical session target.
        try await self.requestDecoded(
            method: .agentIdentityGet,
            params: ["sessionKey": AnyCodable(self.canonicalizeSessionKey(sessionKey))],
            timeoutMs: timeoutMs)
    }

    func chatHistory(
        sessionKey: String,
        agentID: String? = nil,
        limit: Int? = nil,
        maxChars: Int? = nil,
        cursor: String? = nil,
        maxBytes: Int? = nil,
        timeoutMs: Int? = nil,
        inputRunIDs: [String]? = nil,
        ifCurrentRoute route: Route? = nil) async throws -> OpenClawChatHistoryPayload
    {
        let request = OpenClawChatGatewayRequests.history(
            sessionKey: self.canonicalizeSessionKey(sessionKey),
            agentID: agentID,
            limit: limit,
            maxChars: maxChars,
            inputRunIDs: inputRunIDs,
            cursor: cursor,
            maxBytes: maxBytes,
            timeoutMs: timeoutMs)
        let data = try await self.requestHistory(request, ifCurrentRoute: route)
        return try self.decoder.decode(OpenClawChatHistoryPayload.self, from: data)
    }

    func conversationOwnershipScope(sessionKey: String, agentID: String?) -> OpenClawChatSendOwnership.Scope {
        let defaults = self.lastSnapshot?.snapshot.sessiondefaults
        return OpenClawChatSendOwnership.Scope(
            sessionKey: sessionKey,
            agentID: agentID,
            scope: defaults?["scope"]?.value as? String,
            mainKey: defaults?["mainKey"]?.value as? String,
            defaultAgentID: defaults?["defaultAgentId"]?.value as? String)
    }

    func chatSend(
        sessionKey: String,
        agentID: String? = nil,
        expectedSessionRoutingContract: String? = nil,
        expectedSessionSettings: OpenClawChatSessionSettingsExpectation? = nil,
        queueMode: OpenClawChatQueueMode? = nil,
        message: String,
        thinking: String?,
        idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload],
        useTalkSettings: Bool = false,
        runTimeoutMs: Int? = nil,
        requestTimeoutMs: Int? = nil,
        replyToId: String? = nil,
        ifCurrentRoute route: Route? = nil,
        distinguishPreDispatchRouteChange: Bool = false) async throws -> OpenClawChatSendResponse
    {
        let supportsSettingsCAS = if let route {
            await self.supportsServerCapability(
                .sessionSettingsCAS,
                ifCurrentRoute: route) == true
        } else {
            false
        }
        guard expectedSessionSettings == nil || supportsSettingsCAS else {
            throw OpenClawChatTransportSendError.notDispatched
        }
        let supportsTalkSettings = if useTalkSettings, let route {
            await self.supportsServerCapability(.talkChatSettings, ifCurrentRoute: route) == true
        } else {
            false
        }
        let request = OpenClawChatGatewayRequests.sendMessage(
            sessionKey: self.canonicalizeSessionKey(sessionKey),
            agentID: agentID,
            expectedSessionRoutingContract: expectedSessionRoutingContract,
            expectedSessionSettings: expectedSessionSettings,
            supportsSessionSettingsCAS: supportsSettingsCAS,
            queueMode: queueMode,
            message: message,
            thinking: thinking,
            idempotencyKey: idempotencyKey,
            attachments: attachments,
            useTalkSettings: supportsTalkSettings,
            runTimeoutMs: runTimeoutMs,
            requestTimeoutMs: requestTimeoutMs,
            replyToId: replyToId)

        let data = try await self.request(
            request,
            ifCurrentRoute: route,
            distinguishPreDispatchRouteChange: distinguishPreDispatchRouteChange)
        return try self.decoder.decode(OpenClawChatSendResponse.self, from: data)
    }
}

/// Push queue for one subscriber; GatewayConnection owns its overflow policy.
/// Capacity bounds Gateway events: ordinary events are evicted first, terminal chat
/// outcomes only when nothing else is left. Hellos, disconnects and gaps always reach
/// the consumer (accepted: a consumer stalled across many reconnects keeps one of each
/// per reconnect). Latest-wins events coalesce in place. An evicted event the consumer
/// still needs becomes one sequence gap per lease; the consumer refetches through its
/// Gateway gap handler when it reads the gap. The gap stays put as ordinary traffic
/// continues, so recovery is reached; only a terminal outcome moves it behind itself,
/// since the gap's refetch resets runs. Eviction and dequeue share one lock.
final class PushSubscriberQueue: Sendable {
    typealias Delivery = GatewayConnection.PushDelivery

    struct Outcome {
        var coalesced = 0
        var lostCount = 0
        /// First delivery this push lost that no queued hello supersedes.
        var lost: Delivery?
        var terminated = false
    }

    private struct State {
        var items: [Delivery] = []
        var waiter: CheckedContinuation<Delivery?, Never>?
        var finished = false
    }

    private let capacity: Int
    private let state = Mutex(State())
    private let onFinish: @Sendable () -> Void

    init(capacity: Int, onFinish: @escaping @Sendable () -> Void) {
        self.capacity = max(0, capacity)
        self.onFinish = onFinish
    }

    deinit { self.finish() }

    func next() async -> Delivery? {
        await withCheckedContinuation { continuation in
            let ready: Delivery?? = self.state.withLock { state in
                if !state.items.isEmpty { return .some(state.items.removeFirst()) }
                if state.finished { return .some(nil) }
                state.waiter = continuation
                return nil
            }
            if let ready { continuation.resume(returning: ready) }
        }
    }

    func finish() {
        let (waiter, finishing) = self.state.withLock { state in
            defer {
                state.finished = true
                state.items.removeAll()
                state.waiter = nil
            }
            return (state.waiter, !state.finished)
        }
        waiter?.resume(returning: nil)
        if finishing { self.onFinish() }
    }

    func push(_ delivery: Delivery) -> Outcome {
        var outcome = Outcome()
        let waiter = self.state.withLock { state -> CheckedContinuation<Delivery?, Never>? in
            guard !state.finished else {
                outcome.terminated = true
                return nil
            }
            if let waiter = state.waiter {
                state.waiter = nil
                return waiter
            }
            if let name = delivery.latestWinsEventName {
                let queued = state.items.count
                state.items.removeAll { $0.latestWinsEventName == name }
                outcome.coalesced += queued - state.items.count
            }
            state.items.append(delivery)
            if delivery.push?.isTerminalChatEvent == true,
               let gap = state.items.firstIndex(where: { $0.isGap(for: delivery.serverLease) })
            {
                // A terminal outcome settles its run before the recovery gap resets runs.
                state.items.append(state.items.remove(at: gap))
            }
            self.evictOverCapacity(&state.items, into: &outcome)
            return nil
        }
        waiter?.resume(returning: delivery)
        return outcome
    }

    /// Queues the gap last unless one for its lease is already queued. That gap's refetch
    /// runs when the consumer reads it, after every queued loss, so it covers them all.
    func recover(with gap: Delivery) {
        let waiter = self.state.withLock { state -> CheckedContinuation<Delivery?, Never>? in
            guard !state.finished, !state.items.contains(where: { $0.isGap(for: gap.serverLease) }) else { return nil }
            // The consumer may have drained the queue since the eviction; wake it with the gap.
            if let waiter = state.waiter {
                state.waiter = nil
                return waiter
            }
            state.items.append(gap)
            return nil
        }
        waiter?.resume(returning: gap)
    }

    private func evictOverCapacity(_ items: inout [Delivery], into outcome: inout Outcome) {
        var counted = items.count(where: \.isGatewayEvent)
        while counted > self.capacity,
              let victim = items.firstIndex(where: { $0.isGatewayEvent && $0.push?.isTerminalChatEvent != true })
              ?? items.firstIndex(where: \.isGatewayEvent)
        {
            counted -= 1
            let lost = items.remove(at: victim)
            // A queued hello from a newer lease resets the consumer and retires older-lease events.
            if items[victim...].contains(where: { $0.isHello && $0.serverLease != lost.serverLease }) {
                outcome.coalesced += 1
            } else {
                outcome.lostCount += 1
                outcome.lost = outcome.lost ?? lost
            }
        }
    }
}
