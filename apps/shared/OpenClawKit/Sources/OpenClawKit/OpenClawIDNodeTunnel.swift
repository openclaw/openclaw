import Foundation
import Observation
import Synchronization

struct OpenClawIDNodeClock: Sendable {
    var now: @Sendable () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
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
    private let endpoint: any OpenClawIDNodeEndpoint
    private struct DialTarget: Sendable {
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
    private var probe: Task<Void, Error>?
    private var stopped = false
    private var removed = false
    private var generation: UInt64 = 0
    private var lastReceived: TimeInterval
    private var lastProbe = -Double.infinity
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

    private init(
        endpoint: any OpenClawIDNodeEndpoint,
        relayURL: URL,
        clock: OpenClawIDNodeClock,
        requiresProof: Bool,
        resolveTarget: @escaping @Sendable () async throws -> DialTarget)
    {
        self.requiresProof = requiresProof
        self.endpoint = endpoint
        self.resolveTarget = resolveTarget
        self.relayURL = relayURL
        self.clock = clock
        self.lastReceived = clock.now()
    }

    public func authenticate() async throws {
        _ = try await self.connection()
    }

    public func received() {
        self.lastReceived = self.clock.now()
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
            let connection = try await openClawIDNodeDeadline(.seconds(admission == nil ? 5 : 10), clock: clock) {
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
                let deadline = clock.now() + 10
                group.addTask {
                    try await admission(connection)
                    guard clock.now() < deadline else { throw OpenClawIDNodeTransportError.deadline }
                    return nil
                }
                group.addTask {
                    try await clock.sleep(.seconds(10))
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
        let id = UUID()
        self.active = (id, connection, key)
        self.lastReceived = self.clock.now()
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
                    do { try await clock.sleep(.seconds(3)) } catch { return }
                    await self?.checkSilence()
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
        guard self.active != nil, self.clock.now() - self.lastReceived >= 3,
              self.clock.now() - self.lastProbe >= 5 else { return }
        try? await self.checkLiveness()
    }

    public func checkLiveness() async throws {
        try self.checkActive()
        if let probe = self.probe { return try await probe.value }
        let current = self.active
        self.lastProbe = self.clock.now()
        let task = Task {
            let (connection, _) = try await self.dial()
            await connection.close(code: 0)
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
            self.lastReceived = self.clock.now()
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
        self.closeWatcher?.cancel()
        self.closeWatcher = nil
        self.active = nil
        await self.endpoint.shutdown()
    }
}
