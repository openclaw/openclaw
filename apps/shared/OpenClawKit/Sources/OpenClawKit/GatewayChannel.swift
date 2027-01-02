import CryptoKit
import Foundation
import OpenClawNativeState
import OpenClawProtocol
import OSLog
import Synchronization

private typealias ProtoAnyCodable = OpenClawProtocol.AnyCodable

public actor GatewayChannelActor {
    @TaskLocal package static var preparingChatSend = false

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
    private var lastHandshakeProgressAt: ContinuousClock.Instant?
    private var handshakeBorrowsCooldown = false
    private struct RetryAfterRecoveryWake: LocalizedError {
        var errorDescription: String? {
            "gateway route became ready; retrying connection"
        }
    }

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
    private var singleConnection = false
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
    private let keepaliveIntervalSeconds: Double = 15.0
    private static let keepaliveMissLimit = 2
    private static let handshakeStallThreshold: Duration = .seconds(1)
    private let networkPathUpdates: (@Sendable () -> AsyncStream<GatewayNetworkPath>)?
    private var networkPathTask: Task<Void, Never>?
    private var networkPathSettleTask: Task<Void, Never>?
    private var networkPathProbeGeneration: UInt64?
    private var networkPathTracker = GatewayNetworkPathTracker()
    var networkPathSettleDuration: Duration = .seconds(1)
    var networkPathProbeTimeout: Duration = .seconds(5)
    private var tickTask: Task<Void, Never>?
    private var keepaliveTask: Task<Void, Never>?
    private var activePing: (generation: UInt64, inbound: UInt64, task: Task<Void, Error>)?
    private var inboundFrameCount: UInt64 = 0
    private var pendingDeviceTokenRetry = false
    private var deviceTokenRetryBudgetUsed = false
    private var receivedDeviceAuthRoles = Set<String>()
    private var persistedDeviceAuthRoles = Set<String>()
    private var reconnectPausedForAuthFailure = false
    private var finalCredentialRejection: GatewayConnectAuthError?
    private let defaultRequestTimeoutMs: Double = 15000
    private let extraHeadersProvider: (@Sendable () async throws -> [String: String])?
    private let connectSnapshotAdmissionHandler: (@Sendable (HelloOk, UInt64) async -> Void)?
    private let pushHandler: (@Sendable (GatewayPush, UInt64) async -> Void)?
    private var connectOptions: GatewayConnectOptions?
    private var helloFeatures: [String: ProtoAnyCodable]?
    private var disableFeatureCatalog = false
    private var negotiatesFeatureCatalog: Bool {
        self.connectOptions?.role == "operator" && self.connectOptions?.clientId == "openclaw-ios" &&
            !self.disableFeatureCatalog
    }

    private let disconnectHandler: (@Sendable (String, UInt64) async -> Void)?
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

    private func waitForRecovery(_ duration: Duration) async -> Bool {
        do {
            #if DEBUG
            try await self.testRecoverySleep(duration)
            #else
            try await Task.sleep(for: duration)
            #endif
            return !Task.isCancelled
        } catch { return false }
    }

    private func settleNetworkPath(_ path: GatewayNetworkPath) async {
        guard await self.waitForRecovery(self.networkPathSettleDuration) else { return }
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
                let before = self.inboundFrameCount
                try await task.sendPing(timeout: self.networkPathProbeTimeout) {
                    await self.inboundFrameCount != before
                }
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
                return
            }
            self.recordPong(generation: generation)
        } else if self.reconnectTask != nil {
            self.clearConnectFailureBackoff()
        }
    }

    public func clearConnectFailureBackoff() {
        if self.connectFailureBackoff.isBorrowingCooldown() { self.recoveryHandshakeDeadline?.cancel() }
        self.connectFailureBackoff.resetDelay()
        self.connectFailureBackoffWaitTask?.cancel()
    }

    @discardableResult
    public func recoverAfterSuspension(replacing unresponsiveGeneration: UInt64?) async -> Bool {
        guard self.shouldReconnect, !self.reconnectPausedForAuthFailure else { return true }
        if self.connected {
            guard let unresponsiveGeneration,
                  self.isConnected(connectionGeneration: unresponsiveGeneration) else { return false }
            let failure = Self.failure(12, "gateway socket unresponsive after returning to the app")
            self.logger.error("gateway socket unresponsive after returning to the app; reconnecting")
            await self.transitionToDisconnected(
                reason: failure.localizedDescription,
                error: failure,
                connectionGeneration: unresponsiveGeneration,
                shouldReconnect: true)
        } else if let lastHandshakeProgressAt {
            if .now - lastHandshakeProgressAt > Self.handshakeStallThreshold {
                self.recoveryHandshakeDeadline?.cancel()
            } else if self.connectFailureBackoff.isBorrowingCooldown() {
                return true
            }
        }
        self.clearConnectFailureBackoff()
        return true
    }

    private var workerEdgeCredentials: [String: String]?

    func currentWorkerEdgeCredentials() -> [String: String]? {
        self.workerEdgeCredentials
    }

    private func makeUpgradeRequest() async throws -> URLRequest {
        self.workerEdgeCredentials = nil
        var request = URLRequest(url: self.url)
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

    public func connectOnce() async throws -> UInt64 {
        guard self.connectionGeneration == 0, self.connectAttemptTask == nil, !self.singleConnection else {
            throw CancellationError()
        }
        self.singleConnection = true
        try await self.connect()
        guard let generation = self.currentConnectionGeneration() else { throw CancellationError() }
        return generation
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
            await self.transitionToDisconnected(
                reason: staleError.localizedDescription,
                error: staleError,
                connectionGeneration: staleGeneration,
                shouldReconnect: false)
            guard self.shouldReconnect else { throw CancellationError() }
        }

        let request: URLRequest
        do {
            request = try await self.makeUpgradeRequest()
        } catch let error as GatewayExternalAuthorizationError {
            self.reconnectPausedForAuthFailure = true
            throw error
        }
        try Task.checkCancellation()
        guard self.shouldReconnect else { throw CancellationError() }
        if let disconnectError { throw disconnectError }
        self.task?.cancel(with: .goingAway, reason: nil)
        let (connectTask, connectionGeneration) = try self.socketAdmission.withLock { allowed in
            guard allowed else { throw CancellationError() }
            if self.singleConnection { allowed = false }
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

    private func recordPong(generation: UInt64) {
        if self.isConnected(connectionGeneration: generation) { self.inboundFrameCount &+= 1 }
    }

    private func ping(_ task: WebSocketTaskBox, generation: UInt64) async throws {
        if let activePing, activePing.generation == generation {
            guard activePing.inbound == self.inboundFrameCount else { return }
            let deadline = ContinuousClock.now + WebSocketTaskBox.pingTimeout
            do {
                return try await activePing.task.value
            } catch {
                let remaining = ContinuousClock.now.duration(to: deadline)
                if remaining > .zero, await !self.waitForRecovery(remaining) { return }
                throw error
            }
        }
        let ping = Task {
            try await task.sendPing(timeout: WebSocketTaskBox.pingTimeout, onLatePong: { [weak self] in
                Task { await self?.recordPong(generation: generation) }
            })
        }
        self.activePing = (generation, self.inboundFrameCount, ping)
        defer {
            if self.activePing?.generation == generation { self.activePing = nil }
        }
        try await ping.value
        self.recordPong(generation: generation)
    }

    private func checkSilentSend(id: String, generation: UInt64) async {
        while self.pending[id] != nil, self.isConnected(connectionGeneration: generation) {
            let before = self.inboundFrameCount
            guard await self.waitForRecovery(WebSocketTaskBox.pingTimeout / 2),
                  self.pending[id] != nil, self.isConnected(connectionGeneration: generation),
                  let task = self.task else { return }
            guard self.inboundFrameCount == before, self.networkPathProbeGeneration != generation else { continue }
            do {
                try await self.ping(task, generation: generation)
            } catch {
                guard !Task.isCancelled, self.isConnected(connectionGeneration: generation),
                      self.shouldReconnect, !self.reconnectPausedForAuthFailure else { return }
                guard self.inboundFrameCount == before, self.networkPathProbeGeneration != generation else { continue }
                let failure = Self.failure(10, "gateway socket unresponsive after a chat send")
                await self.transitionToDisconnected(
                    reason: failure.localizedDescription,
                    error: failure,
                    connectionGeneration: generation,
                    shouldReconnect: true,
                    recoveringFromKeepalive: true)
                return
            }
        }
    }

    private func keepaliveLoop(connectionGeneration: UInt64) async {
        var misses = 0
        var inboundBeforePing = self.inboundFrameCount
        while self.shouldReconnect {
            guard await self.sleepBeforeKeepalive() else { return }
            guard self.shouldReconnect, self.isConnected(connectionGeneration: connectionGeneration) else { return }
            guard let task = self.task else { continue }
            if self.inboundFrameCount != inboundBeforePing { misses = 0 }
            inboundBeforePing = self.inboundFrameCount
            do {
                try await self.ping(task, generation: connectionGeneration)
                misses = 0
            } catch {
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
        var caps = options.caps
        if role == "operator" {
            caps += ["presence-deltas", "health-summary", "question-form-message"]
        }
        if self.negotiatesFeatureCatalog {
            let capability = "hello-feature-catalog-v1"
            caps.append(capability)
            if let revision = self.helloFeatures?["catalogRevision"]?.stringValue {
                caps.append("\(capability):\(revision)")
            }
        }
        var params: [String: ProtoAnyCodable] = [
            "minProtocol": ProtoAnyCodable(protocols.lowerBound),
            "maxProtocol": ProtoAnyCodable(protocols.upperBound),
            "client": ProtoAnyCodable(client),
            "caps": ProtoAnyCodable(caps),
            "locale": ProtoAnyCodable(primaryLocale),
            "userAgent": ProtoAnyCodable(ProcessInfo.processInfo.operatingSystemVersionString),
            "role": ProtoAnyCodable(role),
            "scopes": ProtoAnyCodable(scopes),
        ]
        self.applyConnectAuth(
            selectedAuth,
            deviceId: identity?.deviceId,
            connectionGeneration: connectionGeneration,
            to: &params)
        let connectChallenge = try await self.waitForConnectChallenge(
            task: task, connectionGeneration: connectionGeneration)
        try self.requireCurrentConnection(connectionGeneration)
        self.lastHandshakeProgressAt = .now
        self.connectFailureBackoff.receivedChallenge()
        options.applyOptionalConnectParams(to: &params, challenge: connectChallenge)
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
        let shouldUseDeviceRetryToken =
            options.includeDeviceIdentity && self.pendingDeviceTokenRetry &&
            !requestedScopesExceedStoredToken && storedToken != nil && explicitToken != nil &&
            self.isTrustedDeviceRetryEndpoint()
        let authToken =
            explicitToken ??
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
            var rejection = GatewayConnectAuthError(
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
            rejection.retryAfterMs = details["retryAfterMs"]?.doubleValue
            throw rejection
        }
        guard var payload = res.payload else {
            throw Self.failure(1, "connect failed (missing payload)")
        }
        if var hello = payload.dictionaryValue, let features = hello["features"]?.dictionaryValue,
           features["catalogUnchanged"]?.boolValue == true
        {
            guard let cached = self.helloFeatures, let revision = cached["catalogRevision"]?.stringValue,
                  revision == features["catalogRevision"]?.stringValue
            else {
                self.helloFeatures = nil
                self.disableFeatureCatalog = true
                throw Self.failure(1, "connect failed (unknown feature catalog revision)")
            }
            hello["features"] = ProtoAnyCodable(cached)
            payload = ProtoAnyCodable(hello)
        }
        let payloadData = try self.encoder.encode(payload)
        let ok = try decoder.decode(HelloOk.self, from: payloadData)
        if self.negotiatesFeatureCatalog {
            self.helloFeatures = ok.features["catalogRevision"]?.stringValue?.isEmpty == false ? ok.features : nil
        }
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

        self.disconnectedConnectionGeneration = connectionGeneration
        self.connected = false
        self.liveTextProjection.reset()
        self.presenceProjection.reset()
        self.acceptedHTTPBearer = nil
        let disconnectedTask = self.task
        self.task = nil
        disconnectedTask?.cancel(with: .goingAway, reason: nil)
        self.disconnectError = error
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
            if evt.event == "shutdown" {
                let restartExpectedMs = evt.payload?.dictionaryValue?["restartExpectedMs"]?.doubleValue
                self.connectFailureBackoff.restartAnnounced = restartExpectedMs != nil
            }
            guard let text = self.liveTextProjection.project(evt),
                  let presence = self.presenceProjection.project(text),
                  let projected = Self.restoreSessionFields(presence, caps: self.connectOptions?.caps ?? [])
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

    static func restoreSessionFields(_ event: EventFrame, caps: [String]) -> EventFrame? {
        guard event.event == "sessions.changed" || event.event == "session.message",
              caps.contains(OpenClawGatewayClientCapability.sessionEventFieldRefs),
              !caps.contains("session-row-deltas"),
              var payload = event.payload?.dictionaryValue,
              let refs = payload["sessionFieldRefs"]
        else { return event }
        guard let indices = refs.arrayValue, let row = payload["session"]?.dictionaryValue else { return nil }
        let fields = row.keys.sorted { $0.utf16.lexicographicallyPrecedes($1.utf16) }
        for ref in indices {
            guard let index = ref.intValue, fields.indices.contains(index),
                  payload[fields[index]] == nil
            else { return nil }
            payload[fields[index]] = row[fields[index]]
        }
        payload.removeValue(forKey: "sessionFieldRefs")
        return EventFrame(
            type: event.type,
            event: event.event,
            payload: ProtoAnyCodable(payload),
            seq: event.seq,
            stateversion: event.stateversion,
            recipientprofileid: event.recipientprofileid)
    }

    private func connectHandshake(task: WebSocketTaskBox, connectionGeneration: UInt64) async throws -> HelloOk {
        let seconds = self.connectTimeoutSeconds
        let canBorrow = self.connectFailureBackoff.canBorrowCooldown(
            challengeSeconds: self.connectChallengeTimeoutSeconds,
            handshakeSeconds: seconds,
            pendingDeviceTokenRetry: self.pendingDeviceTokenRetry)
        let deadline = Task { try await Task.sleep(for: .seconds(seconds)) }
        self.recoveryHandshakeDeadline = deadline
        self.handshakeBorrowsCooldown = canBorrow
        self.lastHandshakeProgressAt = .now
        defer {
            deadline.cancel()
            if self.connectionGeneration == connectionGeneration {
                self.recoveryHandshakeDeadline = nil
                self.lastHandshakeProgressAt = nil
            }
        }
        return try await AsyncTimeout.withTimeout(
            seconds: seconds,
            sleep: { _ in
                do {
                    try await withTaskCancellationHandler { try await deadline.value } onCancel: { deadline.cancel() }
                } catch is CancellationError {
                    try Task.checkCancellation()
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
        let total = self.connectFailureBackoff.beginChallenge(
            timeoutSeconds: normal,
            handshakeTimeoutSeconds: self.connectTimeoutSeconds,
            allowBorrowing: self.handshakeBorrowsCooldown)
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
        guard !self.singleConnection, self.shouldReconnect, !self.reconnectPausedForAuthFailure,
              self.reconnectTask == nil else { return }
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
        let effectiveTimeout = Self.resolveRequestTimeoutMs(timeoutMs, defaultMs: self.defaultRequestTimeoutMs)
        let payload = try self.encodeRequest(method: method, params: params, kind: "request")
        let preparingSend = Self.preparingChatSend && (method == "agents.list" || method == "sessions.branches.list")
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
                            await self.finishRequest(id: payload.id, result: .failure(error), timedOut: true)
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
                            let sendsText = ["chat.send", "sessions.create"].contains(method) &&
                                params?["attachments"] == nil
                            if preparingSend || sendsText {
                                self.pending[payload.id]?.chatProbe = Task { [weak self, id = payload.id] in
                                    await self?.checkSilentSend(id: id, generation: connectionGeneration)
                                }
                            }
                        } catch is CancellationError {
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
            return try self.encoder.encode(payload)
        }
        return Data()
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
        userInfo[NSLocalizedDescriptionKey] = "\(context): \(desc)"
        return NSError(domain: ns.domain, code: ns.code, userInfo: userInfo)
    }

    private func encodeRequest(
        method: String,
        params: [String: AnyCodable]?,
        kind: String) throws -> (id: String, data: Data)
    {
        let id = UUID().uuidString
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

    private func finishRequest(id: String, result: Result<RequestResponse, Error>, timedOut: Bool = false) {
        guard let request = self.pending.removeValue(forKey: id) else { return }
        request.timeoutTask?.cancel()
        if !timedOut { request.chatProbe?.cancel() }
        request.transportLifetime.finish()
        request.continuation.resume(with: result)
    }

    private func cancelConnectWaiter(id: UUID) {
        guard let waiter = self.connectWaiters.removeValue(forKey: id) else { return }
        waiter.resume(throwing: CancellationError())
    }
}
