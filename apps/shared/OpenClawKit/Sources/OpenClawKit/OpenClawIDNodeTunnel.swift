import Foundation
import Observation
import Synchronization

struct OpenClawIDNodeClock: Sendable {
    /// Awake time: it pauses while the device sleeps, unlike `continuousNow`.
    var now: @Sendable () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    var continuousNow: @Sendable () -> TimeInterval = {
        TimeInterval(clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)) / 1_000_000_000
    }

    var sleep: @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
}

func openClawIDNodeDeadline<T: Sendable>(
    _ duration: Duration,
    clock: OpenClawIDNodeClock,
    operation: @escaping @Sendable () async throws -> T) async throws -> T
{
    try await withThrowingTaskGroup(of: T.self) { group in
        group.addTask { try await operation() }
        group.addTask {
            try await clock.sleep(duration)
            throw OpenClawIDNodeTransportError.deadline
        }
        defer { group.cancelAll() }
        guard let result = try await group.next() else { throw CancellationError() }
        return result
    }
}

public actor OpenClawIDNodeTunnel: Observable {
    /// Jittered so that many devices do not ask Discovery together.
    static let routeCheckSeconds: ClosedRange<TimeInterval> = 50...60

    private let endpoint: any OpenClawIDNodeEndpoint
    struct DialTarget: Sendable {
        let serverKey: String
        let admission: (@Sendable (any OpenClawIDNodeConnection) async throws -> Void)?
    }

    private let resolveTarget: @Sendable () async throws -> DialTarget
    private let relayURL: URL
    private let clock: OpenClawIDNodeClock
    private let requiresProof: Bool
    private var dialWaiters: Set<UUID> = []
    private var pending: Task<Void, Error>?
    private nonisolated let observation = ObservationRegistrar()
    private nonisolated let connected = Mutex(false)
    private var active: (id: UUID, connection: any OpenClawIDNodeConnection, key: String)? {
        didSet {
            let connected = self.active != nil
            self.observation.withMutation(of: self, keyPath: \.isConnected) {
                self.connected.withLock { $0 = connected }
            }
        }
    }

    public nonisolated var isConnected: Bool {
        self.observation.access(self, keyPath: \.isConnected)
        return self.connected.withLock { $0 }
    }

    private var keyLane: Task<DialTarget, Error>?
    private var latestKey: String?
    private var closeWatcher: Task<Void, Never>?
    private var watchdog: Task<Void, Never>?
    private let networkPathUpdates: (@Sendable () -> AsyncStream<GatewayNetworkPath>)?
    private var networkWatcher: Task<Void, Never>?
    private var routeCheck: Task<Void, Never>?
    private var nextRouteCheck = -Double.infinity
    private var asleep: TimeInterval?
    private var probe: Task<Void, Error>?
    private var stopped = false
    private var removed = false
    private var generation: UInt64 = 0
    private var heard: (datagrams: UInt64, at: TimeInterval) = (0, 0)
    private var nextDial = -Double.infinity
    private var denialBackoff: TimeInterval = 10

    public init(
        endpoint: any OpenClawIDNodeEndpoint,
        verifiedServerKey: @escaping @Sendable () async throws -> String,
        relayURL: URL)
    {
        self.init(endpoint: endpoint, verifiedServerKey: verifiedServerKey, relayURL: relayURL, clock: .init())
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    public init(endpoint: any OpenClawIDNodeEndpoint, channel: OpenClawIDV2Channel, relayURL: URL) {
        self.init(endpoint: endpoint, channel: channel, relayURL: relayURL, clock: .init())
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    init(
        endpoint: any OpenClawIDNodeEndpoint,
        channel: OpenClawIDV2Channel,
        relayURL: URL,
        clock: OpenClawIDNodeClock)
    {
        self.init(endpoint: endpoint, verifiedChannel: { channel }, relayURL: relayURL, clock: clock)
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    public init(
        endpoint: any OpenClawIDNodeEndpoint,
        verifiedChannel: @escaping @Sendable () async throws -> OpenClawIDV2Channel,
        relayURL: URL)
    {
        self.init(endpoint: endpoint, verifiedChannel: verifiedChannel, relayURL: relayURL, clock: .init())
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    private init(
        endpoint: any OpenClawIDNodeEndpoint,
        verifiedChannel: @escaping @Sendable () async throws -> OpenClawIDV2Channel,
        relayURL: URL,
        clock: OpenClawIDNodeClock)
    {
        self.init(endpoint: endpoint, relayURL: relayURL, clock: clock, requiresProof: true) {
            let channel = try await verifiedChannel()
            return DialTarget(
                serverKey: channel.route.serverKey,
                admission: { try await channel.authenticate($0) })
        }
    }

    init(
        endpoint: any OpenClawIDNodeEndpoint,
        verifiedServerKey: @escaping @Sendable () async throws -> String,
        relayURL: URL,
        clock: OpenClawIDNodeClock)
    {
        self.init(endpoint: endpoint, relayURL: relayURL, clock: clock, requiresProof: false) {
            try await DialTarget(serverKey: verifiedServerKey(), admission: nil)
        }
    }

    init(
        endpoint: any OpenClawIDNodeEndpoint,
        relayURL: URL,
        clock: OpenClawIDNodeClock,
        requiresProof: Bool,
        networkPathUpdates: (@Sendable () -> AsyncStream<GatewayNetworkPath>)? = GatewayNetworkPathMonitor
            .systemUpdates,
        resolveTarget: @escaping @Sendable () async throws -> DialTarget)
    {
        self.networkPathUpdates = networkPathUpdates
        self.requiresProof = requiresProof
        self.endpoint = endpoint
        self.resolveTarget = resolveTarget
        self.relayURL = relayURL
        self.clock = clock
    }

    public func authenticate() async throws {
        _ = try await self.connection()
    }

    private func checkActive(connectionID: UUID? = nil) throws {
        if self.removed { throw OpenClawIDNodeTransportError.removed }
        if self.stopped { throw OpenClawIDNodeTransportError.closed }
        if let connectionID, self.active?.id != connectionID { throw OpenClawIDNodeTransportError.closed }
        try Task.checkCancellation()
    }

    private func verifiedTarget() async throws -> DialTarget {
        let previous = self.keyLane
        let refresh = self.resolveTarget
        let task = Task {
            _ = try? await previous?.value
            try self.checkActive()
            let target: DialTarget
            do {
                target = try await refresh()
            } catch {
                await self.publish(nil)
                throw error
            }
            try self.checkActive()
            await self.publish(target.serverKey)
            self.nextRouteCheck = self.clock.now() + .random(in: Self.routeCheckSeconds)
            return target
        }
        self.keyLane = task
        return try await task.value
    }

    private func publish(_ key: String?) async {
        self.latestKey = key
        if let active = self.active, active.key != key {
            self.active = nil
            self.closeWatcher?.cancel()
            self.closeWatcher = nil
            await active.connection.close(code: 10)
        }
    }

    private func dial() async throws -> (connection: any OpenClawIDNodeConnection, key: String) {
        try self.checkActive()
        let delay = max(0, self.nextDial - self.clock.now())
        if delay > 0 { try await self.clock.sleep(.seconds(delay)) }
        try self.checkActive()
        let target = try await self.verifiedTarget()
        let key = target.serverKey
        try self.checkActive()
        let endpoint = self.endpoint
        let relay = self.relayURL
        let clock = self.clock
        let admission = target.admission
        let alpn = admission == nil
            ? OpenClawIDNodeTunnelProtocol.alpn
            : Data(OpenClawIDNodeTunnelProtocol.channelALPN.utf8)
        do {
            let dialMs = NativeTimeouts.milliseconds("id.tunnelDial", default: admission == nil ? 5000 : 10000)
            let connection = try await openClawIDNodeDeadline(.milliseconds(dialMs), clock: clock) {
                let connection = try await endpoint.connect(serverKey: key, relayURL: relay, alpn: alpn)
                if Task.isCancelled {
                    await connection.close(code: 10)
                    throw CancellationError()
                }
                return connection
            }
            do {
                let close = try await Self.awaitAdmission(connection, admission: admission, clock: clock)
                if let close {
                    if close.requiresReenrollment, key == self.latestKey, await self.verifyRemoval() {
                        throw OpenClawIDNodeTransportError.removed
                    }
                    throw OpenClawIDNodeTransportError.closed
                }
                try self.checkActive()
                self.denialBackoff = 10
                self.nextDial = -Double.infinity
                return (connection, key)
            } catch {
                await connection.close(code: 0)
                throw error
            }
        } catch {
            if !self.stopped, !self.removed,
               await endpoint.relayStatus().contains(where: \.admissionDenied)
            {
                self.nextDial = self.clock.now() + self.denialBackoff
                self.denialBackoff = min(120, self.denialBackoff * 2)
            }
            throw error
        }
    }

    private static func awaitAdmission(
        _ connection: any OpenClawIDNodeConnection,
        admission: (@Sendable (any OpenClawIDNodeConnection) async throws -> Void)?,
        clock: OpenClawIDNodeClock) async throws -> OpenClawIDNodeClose?
    {
        try await withThrowingTaskGroup(of: OpenClawIDNodeClose?.self) { group in
            group.addTask { try await connection.closed() }
            if let admission {
                let seconds = NativeTimeouts.seconds("id.tunnelAdmission", default: 10)
                let deadline = clock.now() + seconds
                group.addTask {
                    try await admission(connection)
                    guard clock.now() < deadline else { throw OpenClawIDNodeTransportError.deadline }
                    return nil
                }
                group.addTask {
                    try await clock.sleep(.seconds(seconds))
                    throw OpenClawIDNodeTransportError.deadline
                }
            } else {
                group.addTask {
                    try await clock.sleep(.milliseconds(500))
                    return nil
                }
            }
            defer { group.cancelAll() }
            guard let result = try await group.next() else { throw CancellationError() }
            return result
        }
    }

    private func connection() async throws -> (id: UUID, connection: any OpenClawIDNodeConnection, key: String) {
        try self.checkActive()
        if let active = self.active { return active }
        let task: Task<Void, Error>
        if let pending = self.pending {
            task = pending
        } else {
            task = Task { try await self.installConnection() }
            self.pending = task
        }
        if self.requiresProof {
            let id = UUID()
            self.dialWaiters.insert(id)
            defer { self.dialWaiters.remove(id) }
            try await withTaskCancellationHandler {
                try await task.value
            } onCancel: {
                Task { await self.cancelDialWaiter(id) }
            }
        } else {
            try await task.value
        }
        try self.checkActive()
        guard let active = self.active else { throw OpenClawIDNodeTransportError.closed }
        return active
    }

    private func cancelDialWaiter(_ id: UUID) {
        if self.dialWaiters.remove(id) != nil, self.dialWaiters.isEmpty {
            self.pending?.cancel()
        }
    }

    private func installConnection() async throws {
        defer {
            self.pending = nil
            self.dialWaiters.removeAll()
        }
        let generation = self.generation
        let (connection, key) = try await self.dial()
        guard generation == self.generation, !self.stopped, !self.removed else {
            await connection.close(code: 0)
            try self.checkActive()
            throw CancellationError()
        }
        guard key == self.latestKey else {
            await connection.close(code: 0)
            throw OpenClawIDNodeTransportError.closed
        }
        let datagrams = await connection.receivedDatagrams()
        guard generation == self.generation, key == self.latestKey else {
            await connection.close(code: 0)
            throw OpenClawIDNodeTransportError.closed
        }
        self.activate(connection, key: key, datagrams: datagrams)
    }

    private func activate(_ connection: any OpenClawIDNodeConnection, key: String, datagrams: UInt64) {
        let id = UUID()
        self.active = (id, connection, key)
        self.heard = (datagrams, self.clock.now())
        self.closeWatcher?.cancel()
        self.closeWatcher = Task { [weak self] in
            do {
                let close = try await connection.closed()
                await self?.didClose(id: id, close: close)
            } catch {
                if !Task.isCancelled { await self?.didClose(id: id, close: .init(code: nil, kind: .transport)) }
            }
        }
        if self.watchdog == nil {
            let clock = self.clock
            self.watchdog = Task { [weak self] in
                while !Task.isCancelled {
                    do { try await clock.sleep(.seconds(1)) } catch { return }
                    await self?.checkSilence()
                }
            }
        }
        if self.networkWatcher == nil, let networkPathUpdates = self.networkPathUpdates {
            self.networkWatcher = Task { [weak self] in
                var tracker = GatewayNetworkPathTracker()
                for await path in networkPathUpdates() {
                    guard let self else { return }
                    if tracker.observe(path) { await self.networkChanged() }
                }
            }
        }
    }

    private func didClose(id: UUID, close: OpenClawIDNodeClose) async {
        guard self.active?.id == id else { return }
        self.active = nil
        if close.requiresReenrollment { _ = await self.verifyRemoval() }
    }

    private func verifyRemoval() async -> Bool {
        do {
            _ = try await self.verifiedTarget()
        } catch let error as OpenClawIDNodeEnrollmentError where error == .notAdmitted || error == .ownerReset {
            self.removed = true
            await self.shutdown()
            return true
        } catch {}
        return false
    }

    public func openStream() async throws -> any OpenClawIDNodeStream {
        let active = try await self.connection()
        try self.checkActive(connectionID: active.id)
        let stream = try await active.connection.openBi()
        do { try self.checkActive(connectionID: active.id) } catch {
            await stream.reset(code: 4)
            await stream.stop(code: 4)
            throw error
        }
        return stream
    }

    private func checkSilence() async {
        let asleep = self.clock.continuousNow() - self.clock.now()
        let woke = asleep - (self.asleep ?? asleep) > 1
        self.asleep = asleep
        if woke { self.nextRouteCheck = -Double.infinity }
        guard let current = self.active else { return }
        let datagrams = await current.connection.receivedDatagrams()
        guard self.active?.id == current.id else { return }
        if woke {
            self.heard = (datagrams, self.clock.now())
        } else if datagrams != self.heard.datagrams {
            self.heard = (datagrams, self.clock.now())
            self.checkRouteIfDue()
        } else if self.clock.now() - self.heard.at >= 3 {
            try? await self.checkLiveness()
        }
    }

    private func networkChanged() async {
        guard let current = self.active else { return }
        let datagrams = await current.connection.receivedDatagrams()
        guard self.active?.id == current.id else { return }
        self.heard.datagrams = datagrams
        self.nextRouteCheck = -Double.infinity
    }

    /// Discovery can retire a route that the connected Gateway still serves. A refused or failed check
    /// closes the connection, so this runs only while packets show that the network works.
    private func checkRouteIfDue() {
        guard self.routeCheck == nil, self.clock.now() >= self.nextRouteCheck else { return }
        self.routeCheck = Task {
            _ = try? await self.verifiedTarget()
            self.routeCheck = nil
        }
    }

    private func hears(
        _ current: (id: UUID, connection: any OpenClawIDNodeConnection, key: String),
        since datagrams: UInt64,
        budgetMs: Int) async throws -> Bool
    {
        var remaining = budgetMs
        while remaining > 0 {
            if await current.connection.receivedDatagrams() != datagrams { return true }
            let interval = min(500, remaining)
            try await self.clock.sleep(.milliseconds(interval))
            remaining -= interval
            try self.checkActive(connectionID: current.id)
        }
        return await current.connection.receivedDatagrams() != datagrams
    }

    /// Succeeds when the peer answers on the open connection; redials only when it stays silent.
    public func ping() async throws {
        try self.checkActive()
        if let current = self.active {
            let datagrams = await current.connection.receivedDatagrams()
            let budget = NativeTimeouts.milliseconds("id.tunnelPing", default: 3000)
            if try await self.hears(current, since: datagrams, budgetMs: budget) { return }
        }
        try await self.checkLiveness()
    }

    /// Keeps the open connection if it still answers after a fresh one is admitted, else replaces it.
    private func settleProbe(
        _ fresh: any OpenClawIDNodeConnection,
        key: String,
        current: (id: UUID, connection: any OpenClawIDNodeConnection, key: String)?,
        datagrams: UInt64) async throws
    {
        do {
            guard let current, self.active?.id == current.id,
                  try await !self.hears(
                      current, since: datagrams, budgetMs: NativeTimeouts.milliseconds("id.tunnelProbe", default: 1500))
            else {
                await fresh.close(code: 0)
                return
            }
            let received = await fresh.receivedDatagrams()
            try self.checkActive(connectionID: current.id)
            guard key == self.latestKey else { throw OpenClawIDNodeTransportError.closed }
            self.activate(fresh, key: key, datagrams: received)
            await current.connection.close(code: 10)
        } catch {
            await fresh.close(code: 0)
            throw error
        }
    }

    /// Verifies the route and proves admission on a fresh connection.
    public func checkLiveness() async throws {
        try self.checkActive()
        if let probe = self.probe { return try await probe.value }
        let current = self.active
        let task = Task {
            let datagrams = await current?.connection.receivedDatagrams() ?? 0
            let (fresh, key) = try await self.dial()
            try await self.settleProbe(fresh, key: key, current: current, datagrams: datagrams)
        }
        self.probe = task
        let requiresProof = self.requiresProof
        do {
            try await withTaskCancellationHandler {
                try await task.value
            } onCancel: {
                if requiresProof { task.cancel() }
            }
            self.probe = nil
            try self.checkActive()
        } catch {
            self.probe = nil
            if requiresProof, Task.isCancelled { throw CancellationError() }
            if let current, self.active?.id == current.id {
                self.active = nil
                self.closeWatcher?.cancel()
                self.closeWatcher = nil
                await current.connection.close(code: 10)
            }
            throw error
        }
    }

    public func shutdown() async {
        guard !self.stopped else { return }
        self.stopped = true
        self.generation &+= 1
        self.pending?.cancel()
        self.pending = nil
        self.keyLane?.cancel()
        self.keyLane = nil
        self.probe?.cancel()
        self.probe = nil
        self.watchdog?.cancel()
        self.watchdog = nil
        self.networkWatcher?.cancel()
        self.networkWatcher = nil
        self.routeCheck?.cancel()
        self.routeCheck = nil
        self.closeWatcher?.cancel()
        self.closeWatcher = nil
        self.active = nil
        await self.endpoint.shutdown()
    }
}
