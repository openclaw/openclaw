import Foundation
import Synchronization
import Testing
@testable import OpenClawKit

struct OpenClawIDNodeLivenessTests {
    @Test func `an idle connection is never redialed`() async throws {
        let peer = LivenessPeer()
        let tunnel = try self.tunnel(peer)
        try await tunnel.authenticate()
        for _ in 0..<600 {
            await peer.clock.tick()
        }
        #expect(peer.dials.count == 1)
        #expect(tunnel.isConnected)
        await tunnel.shutdown()
    }

    @Test func `pings use the open connection while it answers`() async throws {
        let peer = LivenessPeer()
        let tunnel = try self.tunnel(peer)
        try await tunnel.authenticate()
        for _ in 0..<20 {
            try await tunnel.ping()
        }
        #expect(peer.dials.count == 1)
        peer.dials[0].crash()
        try await tunnel.ping()
        #expect(peer.dials.count == 2)
        #expect(peer.dials[0].closes == [10])
        await tunnel.shutdown()
    }

    @Test func `the route is checked at most every minute without a dial`() async throws {
        let peer = LivenessPeer()
        let tunnel = try self.tunnel(peer)
        try await tunnel.authenticate()
        await peer.clock.tick(49)
        #expect(peer.checks == 1)
        await peer.clock.tick(11)
        try await peer.waitForChecks(2)
        #expect(peer.dials.count == 1)
        await tunnel.shutdown()
    }

    @Test func `a restarted Gateway replaces the silent connection without replaying requests`() async throws {
        let peer = LivenessPeer()
        let tunnel = try self.tunnel(peer)
        let request = try await OpenClawIDNodeHTTPStream.open(tunnel: tunnel, method: "POST", path: "/run")
        let response = Task { try await request.responseHead() }
        await peer.clock.tick()
        peer.dials[0].crash()
        await peer.clock.tick(2)
        #expect(peer.dials.count == 1)
        await peer.clock.tick(2)
        #expect(peer.dials.count == 2)
        #expect(peer.dials[0].closes == [10])
        #expect(tunnel.isConnected)
        await #expect(throws: (any Error).self) { try await response.value }
        #expect(peer.dials[0].streams.count == 1)
        #expect(peer.dials[1].streams.isEmpty)
        _ = try await tunnel.openStream()
        #expect(peer.dials.count == 2)
        #expect(peer.dials[1].streams.count == 1)
        await tunnel.shutdown()
    }

    @Test func `a Gateway that stays down disconnects and a later request redials`() async throws {
        let peer = LivenessPeer()
        let tunnel = try self.tunnel(peer)
        try await tunnel.authenticate()
        await peer.clock.tick()
        peer.dials[0].crash()
        peer.refuseDials(true)
        await peer.clock.tick(4)
        #expect(!tunnel.isConnected)
        #expect(peer.dials[0].closes == [10])
        peer.refuseDials(false)
        _ = try await tunnel.openStream()
        #expect(tunnel.isConnected)
        await tunnel.shutdown()
    }

    @Test func `a connection that recovers during the redial is kept`() async throws {
        let peer = LivenessPeer()
        let tunnel = try self.tunnel(peer)
        try await tunnel.authenticate()
        await peer.clock.tick()
        peer.dials[0].crash()
        peer.onDial { peer.dials[0].recover() }
        await peer.clock.tick(4)
        #expect(peer.dials.count == 2)
        #expect(peer.dials[0].closes.isEmpty)
        #expect(peer.dials[1].closes == [0])
        #expect(tunnel.isConnected)
        await tunnel.shutdown()
    }

    @Test func `waking checks the route once the connection answers`() async throws {
        let peer = LivenessPeer()
        let tunnel = try self.tunnel(peer)
        try await tunnel.authenticate()
        await peer.clock.tick(2)
        peer.dials[0].crash()
        peer.clock.sleepDevice(10)
        await peer.clock.tick(2)
        #expect(peer.checks == 1)
        peer.dials[0].recover()
        await peer.clock.tick()
        try await peer.waitForChecks(2)
        #expect(peer.dials.count == 1)
        await tunnel.shutdown()
    }

    @Test func `waking to a lost connection redials within four seconds`() async throws {
        let peer = LivenessPeer()
        let tunnel = try self.tunnel(peer)
        try await tunnel.authenticate()
        await peer.clock.tick(2)
        peer.dials[0].crash()
        peer.clock.sleepDevice(3600)
        await peer.clock.tick(4)
        #expect(peer.dials.count == 2)
        #expect(peer.dials[0].closes == [10])
        #expect(tunnel.isConnected)
        await tunnel.shutdown()
    }

    @Test func `a network change checks the route on the surviving connection`() async throws {
        let peer = LivenessPeer()
        let network = AsyncStream<GatewayNetworkPath>.makeStream()
        let tunnel = try self.tunnel(peer, network: network.stream)
        try await tunnel.authenticate()
        network.continuation.yield(.init(isSatisfied: true, interfaces: ["en0"]))
        await peer.clock.tick(5)
        #expect(peer.checks == 1)
        network.continuation.yield(.init(isSatisfied: true, interfaces: ["en1"]))
        for _ in 0..<20 where peer.checks == 1 {
            await peer.clock.tick()
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(peer.checks == 2)
        #expect(peer.dials.count == 1)
        await tunnel.shutdown()
    }

    @Test func `a moved route retires a connection the old Gateway still answers`() async throws {
        let peer = LivenessPeer()
        let tunnel = try self.tunnel(peer)
        try await tunnel.authenticate()
        peer.route { "moved" }
        await peer.clock.tick(60)
        try await peer.waitForChecks(2)
        try await peer.dials[0].waitForClose()
        #expect(!tunnel.isConnected)
        _ = try await tunnel.openStream()
        #expect(peer.keys == ["server", "moved"])
        await tunnel.shutdown()
    }

    @Test(arguments: [OpenClawIDNodeEnrollmentError.notAdmitted, .ownerReset])
    func `a refused route check closes the connection`(refusal: OpenClawIDNodeEnrollmentError) async throws {
        let peer = LivenessPeer()
        let tunnel = try self.tunnel(peer)
        try await tunnel.authenticate()
        peer.route { throw refusal }
        await peer.clock.tick(60)
        try await peer.dials[0].waitForClose()
        #expect(!tunnel.isConnected)
        await #expect(throws: refusal) { try await tunnel.openStream() }
        #expect(peer.dials.count == 1)
        await tunnel.shutdown()
    }

    @Test func `a request to a hung Gateway times out and the next one works`() async throws {
        let peer = LivenessPeer()
        let tunnel = try self.tunnel(peer)
        let request = try await OpenClawIDNodeHTTPStream.open(tunnel: tunnel, method: "GET", path: "/")
        let response = Task { try await request.responseHead() }
        await peer.clock.tick(5)
        #expect(tunnel.isConnected)
        peer.clock.expireRequests()
        await #expect(throws: OpenClawIDNodeTransportError.deadline) { try await response.value }
        #expect(peer.dials[0].streams.first?.stopped == true)
        peer.answerRequests()
        let next = try await OpenClawIDNodeHTTPStream.open(tunnel: tunnel, method: "GET", path: "/")
        #expect(try await next.responseHead().status == 204)
        #expect(peer.dials.count == 1)
        await tunnel.shutdown()
    }

    private func tunnel(
        _ peer: LivenessPeer,
        network: AsyncStream<GatewayNetworkPath> = AsyncStream { _ in }) throws -> OpenClawIDNodeTunnel
    {
        let relayURL = try #require(URL(string: "https://relay.example/"))
        return OpenClawIDNodeTunnel(
            endpoint: peer,
            relayURL: relayURL,
            clock: peer.clock.clock,
            requiresProof: true,
            networkPathUpdates: { network })
        {
            try OpenClawIDNodeTunnel.DialTarget(serverKey: peer.verify(), admission: { _ in })
        }
    }
}

/// Runs the tunnel's one-second watchdog a tick at a time; other waits never elapse on their own.
private final class LivenessClock: Sendable {
    private struct State {
        var now = 0.0
        var slept = 0.0
        var watchdog: CheckedContinuation<Void, any Error>?
        var parked: CheckedContinuation<Void, Never>?
        var expiredRequests = 0
    }

    private let state = Mutex(State())

    var clock: OpenClawIDNodeClock {
        .init(
            now: { self.state.withLock { $0.now } },
            continuousNow: { self.state.withLock { $0.now + $0.slept } },
            sleep: { try await self.sleep($0) })
    }

    func sleepDevice(_ seconds: TimeInterval) {
        self.state.withLock { $0.slept += seconds }
    }

    func tick(_ count: Int = 1) async {
        for _ in 0..<count {
            await self.waitForWatchdog()
            let watchdog = self.state.withLock { state in
                state.now += 1
                defer { state.watchdog = nil }
                return state.watchdog
            }
            watchdog?.resume()
        }
        await self.waitForWatchdog()
    }

    func expireRequests() {
        self.state.withLock { $0.expiredRequests += 1 }
    }

    private func waitForWatchdog() async {
        await withCheckedContinuation { continuation in
            let parked = self.state.withLock { state in
                guard state.watchdog == nil else { return true }
                state.parked = continuation
                return false
            }
            if parked { continuation.resume() }
        }
    }

    private func sleep(_ duration: Duration) async throws {
        switch duration {
        case .milliseconds(500):
            await Task.yield()
        case .seconds(1):
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { continuation in
                    let parked = self.state.withLock { state in
                        state.watchdog = continuation
                        defer { state.parked = nil }
                        return state.parked
                    }
                    if Task.isCancelled { self.cancelWatchdog() }
                    parked?.resume()
                }
            } onCancel: {
                self.cancelWatchdog()
            }
        case .seconds(120):
            let expired = self.state.withLock { $0.expiredRequests }
            while self.state.withLock({ $0.expiredRequests }) == expired {
                try await Task.sleep(for: .milliseconds(5))
            }
        default:
            try await Task.sleep(for: .seconds(3600))
        }
    }

    private func cancelWatchdog() {
        let watchdog = self.state.withLock { state in
            defer { state.watchdog = nil }
            return state.watchdog
        }
        watchdog?.resume(throwing: CancellationError())
    }
}

private final class LivenessPeer: OpenClawIDNodeEndpoint, Sendable {
    private struct State {
        var dials: [LivenessConnection] = []
        var keys: [String] = []
        var checks = 0
        var refuse = false
        var answers = false
        var onDial: (@Sendable () -> Void)?
        var route: @Sendable () throws -> String = { "server" }
    }

    let clock = LivenessClock()
    private let state = Mutex(State())

    var dials: [LivenessConnection] {
        self.state.withLock { $0.dials }
    }

    var keys: [String] {
        self.state.withLock { $0.keys }
    }

    var checks: Int {
        self.state.withLock { $0.checks }
    }

    func refuseDials(_ refuse: Bool) {
        self.state.withLock { $0.refuse = refuse }
    }

    func answerRequests() {
        self.state.withLock { $0.answers = true }
    }

    func onDial(_ action: @escaping @Sendable () -> Void) {
        self.state.withLock { $0.onDial = action }
    }

    func route(_ route: @escaping @Sendable () throws -> String) {
        self.state.withLock { $0.route = route }
    }

    func verify() throws -> String {
        let route = self.state.withLock { state in
            state.checks += 1
            return state.route
        }
        return try route()
    }

    func waitForChecks(_ count: Int) async throws {
        try await openClawIDNodeDeadline(.seconds(5), clock: .init()) {
            while self.checks < count {
                try await Task.sleep(for: .milliseconds(5))
            }
        }
    }

    func connect(serverKey: String, relayURL _: URL, alpn _: Data) throws -> any OpenClawIDNodeConnection {
        let (connection, onDial) = try self.state.withLock { state in
            if state.refuse { throw OpenClawIDNodeTransportError.closed }
            let connection = LivenessConnection { self.state.withLock { $0.answers } }
            state.dials.append(connection)
            state.keys.append(serverKey)
            return (connection, state.onDial)
        }
        onDial?()
        return connection
    }

    func relayStatus() -> [OpenClawIDNodeRelayStatus] {
        []
    }

    func shutdown() {}
}

private final class LivenessConnection: OpenClawIDNodeConnection, Sendable {
    private struct State {
        var datagrams: UInt64 = 0
        var answering = true
        var closes: [Int64] = []
        var streams: [LivenessStream] = []
    }

    private let state = Mutex(State())
    private let answers: @Sendable () -> Bool

    init(answers: @escaping @Sendable () -> Bool) {
        self.answers = answers
    }

    var closes: [Int64] {
        self.state.withLock { $0.closes }
    }

    var streams: [LivenessStream] {
        self.state.withLock { $0.streams }
    }

    func crash() {
        self.state.withLock { $0.answering = false }
    }

    func recover() {
        self.state.withLock { $0.answering = true }
    }

    func waitForClose() async throws {
        try await openClawIDNodeDeadline(.seconds(5), clock: .init()) {
            while self.closes.isEmpty {
                try await Task.sleep(for: .milliseconds(5))
            }
        }
    }

    /// A live peer acknowledges a keep-alive between any two looks; a crashed one never does.
    func receivedDatagrams() -> UInt64 {
        self.state.withLock { state in
            if state.answering { state.datagrams += 1 }
            return state.datagrams
        }
    }

    func openBi() -> any OpenClawIDNodeStream {
        let stream = LivenessStream(answer: self.answers())
        self.state.withLock { $0.streams.append(stream) }
        return stream
    }

    func closed() async throws -> OpenClawIDNodeClose {
        try await Task.sleep(for: .seconds(3600))
        throw CancellationError()
    }

    func close(code: Int64) {
        let streams = self.state.withLock { state in
            state.closes.append(code)
            return state.streams
        }
        for stream in streams {
            stream.stop(code: code)
        }
    }
}

private final class LivenessStream: OpenClawIDNodeStream, Sendable {
    private let input = AsyncStream<Data>.makeStream()
    private let buffer = Mutex(Data())
    private let wasStopped = Mutex(false)

    init(answer: Bool) {
        if answer, let head = try? OpenClawIDNodeTunnelCodec.frame(Data(#"{"status":204,"headers":[]}"#.utf8)) {
            self.input.continuation.yield(head)
        }
    }

    var stopped: Bool {
        self.wasStopped.withLock { $0 }
    }

    func read(maxBytes: Int) async throws -> Data? {
        if self.buffer.withLock({ $0.isEmpty }) {
            var iterator = self.input.stream.makeAsyncIterator()
            guard let next = await iterator.next() else { throw OpenClawIDNodeTransportError.closed }
            self.buffer.withLock { $0 = next }
        }
        return self.buffer.withLock { buffer in
            let data = Data(buffer.prefix(maxBytes))
            buffer = Data(buffer.dropFirst(maxBytes))
            return data
        }
    }

    func write(_: Data) {}
    func finish() {}
    func reset(code _: Int64) {}
    func stop(code _: Int64) {
        self.wasStopped.withLock { $0 = true }
        self.input.continuation.finish()
    }
}
