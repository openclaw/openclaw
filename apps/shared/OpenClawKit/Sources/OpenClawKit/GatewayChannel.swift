import CryptoKit
import Foundation
import OpenClawNativeState
import OpenClawProtocol
import OSLog
import Synchronization

/// Avoid ambiguity with the app's own AnyCodable type.
private typealias ProtoAnyCodable = OpenClawProtocol.AnyCodable

public actor GatewayChannelActor {
    nonisolated static func resolveRequestTimeoutMs(_ timeoutMs: Double?, defaultMs: Double) -> Double? {
        timeoutMs == 0 ? nil : (timeoutMs ?? defaultMs)
    }

    private var supportedProtocols: ClosedRange<Int> {
        Self.minimumProtocolVersion(
            role: self.connectOptions?.role ?? "operator",
            clientMode: self.connectOptions?.clientMode ?? "ui")...GATEWAY_PROTOCOL_VERSION
    }

    private let logger = Logger(subsystem: "ai.openclaw", category: "gateway")
    private var task: WebSocketTaskBox?
    var pending: [String: PendingRequest] = [:]
    private var connected = false
    private var connectDeviceId: String?

    public func connectedDeviceId() -> String? {
        self.connected ? self.connectDeviceId : nil
    }

    private var connectAttemptTask: Task<Void, Never>?
    private var recoveryHandshakeDeadline: Task<Void, Error>?
    private struct RetryAfterRecoveryWake: LocalizedError {
        var errorDescription: String? {
            "gateway route became ready; retrying connection"
        }
    }

    /// Socket ownership epoch. Every callback and send stays bound to the task
    /// that admitted it so a late failure cannot tear down a replacement socket.
    private var connectionGeneration: UInt64 = 0
    private var disconnectedConnectionGeneration: UInt64?
    private var disconnectError: Error?
    var connectWaiters: [UUID: CheckedContinuation<Void, Error>] = [:]
    private let url: URL
    private let token: String?
    private let bootstrapToken: String?
    private let password: String?
    private let authBindingKey: SymmetricKey?
    private let session: WebSocketSessioning
    private var reconnectTask: Task<Void, Never>?
    var connectFailureBackoffWaitTask: Task<Void, Error>?
    var connectFailureBackoff = GatewayConnectFailureBackoff()
    private var shouldReconnect = true
    private nonisolated let socketAdmission = Mutex(true)
    private var lastSeq: Int?
    private var liveTextProjection = GatewayLiveTextProjection()
    private var presenceProjection = GatewayPresenceProjection()
    private var lastTick: Date?
    private var tickIntervalMs: Double = 30000
    private var lastAuthSource: GatewayAuthSource = .none
    private var lastAuthBinding: (generation: UInt64, binding: GatewayAuthBinding)?
    private var acceptedHTTPBearer: (generation: UInt64, token: String?)?
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()
    // Remote gateways (tailscale/wan) can take longer to deliver connect.challenge.
    // Connect now requires this nonce before we send device-auth.
    var connectTimeoutSeconds: Double = 30
    #if DEBUG
    var testConnectAttemptFinishedHandler: (@Sendable () -> Void)?
    var testConnectRunFinishedHandler: (@Sendable () -> Void)?
    var testConnectFailureBackoffWaitHandler: (@Sendable () async throws -> Void)?
    var testRequestResumedHandler: (@Sendable () async -> Void)?
    var testRecoverySleep: @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    var testNetworkPathObserved: (@Sendable (GatewayNetworkPath) -> Void)?
    var testNetworkPathRecoveryFinished: (@Sendable () -> Void)?
    var testKeepaliveSleep: (@Sendable (Duration) async throws -> Void)?
    #endif
    private let connectChallengeTimeoutSeconds: Double = 6.0
    // Some networks will silently drop idle TCP/TLS flows around ~30s. The gateway tick is server->client,
    // but NATs/proxies often require outbound traffic to keep the connection alive.
    private let keepaliveIntervalSeconds: Double = 15.0
    // A single lost pong can be a transient stall on a weak link. Two in a row retire the socket
    // well before the tick watchdog (2x tickIntervalMs) would.
    private static let keepaliveMissLimit = 2
    private let networkPathUpdates: (@Sendable () -> AsyncStream<GatewayNetworkPath>)?
    private var networkPathTask: Task<Void, Never>?
    private var networkPathSettleTask: Task<Void, Never>?
    private var networkPathProbeGeneration: UInt64?
    private var networkPathTracker = GatewayNetworkPathTracker()
    var networkPathSettleDuration: Duration = .seconds(1)
    var networkPathProbeTimeout: Duration = .seconds(5)
    private var tickTask: Task<Void, Never>?
    private var keepaliveTask: Task<Void, Never>?
    /// Frames admitted by the receive loop; the keepalive treats any inbound frame as liveness.
    private var inboundFrameCount: UInt64 = 0
    private var pendingDeviceTokenRetry = false
    private var deviceTokenRetryBudgetUsed = false
    private var receivedDeviceAuthRoles = Set<String>()
    private var persistedDeviceAuthRoles = Set<String>()
    private var reconnectPausedForAuthFailure = false
    /// Set while the gateway rejected this channel's own token or password after any device-token
    /// fallback. Only new credentials (a replacement channel) or an explicit connect() can change it.
    private var finalCredentialRejection: GatewayConnectAuthError?
    private let defaultRequestTimeoutMs: Double = 15000
    private let extraHeadersProvider: (@Sendable () async throws -> [String: String])?
    /// Fast state admission for clients that must inspect hello before their
    /// first request. General push delivery remains asynchronous.
    private let connectSnapshotAdmissionHandler: (@Sendable (HelloOk, UInt64) async -> Void)?
    private let pushHandler: (@Sendable (GatewayPush, UInt64) async -> Void)?
    private var connectOptions: GatewayConnectOptions?
    private let disconnectHandler: (@Sendable (String, UInt64) async -> Void)?
    /// Automatic reconnects have no caller to repair TLS trust. The owner may
    /// repair and replace this channel, never retry on it.
    private let reconnectTLSFailureHandler: (@Sendable (GatewayTLSValidationError) async -> Void)?

    public init(
        url: URL,
        token: String?,
        bootstrapToken: String? = nil,
        password: String? = nil,
        authBindingKey: SymmetricKey? = nil,
        session: WebSocketSessionBox? = nil,
        connectSnapshotAdmissionHandler: (@Sendable (HelloOk, UInt64) async -> Void)? = nil,
        pushHandler: (@Sendable (GatewayPush, UInt64) async -> Void)? = nil,
        connectOptions: GatewayConnectOptions? = nil,
        disconnectHandler: (@Sendable (String, UInt64) async -> Void)? = nil,
        extraHeadersProvider: (@Sendable () async throws -> [String: String])? = nil,
        reconnectTLSFailureHandler: (@Sendable (GatewayTLSValidationError) async -> Void)? = nil)
    {
        self.init(
            url: url,
            token: token,
            bootstrapToken: bootstrapToken,
            password: password,
            authBindingKey: authBindingKey,
            session: session,
            connectSnapshotAdmissionHandler: connectSnapshotAdmissionHandler,
            pushHandler: pushHandler,
            connectOptions: connectOptions,
            disconnectHandler: disconnectHandler,
            extraHeadersProvider: extraHeadersProvider,
            reconnectTLSFailureHandler: reconnectTLSFailureHandler,
            networkPathUpdates: GatewayNetworkPathMonitor.systemUpdates)
    }

    init(
        url: URL,
        token: String?,
        bootstrapToken: String? = nil,
        password: String? = nil,
        authBindingKey: SymmetricKey? = nil,
        session: WebSocketSessionBox? = nil,
        connectSnapshotAdmissionHandler: (@Sendable (HelloOk, UInt64) async -> Void)? = nil,
        pushHandler: (@Sendable (GatewayPush, UInt64) async -> Void)? = nil,
        connectOptions: GatewayConnectOptions? = nil,
        disconnectHandler: (@Sendable (String, UInt64) async -> Void)? = nil,
        extraHeadersProvider: (@Sendable () async throws -> [String: String])? = nil,
        reconnectTLSFailureHandler: (@Sendable (GatewayTLSValidationError) async -> Void)? = nil,
        networkPathUpdates: (@Sendable () -> AsyncStream<GatewayNetworkPath>)?)
    {
        self.networkPathUpdates = networkPathUpdates
        self.url = url
        self.token = token
        self.bootstrapToken = bootstrapToken
        self.password = password
        self.authBindingKey = authBindingKey
        self.extraHeadersProvider = extraHeadersProvider
        self.session = session?.session ?? URLSession(configuration: .default)
        self.connectSnapshotAdmissionHandler = connectSnapshotAdmissionHandler
        self.pushHandler = pushHandler
        self.connectOptions = connectOptions
        self.disconnectHandler = disconnectHandler
        self.reconnectTLSFailureHandler = reconnectTLSFailureHandler
        Task { [weak self] in
            await self?.startNetworkPathObservation()
        }
    }

    public func authSource() -> GatewayAuthSource {
        self.lastAuthSource
    }

    public func authBinding(ifCurrentConnectionGeneration expectedGeneration: UInt64) -> GatewayAuthBinding? {
        guard self.isConnected(connectionGeneration: expectedGeneration),
              self.task?.state == .running,
              self.lastAuthBinding?.generation == expectedGeneration
        else { return nil }
        return self.lastAuthBinding?.binding
    }

    /// Native HTTP adapters reuse the credential accepted by this exact socket,
    /// including stored device tokens that the hello response does not reissue.
    public func httpResourceBearer(ifCurrentConnectionGeneration expectedGeneration: UInt64) -> String? {
        guard self.authBinding(ifCurrentConnectionGeneration: expectedGeneration) != nil,
              self.acceptedHTTPBearer?.generation == expectedGeneration
        else { return nil }
        return self.acceptedHTTPBearer?.token
    }

    func dashboardAuthContext(
        ifCurrentConnectionGeneration expectedGeneration: UInt64) -> GatewayChannelDashboardAuthContext?
    {
        guard let binding = self.authBinding(ifCurrentConnectionGeneration: expectedGeneration),
              let options = self.connectOptions
        else { return nil }
        return GatewayChannelDashboardAuthContext(
            binding: binding,
            options: options,
            encoder: self.encoder,
            token: self.token,
            password: self.password,
            httpResourceBearer: self.httpResourceBearer(ifCurrentConnectionGeneration: expectedGeneration))
    }

    nonisolated func retireSocketAdmission() {
        self.socketAdmission.withLock { $0 = false }
    }

    public func shutdown() async {
        self.retireSocketAdmission()
        self.shouldReconnect = false
        self.connected = false
        self.liveTextProjection.reset()
        self.presenceProjection.reset()
        self.acceptedHTTPBearer = nil
        self.connectAttemptTask?.cancel()
        self.connectAttemptTask = nil
        // Invalidate callbacks from the socket before cancellation can deliver
        // its receive completion on another task.
        self.connectionGeneration &+= 1

        self.networkPathTask?.cancel()
        self.networkPathTask = nil
        self.networkPathSettleTask?.cancel()
        self.networkPathSettleTask = nil
        self.reconnectTask?.cancel()
        self.reconnectTask = nil
        self.connectFailureBackoffWaitTask?.cancel()
        self.connectFailureBackoffWaitTask = nil

        self.tickTask?.cancel()
        self.tickTask = nil

        self.keepaliveTask?.cancel()
        self.keepaliveTask = nil

        self.task?.cancel(with: .goingAway, reason: nil)
        self.task = nil

        self.failPending(Self.failure(0, "gateway channel shutdown"))

        let waiters = self.connectWaiters
        self.connectWaiters.removeAll()
        for waiter in waiters.values {
            waiter.resume(throwing: Self.failure(0, "gateway channel shutdown"))
        }
    }

    private func startNetworkPathObservation() {
        guard self.shouldReconnect else { return }
        if let networkPathUpdates {
            self.networkPathTask = Task { [weak self] in
                for await path in networkPathUpdates() {
                    guard !Task.isCancelled else { return }
                    await self?.observeNetworkPath(path)
                }
            }
        }
    }

    private func observeNetworkPath(_ path: GatewayNetworkPath) {
        #if DEBUG
        defer { self.testNetworkPathObserved?(path) }
        #endif
        guard self.shouldReconnect, self.networkPathTracker.observe(path) else { return }
        self.networkPathSettleTask?.cancel()
        guard self.networkPathTracker.needsSettle else { return }
        self.networkPathSettleTask = Task { [weak self] in
            await self?.settleNetworkPath(path)
        }
    }

    private func settleNetworkPath(_ path: GatewayNetworkPath) async {
        do {
            #if DEBUG
            try await self.testRecoverySleep(self.networkPathSettleDuration)
            #else
            try await Task.sleep(for: self.networkPathSettleDuration)
            #endif
            try Task.checkCancellation()
        } catch { return }
        guard self.shouldReconnect, self.networkPathTracker.settle(path) else { return }
        await self.recoverAfterNetworkPathChange(path)
    }

    private func recoverAfterNetworkPathChange(_ path: GatewayNetworkPath) async {
        #if DEBUG
        defer { self.testNetworkPathRecoveryFinished?() }
        #endif
        guard path.isSatisfied, self.shouldReconnect, !self.reconnectPausedForAuthFailure else { return }
        if self.connected, let task = self.task {
            let generation = self.connectionGeneration
            guard self.networkPathProbeGeneration != generation else { return }
            self.networkPathProbeGeneration = generation
            defer {
                if self.networkPathProbeGeneration == generation { self.networkPathProbeGeneration = nil }
            }
            do {
                // A path change is only a hint; keep a socket that still answers its probe.
                try await task.sendPing(timeout: self.networkPathProbeTimeout)
            } catch {
                guard self.shouldReconnect, !self.reconnectPausedForAuthFailure,
                      self.isConnected(connectionGeneration: generation)
                else { return }
                let failure = Self.failure(9, "gateway socket unresponsive after a network change")
                self.logger.error("gateway socket unresponsive after a network change; reconnecting")
                await self.transitionToDisconnected(
                    reason: failure.localizedDescription,
                    error: failure,
                    connectionGeneration: generation,
                    shouldReconnect: true)
            }
        } else if self.reconnectTask != nil {
            self.clearConnectFailureBackoff()
        }
    }

    public func clearConnectFailureBackoff() {
        // The deadline covers both the late nonce and its hello. An ordinary, on-time
        // handshake has not borrowed the cooldown and must not be interrupted by a wake.
        if self.connectFailureBackoff.isBorrowingCooldown() { self.recoveryHandshakeDeadline?.cancel() }
        self.connectFailureBackoff.resetDelay()
        self.connectFailureBackoffWaitTask?.cancel()
    }

    /// Operator-supplied proxy credentials (Cloudflare Access-style) ride on the upgrade
    /// request. Read from the provider at connect time so edits apply on the next reconnect
    /// without re-pairing. Values are credentials: never log them.
    private var workerEdgeCredentials: [String: String]?

    func currentWorkerEdgeCredentials() -> [String: String]? {
        self.workerEdgeCredentials
    }

    private func makeUpgradeRequest() async throws -> URLRequest {
        self.workerEdgeCredentials = nil
        var request = URLRequest(url: self.url)
        // Custom headers can contain service tokens or Authorization values. Do not even read
        // the provider for cleartext routes, where credentials would be exposed in transit.
        guard self.url.scheme?.lowercased() == "wss" else { return request }
        guard let headers = try await self.extraHeadersProvider?(), !headers.isEmpty else { return request }
        for (name, value) in GatewayCustomHeaders.sanitized(headers) {
            request.setValue(value, forHTTPHeaderField: name)
        }
        if let clientID = request.value(forHTTPHeaderField: "CF-Access-Client-Id"),
           let clientSecret = request.value(forHTTPHeaderField: "CF-Access-Client-Secret")
        {
            self.workerEdgeCredentials = ["clientId": clientID, "clientSecret": clientSecret]
        }
        return request
    }

    public func connect() async throws {
        try self.validateTransportRole()
        try Task.checkCancellation()
        guard self.shouldReconnect else {
            throw Self.failure(6, "gateway channel is shut down")
        }
        if let disconnectError { throw disconnectError }
        if self.connected, self.task?.state == .running {
            return
        }
        if self.connectAttemptTask == nil {
            self.connectAttemptTask = Task { [weak self] in
                await self?.runConnectAttempt()
            }
        }
        try await self.waitForConnectAttempt()
    }

    private func runConnectAttempt() async {
        do {
            do {
                try await self.performConnectAttempt()
            } catch is RetryAfterRecoveryWake {
                // The ordinary challenge deadline already passed. Readiness ended only the
                // borrowed cooldown; carry the same callers to one attempt on the restored route.
                try await self.performConnectAttempt()
            }
            self.finishConnectAttempt(error: nil)
        } catch {
            self.connectFailureBackoff.record(
                error: error,
                pendingDeviceTokenRetry: self.pendingDeviceTokenRetry,
                supportedProtocols: self.supportedProtocols)
            if self.finalCredentialRejection == nil || error is GatewayConnectAuthError {
                self.reconnectPausedForAuthFailure = self.shouldPauseReconnectAfterAuthFailure(error)
                self.finalCredentialRejection = self.reconnectPausedForAuthFailure
                    ? self.finalCredentialRejection(error) : nil
            }
            self.finishConnectAttempt(error: error)
            self.scheduleReconnect()
        }
        #if DEBUG
        self.testConnectRunFinishedHandler?()
        #endif
    }

    private func waitForConnectAttempt() async throws {
        let waiterID = UUID()
        try await withTaskCancellationHandler {
            try Task.checkCancellation()
            do {
                try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                    if Task.isCancelled {
                        cont.resume(throwing: CancellationError())
                    } else {
                        self.connectWaiters[waiterID] = cont
                    }
                }
                try Task.checkCancellation()
            } catch {
                try Task.checkCancellation()
                throw error
            }
        } onCancel: {
            Task { await self.cancelConnectWaiter(id: waiterID) }
        }
    }

    private func finishConnectAttempt(error: Error?) {
        self.connectAttemptTask = nil
        let waiters = self.connectWaiters
        self.connectWaiters.removeAll()
        for waiter in waiters.values {
            if let error {
                waiter.resume(throwing: error)
            } else {
                waiter.resume(returning: ())
            }
        }
    }

    private func validateTransportRole() throws {
        if let role = self.session.requiredGatewayRole,
           role != (self.connectOptions?.role ?? "operator")
        {
            throw WebSocketGatewayRoleError.incompatibleRole
        }
    }

    private func performConnectAttempt() async throws {
        // Automatic reconnects bypass connect(); keep admission at both entry points.
        try self.validateTransportRole()
        guard self.shouldReconnect else { throw CancellationError() }
        if let disconnectError { throw disconnectError }
        try await self.waitForConnectFailureBackoff()
        try Task.checkCancellation()
        guard self.shouldReconnect else { throw CancellationError() }
        if let disconnectError { throw disconnectError }
        if self.connected {
            if self.task?.state == .running { return }
            let staleGeneration = self.connectionGeneration
            let staleError = Self.failure(7, "gateway socket stopped before reconnect")
            // URLSession may publish a terminal task state before its receive
            // failure callback reaches this actor. Retire that generation first
            // so pending requests and native input lifecycle cleanup cannot leak
            // across the replacement socket.
            await self.transitionToDisconnected(
                reason: staleError.localizedDescription,
                error: staleError,
                connectionGeneration: staleGeneration,
                shouldReconnect: false)
            guard self.shouldReconnect else { throw CancellationError() }
        }

        // External authorization can suspend. A canceled route must never create a socket
        // with a grant returned after its disconnect or replacement.
        let request: URLRequest
        do {
            request = try await self.makeUpgradeRequest()
        } catch let error as GatewayExternalAuthorizationError {
            // No physical socket exists yet; pause the watchdog at this admission boundary.
            self.reconnectPausedForAuthFailure = true
            throw error
        }
        try Task.checkCancellation()
        guard self.shouldReconnect else { throw CancellationError() }
        if let disconnectError { throw disconnectError }
        self.task?.cancel(with: .goingAway, reason: nil)
        // Native route retirement cannot await this actor. Order it against the whole
        // synchronous socket admission, including resume; keep transport cleanup outside.
        let (connectTask, connectionGeneration) = try self.socketAdmission.withLock { allowed in
            guard allowed else { throw CancellationError() }
            self.connectionGeneration &+= 1
            let connectTask = self.session.makeWebSocketTask(request: request)
            self.task = connectTask
            connectTask.resume()
            return (connectTask, self.connectionGeneration)
        }
        let connectHello: HelloOk
        do {
            connectHello = try await self.connectHandshake(
                task: connectTask,
                connectionGeneration: connectionGeneration)
            try self.requireCurrentConnection(connectionGeneration)
        } catch is RetryAfterRecoveryWake {
            // This socket never completed hello. Retire it without publishing a disconnect
            // or exposing the private retry signal to callers joining during lifecycle cleanup.
            connectTask.cancel(with: .goingAway, reason: nil)
            if self.connectionGeneration == connectionGeneration {
                self.task = nil
                self.acceptedHTTPBearer = nil
                self.disconnectedConnectionGeneration = connectionGeneration
            }
            throw RetryAfterRecoveryWake()
        } catch {
            if let response = connectTask.response as? HTTPURLResponse {
                self.logger.error(
                    "gateway connection failed; upgrade HTTP status=\(response.statusCode, privacy: .public)")
            }
            let upgradeError = (connectTask.response as? HTTPURLResponse).flatMap {
                GatewayProxyLoginError.rejection(
                    $0, hasLogin: request.value(forHTTPHeaderField: "Authorization")
                        .flatMap(GatewayBasicProxyLogin.decodeHeader) != nil)
            }
            let wrapped: Error = if let upgradeError {
                upgradeError
            } else if let authError = error as? GatewayConnectAuthError {
                authError
            } else {
                self.wrap(error, context: "connect to gateway @ \(self.url.absoluteString)")
            }
            await self.transitionToDisconnected(
                reason: "connect failed: \(wrapped.localizedDescription)",
                error: wrapped,
                connectionGeneration: connectionGeneration,
                shouldReconnect: false)
            self.logger.error("gateway ws connect failed \(wrapped.localizedDescription, privacy: .public)")
            throw wrapped
        }
        guard self.connectionGeneration == connectionGeneration,
              self.disconnectedConnectionGeneration != connectionGeneration,
              self.shouldReconnect
        else { throw CancellationError() }
        self.connected = true
        self.reconnectPausedForAuthFailure = false
        self.finalCredentialRejection = nil
        self.connectFailureBackoff.reset()
        self.lastSeq = nil
        self.liveTextProjection.reset()
        self.presenceProjection.reset()
        self.listen(connectionGeneration: connectionGeneration)
        self.startTickWatchdog(connectionGeneration: connectionGeneration)
        self.startKeepalive(connectionGeneration: connectionGeneration)
        // Snapshot callbacks may resolve a route through currentConnectionGeneration().
        // Publish only after the physical socket is admitted and its receive loop is armed.
        Task { [weak self] in
            await self?.deliverPushIfCurrent(
                .snapshot(connectHello),
                connectionGeneration: connectionGeneration)
        }
    }

    private func startKeepalive(connectionGeneration: UInt64) {
        self.keepaliveTask?.cancel()
        self.keepaliveTask = Task { [weak self] in
            guard let self else { return }
            await self.keepaliveLoop(connectionGeneration: connectionGeneration)
        }
    }

    private func keepaliveLoop(connectionGeneration: UInt64) async {
        var misses = 0
        var inboundBeforePing = self.inboundFrameCount
        while self.shouldReconnect {
            guard await self.sleepBeforeKeepalive() else { return }
            guard self.shouldReconnect, self.isConnected(connectionGeneration: connectionGeneration) else { return }
            guard let task = self.task else { continue }
            // The ping keeps NAT/proxy state alive without RPC load and doubles as a liveness probe.
            // Traffic between probes resets earlier misses; this ping still has its own deadline.
            if self.inboundFrameCount != inboundBeforePing { misses = 0 }
            inboundBeforePing = self.inboundFrameCount
            do {
                try await task.sendPing()
                misses = 0
            } catch {
                // On a busy slow link the pong can queue behind inbound data; frames prove the socket alive.
                guard self.inboundFrameCount == inboundBeforePing else {
                    misses = 0
                    continue
                }
                misses += 1
                guard misses >= Self.keepaliveMissLimit else { continue }
                guard self.shouldReconnect, !self.reconnectPausedForAuthFailure,
                      self.isConnected(connectionGeneration: connectionGeneration)
                else { return }
                let failure = Self.failure(10, "gateway socket unresponsive to keepalive pings")
                self.logger.error("gateway socket unresponsive to keepalive pings; reconnecting")
                await self.transitionToDisconnected(
                    reason: failure.localizedDescription,
                    error: failure,
                    connectionGeneration: connectionGeneration,
                    shouldReconnect: true,
                    recoveringFromKeepalive: true)
                return
            }
        }
    }

    private func sleepBeforeKeepalive() async -> Bool {
        #if DEBUG
        if let testKeepaliveSleep {
            do { try await testKeepaliveSleep(.seconds(self.keepaliveIntervalSeconds)) } catch { return false }
            return !Task.isCancelled
        }
        #endif
        return await self.sleepUnlessCancelled(nanoseconds: UInt64(self.keepaliveIntervalSeconds * 1_000_000_000))
    }

    static func loadDeviceIdentityForConnect(
        includeDeviceIdentity: Bool,
        profile: GatewayDeviceIdentityProfile) throws -> DeviceIdentity?
    {
        guard includeDeviceIdentity else { return nil }
        return try DeviceIdentityStore.loadOrCreatePersistedOrThrow(profile: profile)
    }

    private func sendConnect(
        task: WebSocketTaskBox,
        connectionGeneration: UInt64) async throws -> HelloOk
    {
        #if DEBUG
        defer { self.testConnectAttemptFinishedHandler?() }
        #endif
        try self.requireCurrentConnection(connectionGeneration)
        let platform = InstanceIdentity.platformString
        let primaryLocale = Locale.preferredLanguages.first ?? Locale.current.identifier
        let options = self.connectOptions ?? GatewayConnectOptions(
            role: "operator",
            scopes: Self.defaultOperatorConnectScopes,
            caps: [OpenClawGatewayClientCapability.ultrafast],
            commands: [],
            permissions: [:],
            clientId: "openclaw-macos",
            clientMode: "ui",
            clientDisplayName: InstanceIdentity.displayName)
        let clientDisplayName = options.clientDisplayName ?? InstanceIdentity.displayName
        let role = options.role
        let protocols = self.supportedProtocols
        let identity = try Self.loadDeviceIdentityForConnect(
            includeDeviceIdentity: options.includeDeviceIdentity,
            profile: options.deviceIdentityProfile)
        self.connectDeviceId = identity?.deviceId
        let selectedAuth = self.selectConnectAuth(options: options, deviceId: identity?.deviceId)
        let scopes = self.resolveConnectScopes(
            role: role,
            requestedScopes: options.scopes,
            scopesAreExplicit: options.scopesAreExplicit,
            selectedAuth: selectedAuth)

        let reqId = UUID().uuidString
        let client = GatewayConnectPayload.makeClient(
            options: options,
            displayName: clientDisplayName,
            platform: platform)
        var params: [String: ProtoAnyCodable] = [
            "minProtocol": ProtoAnyCodable(protocols.lowerBound),
            "maxProtocol": ProtoAnyCodable(protocols.upperBound),
            "client": ProtoAnyCodable(client),
            // The channel reconstructs rosters before delivery to macOS/iOS subscribers.
            "caps": ProtoAnyCodable(options.caps + (role == "operator" ? [
                "presence-deltas",
                "health-summary",
                "question-form-message",
            ] : [])),
            "locale": ProtoAnyCodable(primaryLocale),
            "userAgent": ProtoAnyCodable(ProcessInfo.processInfo.operatingSystemVersionString),
            "role": ProtoAnyCodable(role),
            "scopes": ProtoAnyCodable(scopes),
        ]
        options.applyOptionalConnectParams(to: &params)
        self.applyConnectAuth(
            selectedAuth,
            deviceId: identity?.deviceId,
            connectionGeneration: connectionGeneration,
            to: &params)
        let connectChallenge = try await self.waitForConnectChallenge(
            task: task, connectionGeneration: connectionGeneration)
        try self.requireCurrentConnection(connectionGeneration)
        self.connectFailureBackoff.receivedChallenge()
        let signedAtMs = connectChallenge.issuedAtMs
        let connectNonce = connectChallenge.nonce
        if let identity {
            let deviceAuthFields = GatewayDeviceAuthPayload.Fields(
                deviceId: identity.deviceId,
                client: .init(id: options.clientId, mode: options.clientMode),
                role: role,
                scopes: scopes,
                signedAtMs: signedAtMs,
                token: selectedAuth.signatureToken,
                nonce: connectNonce)
            let payload = GatewayDeviceAuthPayload.buildConnectCompatibilityPayload(fields: deviceAuthFields)
            if let device = GatewayDeviceAuthPayload.signedDeviceDictionary(
                payload: payload,
                identity: identity,
                signedAtMs: signedAtMs,
                nonce: connectNonce)
            {
                params["device"] = ProtoAnyCodable(device)
            }
        }

        let frame = RequestFrame(
            type: "req",
            id: reqId,
            method: "connect",
            params: ProtoAnyCodable(params))
        let data = try self.encoder.encode(frame)
        try await task.send(.data(data))
        try self.requireCurrentConnection(connectionGeneration)
        do {
            let response = try await self.waitForConnectResponse(
                reqId: reqId,
                task: task,
                connectionGeneration: connectionGeneration)
            try self.requireCurrentConnection(connectionGeneration)
            // Claim the response before admission can publish credentials or suspend in an
            // application callback. A readiness wake and this claim cannot both win.
            if self.recoveryHandshakeDeadline?.isCancelled == true { throw RetryAfterRecoveryWake() }
            self.recoveryHandshakeDeadline = nil
            let outcome = try await self.handleConnectResponse(
                response,
                identity: identity,
                selectedAuth: selectedAuth,
                options: options,
                connectionGeneration: connectionGeneration)
            self.receivedDeviceAuthRoles.formUnion(outcome.receivedRoles)
            self.persistedDeviceAuthRoles.formUnion(outcome.persistedRoles)
            if outcome.persistedRoles.contains(role) {
                // Only a token persisted from this endpoint may unlock stored auth for its role.
                self.connectOptions?.allowStoredDeviceAuth = true
            }
            self.pendingDeviceTokenRetry = false
            self.deviceTokenRetryBudgetUsed = false
            return outcome.hello
        } catch {
            try self.requireCurrentConnection(connectionGeneration)
            let shouldRetryWithDeviceToken = self.shouldRetryWithStoredDeviceToken(
                error: error,
                explicitGatewayToken: self.token?.trimmedNonEmpty,
                storedToken: selectedAuth.storedToken,
                attemptedDeviceTokenRetry: selectedAuth.authDeviceToken != nil)
            // A rejected Share token marks a revoked or removed companion. Keeping it prevents
            // the paired app from automatically enrolling Share again.
            let clearsRejectedToken = options.deviceIdentityProfile != .shareExtension
            if shouldRetryWithDeviceToken {
                self.pendingDeviceTokenRetry = true
                self.deviceTokenRetryBudgetUsed = true
            } else if clearsRejectedToken,
                      selectedAuth.authDeviceToken != nil,
                      let identity,
                      let detail = (error as? GatewayConnectAuthError)?.detail,
                      detail == .authDeviceTokenMismatch || detail == .authDeviceTokenStale ||
                      detail == .authDeviceTokenLegacy
            {
                // Retry failed with an explicit device-token mismatch; clear stale local token.
                DeviceAuthStore.clearToken(
                    deviceId: identity.deviceId,
                    role: role,
                    gatewayID: options.deviceAuthGatewayID,
                    profile: options.deviceIdentityProfile,
                    observedToken: selectedAuth.authDeviceToken)
            } else if clearsRejectedToken,
                      let identity,
                      let rejectedToken = Self.rejectedStoredDeviceTokenOnlyAuth(
                          selectedAuth: selectedAuth,
                          explicitGatewayToken: self.token?.trimmedNonEmpty,
                          error: error)
            {
                // The stored device token was the only credential and the gateway rejected it
                // (device revoked or gateway state reset). Clear it so reconnect falls back to
                // pairing instead of resending the same token until the auth rate limit trips.
                DeviceAuthStore.clearToken(
                    deviceId: identity.deviceId,
                    role: role,
                    gatewayID: options.deviceAuthGatewayID,
                    profile: options.deviceIdentityProfile,
                    observedToken: rejectedToken)
            } else if var authError = error as? GatewayConnectAuthError,
                      authError.detail == .authTokenMismatch, authError.canRetryWithDeviceToken,
                      self.token?.trimmedNonEmpty != nil
            {
                // The gateway offers this retry to every client that sent no device token. Without a
                // stored one for this route, resending the rejected token only trips the auth rate limit.
                authError.canRetryWithDeviceToken = false
                throw authError
            }
            throw error
        }
    }
}

extension GatewayChannelActor {
    private func requireCurrentConnection(_ connectionGeneration: UInt64) throws {
        try Task.checkCancellation()
        guard self.shouldReconnect,
              self.connectionGeneration == connectionGeneration,
              self.disconnectedConnectionGeneration != connectionGeneration
        else { throw CancellationError() }
    }
}

// MARK: - Authentication

extension GatewayChannelActor {
    private func applyConnectAuth(
        _ selectedAuth: SelectedConnectAuth,
        deviceId: String?,
        connectionGeneration: UInt64,
        to params: inout [String: ProtoAnyCodable])
    {
        if self.pendingDeviceTokenRetry,
           selectedAuth.authDeviceToken != nil || selectedAuth.suppressedDeviceTokenRetry
        {
            self.pendingDeviceTokenRetry = false
        }
        self.lastAuthSource = selectedAuth.authSource
        let authBinding = selectedAuth.makeAuthBinding(key: self.authBindingKey, deviceId: deviceId)
        self.lastAuthBinding = (connectionGeneration, authBinding)
        self.logger.info("gateway connect auth=\(selectedAuth.authSource.rawValue, privacy: .public)")
        if let authToken = selectedAuth.authToken {
            var auth: [String: ProtoAnyCodable] = ["token": ProtoAnyCodable(authToken)]
            if let authDeviceToken = selectedAuth.authDeviceToken {
                auth["deviceToken"] = ProtoAnyCodable(authDeviceToken)
            }
            params["auth"] = ProtoAnyCodable(auth)
        } else if let authBootstrapToken = selectedAuth.authBootstrapToken {
            params["auth"] = ProtoAnyCodable(["bootstrapToken": ProtoAnyCodable(authBootstrapToken)])
        } else if let password = selectedAuth.authPassword {
            params["auth"] = ProtoAnyCodable(["password": ProtoAnyCodable(password)])
        }
    }

    private func selectConnectAuth(
        options: GatewayConnectOptions,
        deviceId: String?) -> SelectedConnectAuth
    {
        let explicitToken = self.token?.trimmedNonEmpty
        let explicitBootstrapToken = self.bootstrapToken?.trimmedNonEmpty
        let explicitPassword = self.password?.trimmedNonEmpty
        let observedEntry: DeviceAuthEntry? = if options.includeDeviceIdentity, options.allowsDeviceAuthPersistence,
                                                 let deviceId
        {
            DeviceAuthStore.loadToken(
                deviceId: deviceId,
                role: options.role,
                gatewayID: options.deviceAuthGatewayID,
                profile: options.deviceIdentityProfile)
        } else {
            nil
        }
        // Fresh ingress may replace a retained credential without presenting it as authority.
        let storedEntry = options.allowStoredDeviceAuth ? observedEntry : nil
        let storedToken = storedEntry?.token
        let storedScopes = storedEntry?.scopes ?? []
        let requestedScopesExceedStoredToken = Self.requestedScopesExceedStoredToken(
            role: options.role,
            requestedScopes: options.scopes,
            storedToken: storedToken,
            storedScopes: storedScopes)
        let suppressedDeviceTokenRetry =
            options.includeDeviceIdentity && self.pendingDeviceTokenRetry &&
            requestedScopesExceedStoredToken && storedToken != nil && explicitToken != nil
        // Scope upgrades must be judged from the requested scopes. A stale
        // device-token retry carries the old grant and is rejected before pairing repair.
        let shouldUseDeviceRetryToken =
            options.includeDeviceIdentity && self.pendingDeviceTokenRetry &&
            !requestedScopesExceedStoredToken && storedToken != nil && explicitToken != nil &&
            self.isTrustedDeviceRetryEndpoint()
        let authToken =
            explicitToken ??
            // A freshly scanned setup code should force the bootstrap pairing path instead of
            // silently reusing an older stored device token.
            (options.includeDeviceIdentity && explicitPassword == nil && explicitBootstrapToken == nil
                ? storedToken
                : nil)
        let authBootstrapToken =
            authToken == nil && explicitPassword == nil ? explicitBootstrapToken : nil
        let authDeviceToken = shouldUseDeviceRetryToken ? storedToken : nil
        let authSource: GatewayAuthSource = if authDeviceToken != nil || (explicitToken == nil && authToken != nil) {
            .deviceToken
        } else if authToken != nil {
            .sharedToken
        } else if authBootstrapToken != nil {
            .bootstrapToken
        } else if explicitPassword != nil {
            .password
        } else {
            .none
        }
        var selected = SelectedConnectAuth(
            authToken: authToken,
            authBootstrapToken: authBootstrapToken,
            authDeviceToken: authDeviceToken,
            authPassword: explicitPassword,
            signatureToken: authToken ?? authBootstrapToken,
            storedToken: storedToken,
            storedScopes: storedEntry?.scopes,
            authSource: authSource,
            suppressedDeviceTokenRetry: suppressedDeviceTokenRetry)
        if explicitBootstrapToken != nil, let deviceId {
            selected.observedTokens = DeviceAuthStore.observeTokens(
                deviceId: deviceId,
                gatewayID: options.deviceAuthGatewayID)
        } else if let observedToken = observedEntry?.token {
            selected.observedTokens[options.role] = observedToken
        }
        return selected
    }

    nonisolated static func requestedScopesExceedStoredToken(
        role: String,
        requestedScopes: [String],
        storedToken: String?,
        storedScopes: [String]) -> Bool
    {
        storedToken != nil && !storedScopes.isEmpty &&
            !self.storedDeviceTokenScopesAllow(
                role: role,
                requestedScopes: requestedScopes,
                storedScopes: storedScopes)
    }

    private nonisolated static func storedDeviceTokenScopesAllow(
        role: String,
        requestedScopes: [String],
        storedScopes: [String]) -> Bool
    {
        let requested = Set(requestedScopes.compactMap(\.trimmedNonEmpty))
        let allowedSet = Set(storedScopes.compactMap(\.trimmedNonEmpty))
        let normalizedRole = role.trimmingCharacters(in: .whitespacesAndNewlines)
        if normalizedRole != "operator" {
            let prefix = "\(normalizedRole)."
            return requested.allSatisfy { scope in
                scope.hasPrefix(prefix) && allowedSet.contains(scope)
            }
        }
        return requested.allSatisfy { scope in
            self.operatorScopeSatisfied(scope, granted: allowedSet)
        }
    }

    private nonisolated static func operatorScopeSatisfied(_ scope: String, granted: Set<String>) -> Bool {
        if !scope.hasPrefix("operator.") {
            return false
        }
        if granted.contains("operator.admin") {
            return true
        }
        if scope == "operator.read" {
            return granted.contains("operator.read") || granted.contains("operator.write")
        }
        return granted.contains(scope)
    }

    private func shouldPersistBootstrapHandoffTokens() -> Bool {
        guard self.lastAuthSource == .bootstrapToken else { return false }
        let scheme = self.url.scheme?.lowercased()
        if scheme == "wss" {
            return true
        }
        guard scheme == "ws", let host = self.url.host else { return false }
        // Setup codes intentionally allow plaintext WebSocket bootstrap on local networks
        // for QR pairing. Persist the resulting server-bounded device token so reconnects do not
        // fall back to auth=none after the single-use bootstrap token is cleared.
        return LoopbackHost.isLocalNetworkHost(host)
    }

    private func filteredBootstrapHandoffScopes(role: String, scopes: [String]) -> [String]? {
        let normalizedRole = role.trimmingCharacters(in: .whitespacesAndNewlines)
        switch normalizedRole {
        case "node":
            return []
        case "operator":
            let allowedOperatorScopes: Set = [
                "operator.admin",
                "operator.approvals",
                "operator.questions",
                "operator.read",
                "operator.talk.secrets",
                "operator.write",
            ]
            return Array(Set(scopes.filter { allowedOperatorScopes.contains($0) })).sorted()
        default:
            return nil
        }
    }

    private func resolveConnectScopes(
        role: String,
        requestedScopes: [String],
        scopesAreExplicit: Bool,
        selectedAuth: SelectedConnectAuth) -> [String]
    {
        if selectedAuth.authSource == .bootstrapToken,
           let filteredScopes = self.filteredBootstrapHandoffScopes(role: role, scopes: requestedScopes)
        {
            return filteredScopes
        }
        if selectedAuth.authSource == .deviceToken,
           !scopesAreExplicit,
           let storedScopes = selectedAuth.storedScopes,
           !storedScopes.isEmpty
        {
            return storedScopes
        }
        return requestedScopes
    }

    private func persistIssuedDeviceToken(
        authSource: GatewayAuthSource,
        deviceId: String,
        issuance: (role: String, token: String, scopes: [String]),
        deviceAuthGatewayID: String?,
        expectedToken: String?) -> Bool
    {
        let persistedScopes: [String]
        if authSource == .bootstrapToken {
            guard self.shouldPersistBootstrapHandoffTokens(),
                  let filteredScopes = self.filteredBootstrapHandoffScopes(role: issuance.role, scopes: issuance.scopes)
            else { return false }
            persistedScopes = filteredScopes
        } else {
            persistedScopes = issuance.scopes
        }
        return DeviceAuthStore.storeTokenResult(
            deviceId: deviceId,
            role: issuance.role,
            token: issuance.token,
            scopes: persistedScopes,
            gatewayID: deviceAuthGatewayID,
            expectedToken: expectedToken,
            onlyIfUnchanged: true).persisted
    }

    private func handleConnectResponse(
        _ res: ResponseFrame,
        identity: DeviceIdentity?,
        selectedAuth: SelectedConnectAuth,
        options: GatewayConnectOptions,
        connectionGeneration: UInt64) async throws
        -> (receivedRoles: Set<String>, persistedRoles: Set<String>, hello: HelloOk)
    {
        let role = options.role
        let deviceAuthGatewayID = options.deviceAuthGatewayID
        if res.ok == false {
            let details = gatewayErrorDetails(res.error)
            throw GatewayConnectAuthError(
                message: res.error?.message ?? "gateway connect failed",
                detailCode: details["code"]?.value as? String,
                canRetryWithDeviceToken: details["canRetryWithDeviceToken"]?.value as? Bool ?? false,
                recommendedNextStep: details["recommendedNextStep"]?.value as? String,
                requestId: details["requestId"]?.value as? String,
                detailsReason: details["reason"]?.value as? String,
                ownerRaw: details["owner"]?.value as? String,
                titleOverride: details["title"]?.value as? String,
                userMessageOverride: details["userMessage"]?.value as? String,
                actionLabel: details["actionLabel"]?.value as? String,
                actionCommand: details["actionCommand"]?.value as? String,
                docsURLString: details["docsUrl"]?.value as? String,
                retryableOverride: details["retryable"]?.value as? Bool,
                pauseReconnectOverride: details["pauseReconnect"]?.value as? Bool,
                clientMinProtocol: gatewayIntValue(details["clientMinProtocol"]?.value),
                clientMaxProtocol: gatewayIntValue(details["clientMaxProtocol"]?.value),
                expectedProtocol: gatewayIntValue(details["expectedProtocol"]?.value),
                minimumProbeProtocol: gatewayIntValue(details["minimumProbeProtocol"]?.value))
        }
        guard let payload = res.payload else {
            throw Self.failure(1, "connect failed (missing payload)")
        }
        let payloadData = try self.encoder.encode(payload)
        let ok = try decoder.decode(HelloOk.self, from: payloadData)
        if let tick = ok.policy["tickIntervalMs"]?.doubleValue {
            self.tickIntervalMs = tick
        }
        let auth = ok.auth
        var receivedRoles = Set<String>()
        var persistedRoles = Set<String>()
        if let deviceToken = auth["deviceToken"]?.stringValue {
            let authRole = auth["role"]?.stringValue ?? role
            receivedRoles.insert(authRole)
            let helloScopes = auth["scopes"]?.arrayValue?.compactMap(\.stringValue) ?? []
            let sameStoredToken = authRole == role && deviceToken == selectedAuth.storedToken
            // Hello scopes describe this socket. Reissuing the stored token must not narrow its reusable grant.
            let scopes = sameStoredToken ? (selectedAuth.storedScopes ?? helloScopes) : helloScopes
            if let identity, options.allowsDeviceAuthPersistence, self.persistIssuedDeviceToken(
                authSource: self.lastAuthSource,
                deviceId: identity.deviceId,
                issuance: (role: authRole, token: deviceToken, scopes: scopes),
                deviceAuthGatewayID: deviceAuthGatewayID,
                expectedToken: selectedAuth.observedTokens[authRole])
            {
                persistedRoles.insert(authRole)
            }
        }
        if let tokenEntries = auth["deviceTokens"]?.arrayValue {
            for entry in tokenEntries {
                guard let rawEntry = entry.dictionaryValue,
                      let deviceToken = rawEntry["deviceToken"]?.stringValue,
                      let authRole = rawEntry["role"]?.stringValue
                else {
                    continue
                }
                let scopes = rawEntry["scopes"]?.arrayValue?.compactMap(\.stringValue) ?? []
                receivedRoles.insert(authRole)
                if let identity, options.allowsDeviceAuthPersistence,
                   self.persistIssuedDeviceToken(
                       authSource: .bootstrapToken,
                       deviceId: identity.deviceId,
                       issuance: (role: authRole, token: deviceToken, scopes: scopes),
                       deviceAuthGatewayID: deviceAuthGatewayID,
                       expectedToken: selectedAuth.observedTokens[authRole])
                {
                    persistedRoles.insert(authRole)
                }
            }
        }
        self.acceptedHTTPBearer = (connectionGeneration, selectedAuth.httpResourceBearer(hello: ok, role: role))
        self.lastTick = Date()
        // Keep arbitrary push/lifecycle callbacks off the connect critical path.
        // Clients needing immediate hello state get a dedicated short admission.
        if self.connectionGeneration == connectionGeneration,
           self.disconnectedConnectionGeneration != connectionGeneration
        {
            await self.connectSnapshotAdmissionHandler?(ok, connectionGeneration)
        }
        return (receivedRoles, persistedRoles, ok)
    }

    private func deliverPushIfCurrent(
        _ push: GatewayPush,
        connectionGeneration: UInt64) async
    {
        guard self.connectionGeneration == connectionGeneration,
              self.disconnectedConnectionGeneration != connectionGeneration
        else { return }
        await self.pushHandler?(push, connectionGeneration)
    }

    public func currentDeviceAuthRoles() -> (received: Set<String>, persisted: Set<String>) {
        // Missing issuance and failed storage need different recovery guidance. Only
        // persisted roles may authorize reconnecting with stored device credentials.
        (self.receivedDeviceAuthRoles, self.persistedDeviceAuthRoles)
    }
}

// MARK: - Messages and requests

extension GatewayChannelActor {
    private func listen(connectionGeneration: UInt64) {
        guard self.isConnected(connectionGeneration: connectionGeneration) else { return }
        self.task?.receive { [weak self] result in
            guard let self else { return }
            switch result {
            case let .failure(err):
                Task {
                    await self.handleReceiveFailure(
                        err,
                        connectionGeneration: connectionGeneration)
                }
            case let .success(msg):
                Task {
                    await self.handle(msg, connectionGeneration: connectionGeneration)
                    await self.listen(connectionGeneration: connectionGeneration)
                }
            }
        }
    }

    private func handleReceiveFailure(
        _ err: Error,
        connectionGeneration: UInt64) async
    {
        guard self.connectionGeneration == connectionGeneration,
              self.disconnectedConnectionGeneration != connectionGeneration
        else { return }
        let wrapped = self.wrap(err, context: "gateway receive")
        self.logger.error("gateway ws receive failed \(wrapped.localizedDescription, privacy: .public)")
        await self.transitionToDisconnected(
            reason: "receive failed: \(wrapped.localizedDescription)",
            error: wrapped,
            connectionGeneration: connectionGeneration,
            shouldReconnect: true)
    }

    private func transitionToDisconnected(
        reason: String,
        error: Error,
        connectionGeneration: UInt64,
        shouldReconnect: Bool,
        recoveringFromKeepalive: Bool = false) async
    {
        guard self.connectionGeneration == connectionGeneration,
              self.disconnectedConnectionGeneration != connectionGeneration
        else { return }

        // Claim this socket's transition before cancellation can deliver another
        // receive failure. Only the owner notifies lifecycle cleanup or reconnects.
        self.disconnectedConnectionGeneration = connectionGeneration
        self.connected = false
        self.liveTextProjection.reset()
        self.presenceProjection.reset()
        self.acceptedHTTPBearer = nil
        let disconnectedTask = self.task
        self.task = nil
        disconnectedTask?.cancel(with: .goingAway, reason: nil)
        // Refuse reconnect until cleanup finishes, retaining the cause so callers
        // can distinguish a retryable transport loss from an authoritative rejection.
        self.disconnectError = error
        // Lifecycle callbacks may be awaiting an RPC on this same socket. Release
        // those continuations before the callback barrier, or disconnect cycles.
        self.failPending(error, socketLost: shouldReconnect)
        await self.disconnectHandler?(reason, connectionGeneration)
        self.disconnectError = nil

        guard shouldReconnect,
              self.shouldReconnect,
              self.connectionGeneration == connectionGeneration
        else { return }
        self.connectFailureBackoff.recoveringFromKeepalive = recoveringFromKeepalive
        self.connectFailureBackoff.record(
            error: error,
            pendingDeviceTokenRetry: self.pendingDeviceTokenRetry,
            supportedProtocols: self.supportedProtocols)
        self.scheduleReconnect()
    }

    private func isConnected(connectionGeneration: UInt64) -> Bool {
        self.connected &&
            self.connectionGeneration == connectionGeneration &&
            self.disconnectedConnectionGeneration != connectionGeneration
    }

    private func handle(
        _ msg: URLSessionWebSocketTask.Message,
        connectionGeneration: UInt64) async
    {
        guard self.isConnected(connectionGeneration: connectionGeneration) else { return }
        self.inboundFrameCount &+= 1
        guard let data = self.decodeMessageData(msg) else { return }
        guard let incoming = try? self.decoder.decode(IncomingFrame.self, from: data, configuration: self.pending)
        else {
            self.logger.error("gateway decode failed")
            return
        }
        let frame: GatewayFrame
        switch incoming {
        case let .encodedResponse(id):
            self.finishRequest(id: id, result: .success(.encoded(data)))
            return
        case let .frame(value):
            frame = value
        }
        switch frame {
        case let .res(res):
            self.finishRequest(id: res.id, result: .success(.frame(res)))
        case let .event(evt):
            if evt.event == "connect.challenge" { return }
            if let seq = evt.seq {
                if let last = lastSeq, seq > last + 1 {
                    if GatewayPush.event(evt).isTerminalChatEvent,
                       let terminal = self.liveTextProjection.project(evt)
                    {
                        await self.pushHandler?(.event(terminal), connectionGeneration)
                    }
                    // Terminal delivery can retire this socket while its callback is suspended.
                    guard self.isConnected(connectionGeneration: connectionGeneration) else { return }
                    await self.pushHandler?(
                        .seqGap(expected: last + 1, received: seq),
                        connectionGeneration)
                    let error = Self.failure(8, "gateway event sequence gap")
                    await self.transitionToDisconnected(
                        reason: error.localizedDescription,
                        error: error,
                        connectionGeneration: connectionGeneration,
                        shouldReconnect: true)
                    return
                }
                self.lastSeq = seq
            }
            if evt.event == "tick" { self.lastTick = Date() }
            guard let text = self.liveTextProjection.project(evt),
                  let projected = self.presenceProjection.project(text)
            else {
                let error = Self.failure(8, "gateway event baseline missing")
                await self.transitionToDisconnected(
                    reason: error.localizedDescription,
                    error: error,
                    connectionGeneration: connectionGeneration,
                    shouldReconnect: true)
                return
            }
            await self.pushHandler?(.event(projected), connectionGeneration)
        default:
            break
        }
    }

    private func connectHandshake(task: WebSocketTaskBox, connectionGeneration: UInt64) async throws -> HelloOk {
        let seconds = self.connectTimeoutSeconds
        let canBorrow = self.connectFailureBackoff.canBorrowCooldown(
            challengeSeconds: self.connectChallengeTimeoutSeconds,
            handshakeSeconds: seconds,
            pendingDeviceTokenRetry: self.pendingDeviceTokenRetry)
        // Install the readiness handle before either racer runs. Keep it through a late hello.
        let deadline = canBorrow ? Task { try await Task.sleep(for: .seconds(seconds)) } : nil
        self.recoveryHandshakeDeadline = deadline
        defer {
            deadline?.cancel()
            if self.connectionGeneration == connectionGeneration { self.recoveryHandshakeDeadline = nil }
        }
        return try await AsyncTimeout.withTimeout(
            seconds: seconds,
            sleep: { seconds in
                guard let deadline else { return try await Task.sleep(for: .seconds(seconds)) }
                do {
                    try await withTaskCancellationHandler { try await deadline.value } onCancel: { deadline.cancel() }
                } catch is CancellationError {
                    try Task.checkCancellation() // The operation won or the caller cancelled.
                    throw RetryAfterRecoveryWake()
                }
            },
            onTimeout: { URLError(.timedOut) },
            operation: { try await self.sendConnect(task: task, connectionGeneration: connectionGeneration) })
    }

    private func waitForConnectChallenge(
        task: WebSocketTaskBox,
        connectionGeneration: UInt64) async throws -> GatewayConnectChallenge
    {
        let normal = self.connectChallengeTimeoutSeconds
        // Reuse connectHandshake's decision. Auth selection may have spent the retry since then,
        // and borrowing without its readiness handle would wait the full handshake.
        let total = self.connectFailureBackoff.beginChallenge(
            timeoutSeconds: normal,
            handshakeTimeoutSeconds: self.connectTimeoutSeconds,
            allowBorrowing: self.recoveryHandshakeDeadline != nil)
        return try await AsyncTimeout.withTimeout(
            seconds: normal,
            sleep: { seconds in
                try await Task.sleep(for: .seconds(seconds))
                guard total > seconds, await self.connectFailureBackoff.isBorrowingCooldown() else { return }
                try await Task.sleep(for: .seconds(total - seconds))
            },
            onTimeout: { URLError(.timedOut) },
            operation: { [weak self] in
                guard let self else { throw CancellationError() }
                while true {
                    let msg = try await task.receive()
                    try await self.requireCurrentConnection(connectionGeneration)
                    guard let data = self.decodeMessageData(msg) else { continue }
                    guard let frame = try? self.decoder.decode(GatewayFrame.self, from: data) else { continue }
                    if case let .event(evt) = frame, evt.event == "connect.challenge" {
                        guard let payload = evt.payload?.value as? [String: ProtoAnyCodable],
                              let challenge = GatewayConnectChallenge(payload: payload)
                        else {
                            throw ConnectChallengeError.invalid
                        }
                        return challenge
                    }
                }
            })
    }

    private func waitForConnectResponse(
        reqId: String,
        task: WebSocketTaskBox,
        connectionGeneration: UInt64) async throws -> ResponseFrame
    {
        while true {
            let msg = try await task.receive()
            try self.requireCurrentConnection(connectionGeneration)
            guard let data = self.decodeMessageData(msg) else { continue }
            guard let frame = try? self.decoder.decode(GatewayFrame.self, from: data) else {
                throw Self.failure(1, "connect failed (invalid response)")
            }
            if case let .res(res) = frame, res.id == reqId {
                return res
            }
        }
    }

    private nonisolated func decodeMessageData(_ msg: URLSessionWebSocketTask.Message) -> Data? {
        return switch msg {
        case let .data(data): data
        case let .string(text): text.data(using: .utf8)
        @unknown default: nil
        }
    }

    private func startTickWatchdog(connectionGeneration: UInt64) {
        self.tickTask?.cancel()
        self.tickTask = Task { [weak self] in
            guard let self else { return }
            await self.watchTicks(connectionGeneration: connectionGeneration)
        }
    }

    private func watchTicks(connectionGeneration: UInt64) async {
        let tolerance = self.tickIntervalMs * 2
        while self.isConnected(connectionGeneration: connectionGeneration) {
            guard await self.sleepUnlessCancelled(nanoseconds: UInt64(tolerance * 1_000_000)) else { return }
            guard self.isConnected(connectionGeneration: connectionGeneration) else { return }
            if let last = self.lastTick {
                let delta = Date().timeIntervalSince(last) * 1000
                if delta > tolerance {
                    self.logger.error("gateway tick missed; reconnecting")
                    let error = Self.failure(4, "gateway tick missed; reconnecting")
                    await self.transitionToDisconnected(
                        reason: error.localizedDescription,
                        error: error,
                        connectionGeneration: connectionGeneration,
                        shouldReconnect: true)
                    return
                }
            }
        }
    }

    private func scheduleReconnect() {
        guard self.shouldReconnect, !self.reconnectPausedForAuthFailure, self.reconnectTask == nil else { return }
        self.reconnectTask = Task { [weak self] in
            await self?.reconnect()
        }
    }

    private func reconnect() async {
        defer { self.reconnectTask = nil }
        while self.shouldReconnect, !self.connected, !self.reconnectPausedForAuthFailure, !Task.isCancelled {
            do {
                try await self.connect()
            } catch {
                if await self.recordAutomaticReconnectFailure(error, context: "gateway reconnect") { return }
            }
        }
    }

    private func recordAutomaticReconnectFailure(_ error: Error, context: String) async -> Bool {
        if self.shouldPauseReconnectAfterAuthFailure(error) {
            self.reconnectPausedForAuthFailure = true
            let failure = error.localizedDescription
            self.logger.error(
                "\(context, privacy: .public) paused for non-recoverable auth failure \(failure, privacy: .public)")
            return true
        }
        let wrapped = self.wrap(error, context: context)
        self.logger.error("\(context, privacy: .public) failed \(wrapped.localizedDescription, privacy: .public)")
        if let tlsError = wrapped as? GatewayTLSValidationError {
            await self.reconnectTLSFailureHandler?(tlsError)
        }
        return false
    }

    private func shouldRetryWithStoredDeviceToken(
        error: Error,
        explicitGatewayToken: String?,
        storedToken: String?,
        attemptedDeviceTokenRetry: Bool) -> Bool
    {
        guard !self.deviceTokenRetryBudgetUsed, !attemptedDeviceTokenRetry,
              explicitGatewayToken != nil, storedToken != nil,
              self.isTrustedDeviceRetryEndpoint(),
              let authError = error as? GatewayConnectAuthError
        else { return false }
        return authError.canRetryWithDeviceToken
    }

    /// Returns the stored device token when it was sent as the only credential and the gateway
    /// rejected it. The gateway cannot tell a stored device token from a shared token in
    /// `auth.token`, so it may report either mismatch code.
    private static func rejectedStoredDeviceTokenOnlyAuth(
        selectedAuth: SelectedConnectAuth,
        explicitGatewayToken: String?,
        error: Error) -> String?
    {
        guard explicitGatewayToken == nil,
              selectedAuth.authDeviceToken == nil,
              let storedToken = selectedAuth.storedToken,
              selectedAuth.authToken == storedToken,
              let detail = (error as? GatewayConnectAuthError)?.detail,
              detail == .authTokenMismatch || detail == .authDeviceTokenMismatch ||
              detail == .authDeviceTokenStale || detail == .authDeviceTokenLegacy
        else { return nil }
        return storedToken
    }

    private func shouldPauseReconnectAfterAuthFailure(_ error: Error) -> Bool {
        if error is GatewayExternalAuthorizationError { return true }
        if let proxyError = error as? GatewayProxyLoginError { return !proxyError.retryable }
        guard let authError = error as? GatewayConnectAuthError else {
            return false
        }
        return authError.isProtocolMismatch(supportedProtocols: self.supportedProtocols) ||
            authError.isNonRecoverable ||
            (authError.detail == .authTokenMismatch &&
                self.deviceTokenRetryBudgetUsed && !self.pendingDeviceTokenRetry)
    }

    /// Rejections of the caller's own token or password stay final until the credentials change.
    /// A rejected stored device token was already cleared, and pairing approval, rate-limit
    /// lockouts and server-side setup can change without the client, so requests may still
    /// reconnect after those pauses.
    private func finalCredentialRejection(_ error: Error) -> GatewayConnectAuthError? {
        guard let authError = error as? GatewayConnectAuthError else { return nil }
        switch authError.detail {
        case .authTokenMismatch where self.token?.trimmedNonEmpty != nil,
             .authPasswordMismatch where self.password?.trimmedNonEmpty != nil:
            return authError
        default:
            return nil
        }
    }

    /// True while requests on this channel fail with the last credential rejection instead of
    /// reconnecting. Owners use it to skip their own retry and recovery paths.
    public var rejectedCredentialsAreFinal: Bool {
        self.finalCredentialRejection != nil
    }

    private func isTrustedDeviceRetryEndpoint() -> Bool {
        guard let host = self.url.host?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !host.isEmpty
        else {
            return false
        }
        if Self.isTrustedDeviceRetryLoopbackHost(host) {
            return true
        }
        if self.url.scheme?.lowercased() == "wss",
           let trust = self.session as? GatewayDeviceTokenRetryTrustProviding
        {
            return trust.allowsDeviceTokenRetryAuth
        }
        return false
    }

    private static func isTrustedDeviceRetryLoopbackHost(_ host: String) -> Bool {
        let normalized = LoopbackHost.normalizedHost(host)
        if normalized == "0.0.0.0" || normalized == "::" {
            return false
        }
        return LoopbackHost.isLoopbackHost(normalized)
    }

    private nonisolated func sleepUnlessCancelled(nanoseconds: UInt64) async -> Bool {
        do {
            try await Task.sleep(nanoseconds: nanoseconds)
        } catch {
            return false
        }
        return !Task.isCancelled
    }

    public func request(
        method: String,
        params: [String: AnyCodable]?,
        timeoutMs: Double? = nil) async throws -> Data
    {
        try await self.request(
            method: method,
            params: params,
            timeoutMs: timeoutMs,
            responseFormat: .payload)
    }

    /// Sends a request only on an already-connected physical socket. Unlike
    /// the unbound request above, a stale generation never reconnects.
    public func request(
        method: String,
        params: [String: AnyCodable]?,
        timeoutMs: Double? = nil,
        ifCurrentConnectionGeneration expectedGeneration: UInt64,
        reportSocketLoss: Bool = false) async throws -> Data
    {
        try await self.request(
            method: method,
            params: params,
            timeoutMs: timeoutMs,
            ifCurrentConnectionGeneration: expectedGeneration,
            reportSocketLoss: reportSocketLoss,
            responseFormat: .payload)
    }

    func request(
        method: String,
        params: [String: AnyCodable]?,
        timeoutMs: Double?,
        ifCurrentConnectionGeneration expectedGeneration: UInt64? = nil,
        reportSocketLoss: Bool = false,
        responseFormat: ResponseFormat) async throws -> Data
    {
        if expectedGeneration == nil {
            try Task.checkCancellation()
            // A request is not a reconnect decision: resending rejected credentials only feeds the
            // gateway's auth rate limit. Explicit connect() and new credentials still reconnect.
            if let finalCredentialRejection { throw finalCredentialRejection }
            try await self.connect()
            try Task.checkCancellation()
        }
        let generation = expectedGeneration ?? self.connectionGeneration
        guard self.isConnected(connectionGeneration: generation),
              let task = self.task,
              task.state == .running
        else {
            if expectedGeneration != nil { throw CancellationError() }
            throw Self.failure(5, "gateway socket unavailable")
        }
        return try await self.request(
            method: method,
            params: params,
            timeoutMs: timeoutMs,
            task: task,
            connectionGeneration: generation,
            reportSocketLoss: reportSocketLoss,
            responseFormat: responseFormat)
    }

    /// The generation is usable as a lease only while its socket is live.
    public func currentConnectionGeneration() -> UInt64? {
        let generation = self.connectionGeneration
        guard self.isConnected(connectionGeneration: generation),
              self.task?.state == .running
        else { return nil }
        return generation
    }

    private func request(
        method: String,
        params: [String: AnyCodable]?,
        timeoutMs: Double?,
        task: WebSocketTaskBox,
        connectionGeneration: UInt64,
        reportSocketLoss: Bool,
        responseFormat: ResponseFormat) async throws -> Data
    {
        // Zero leaves terminal-operation deadlines to the Gateway owner.
        let effectiveTimeout = Self.resolveRequestTimeoutMs(timeoutMs, defaultMs: self.defaultRequestTimeoutMs)
        let payload = try self.encodeRequest(method: method, params: params, kind: "request")
        let cancellationGate = Mutex(false)
        let response: RequestResponse
        do {
            response = try await withTaskCancellationHandler {
                try Task.checkCancellation()
                return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<
                    RequestResponse,
                    Error,
                >) in
                    guard !cancellationGate.withLock({ $0 }) else {
                        cont.resume(throwing: CancellationError())
                        return
                    }
                    var request = PendingRequest(
                        continuation: cont, responseFormat: responseFormat, reportSocketLoss: reportSocketLoss)
                    if let effectiveTimeout {
                        request.timeoutTask = Task { [weak self] in
                            guard let self else { return }
                            guard await self.sleepUnlessCancelled(
                                nanoseconds: UInt64(effectiveTimeout * 1_000_000))
                            else { return }
                            let error = Self.failure(5, "gateway request timed out after \(Int(effectiveTimeout))ms")
                            await self.finishRequest(id: payload.id, result: .failure(error))
                        }
                    }
                    self.pending[payload.id] = request
                    let transportLifetime = request.transportLifetime
                    Task {
                        guard !cancellationGate.withLock({ $0 }) else {
                            self.finishRequest(id: payload.id, result: .failure(CancellationError()))
                            return
                        }
                        do {
                            try await task.sendRequest(.data(payload.data), lifetime: transportLifetime)
                        } catch is CancellationError {
                            // Cancellation owns only this request. Treating it as socket loss
                            // starts disconnect cleanup and can reject an immediate safe retry.
                            self.finishRequest(id: payload.id, result: .failure(CancellationError()))
                        } catch {
                            let wrapped = self.wrap(error, context: "gateway send \(method)")
                            await self.transitionToDisconnected(
                                reason: "send failed: \(wrapped.localizedDescription)",
                                error: wrapped,
                                connectionGeneration: connectionGeneration,
                                shouldReconnect: true)
                        }
                    }
                }
            } onCancel: {
                cancellationGate.withLock { $0 = true }
                Task { await self.finishRequest(id: payload.id, result: .failure(CancellationError())) }
            }
        } catch {
            #if DEBUG
            if let testRequestResumedHandler {
                await testRequestResumedHandler()
            }
            #endif
            try Task.checkCancellation()
            throw error
        }
        #if DEBUG
        if let testRequestResumedHandler {
            await testRequestResumedHandler()
        }
        #endif
        try Task.checkCancellation()
        let frame: ResponseFrame
        switch response {
        case let .encoded(data): return data
        case let .frame(value): frame = value
        }
        if frame.ok == false {
            let code = frame.error?.code
            let msg = frame.error?.message
            let details = gatewayErrorDetails(frame.error)
            throw GatewayResponseError(
                method: method, code: code, message: msg, details: details, retryable: frame.error?.retryable)
        }
        if let payload = frame.payload {
            // Encode back to JSON with Swift's encoder to preserve types and avoid ObjC bridging exceptions.
            return try self.encoder.encode(payload)
        }
        return Data() // Should not happen, but tolerate empty payloads.
    }

    public func send(method: String, params: [String: AnyCodable]?) async throws {
        try Task.checkCancellation()
        try await self.connect()
        try Task.checkCancellation()
        try await self.send(
            method: method,
            params: params,
            connectionGeneration: self.connectionGeneration)
    }

    /// Sends only on the socket generation that decoded the owning work. Unlike
    /// the unbound send above, this never reconnects: a stale invoke result must
    /// be dropped instead of crossing onto a replacement socket.
    public func send(
        method: String,
        params: [String: AnyCodable]?,
        ifCurrentConnectionGeneration expectedGeneration: UInt64) async throws
    {
        guard self.isConnected(connectionGeneration: expectedGeneration) else {
            throw CancellationError()
        }
        try await self.send(
            method: method,
            params: params,
            connectionGeneration: expectedGeneration)
    }

    private func send(
        method: String,
        params: [String: AnyCodable]?,
        connectionGeneration: UInt64) async throws
    {
        try Task.checkCancellation()
        let payload = try self.encodeRequest(method: method, params: params, kind: "send")
        guard let task = self.task else {
            throw Self.failure(5, "gateway socket unavailable")
        }
        do {
            try Task.checkCancellation()
            try await task.send(.data(payload.data))
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            let wrapped = self.wrap(error, context: "gateway send \(method)")
            await self.transitionToDisconnected(
                reason: "send failed: \(wrapped.localizedDescription)",
                error: wrapped,
                connectionGeneration: connectionGeneration,
                shouldReconnect: true)
            throw wrapped
        }
    }

    private nonisolated static func failure(_ code: Int, _ message: String) -> NSError {
        NSError(domain: "Gateway", code: code, userInfo: [NSLocalizedDescriptionKey: message])
    }

    /// Wrap low-level URLSession/WebSocket errors with context so UI can surface them.
    private func wrap(_ error: Error, context: String) -> Error {
        if error is CancellationError ||
            error is RetryAfterRecoveryWake ||
            error is OpenClawNativeStateError ||
            error is GatewayConnectAuthError ||
            error is GatewayExternalAuthorizationError ||
            error is GatewayProxyLoginError ||
            error is GatewayResponseError ||
            error is GatewayDecodingError ||
            error is GatewayTLSValidationError
        {
            return error
        }
        if error is URLError,
           let failure = (self.session as? GatewayTLSFailureProviding)?.consumeLastTLSFailure()
        {
            return GatewayTLSValidationError(failure: failure, context: context)
        }
        let ns = error as NSError
        let fallback = error is URLError ? "cancelled" : "unknown"
        let desc = ns.localizedDescription.isEmpty ? fallback : ns.localizedDescription
        var userInfo = ns.userInfo
        // Keep the producer's causal chain and metadata; only presentation gains context.
        userInfo[NSLocalizedDescriptionKey] = "\(context): \(desc)"
        return NSError(domain: ns.domain, code: ns.code, userInfo: userInfo)
    }

    private func encodeRequest(
        method: String,
        params: [String: AnyCodable]?,
        kind: String) throws -> (id: String, data: Data)
    {
        let id = UUID().uuidString
        // Encode request using the generated models to avoid JSONSerialization/ObjC bridging pitfalls.
        let paramsObject = params.map(ProtoAnyCodable.init)
        let frame = RequestFrame(
            type: "req",
            id: id,
            method: method,
            params: paramsObject)
        do {
            let data = try self.encoder.encode(frame)
            return (id: id, data: data)
        } catch {
            let failure = error.localizedDescription
            self.logger.error(
                "gateway \(kind) encode failed \(method, privacy: .public) error=\(failure, privacy: .public)")
            throw error
        }
    }

    private func failPending(_ error: Error, socketLost: Bool = false) {
        for (id, request) in self.pending {
            let failure = socketLost && request.reportSocketLoss ? GatewayRequestSocketLost() : error
            self.finishRequest(id: id, result: .failure(failure))
        }
    }

    private func finishRequest(id: String, result: Result<RequestResponse, Error>) {
        guard let request = self.pending.removeValue(forKey: id) else { return }
        // A deadline belongs to its pending request, including after caller cancellation or disconnect.
        request.timeoutTask?.cancel()
        request.transportLifetime.finish()
        request.continuation.resume(with: result)
    }

    private func cancelConnectWaiter(id: UUID) {
        guard let waiter = self.connectWaiters.removeValue(forKey: id) else { return }
        waiter.resume(throwing: CancellationError())
    }
}
