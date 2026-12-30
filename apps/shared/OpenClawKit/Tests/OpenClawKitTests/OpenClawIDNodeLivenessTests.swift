import Foundation
import Synchronization
import Testing
@testable import OpenClawKit

@Suite(.timeLimit(.minutes(1)))
struct OpenClawIDNodeLivenessTests {
    @Test func `an idle connection is never redialed`() async throws {
        let peer = LivenessPeer()
        let tunnel = try self.tunnel(peer)
        try await tunnel.authenticate()
        await peer.clock.tick(600)
        #expect(await peer.dials.count == 1)
        await tunnel.shutdown()
    }

    @Test func `a ping redials only when the open connection is silent`() async throws {
        let peer = LivenessPeer()
        let tunnel = try self.tunnel(peer)
        try await tunnel.authenticate()
        try await tunnel.ping()
        #expect(await peer.dials.count == 1)
        await peer.dials[0].setSilent(true)
        try await tunnel.ping()
        #expect(await peer.dials.count == 2)
        await tunnel.shutdown()
    }

    @Test func `a restarted Gateway replaces the silent connection without replaying requests`() async throws {
        let peer = LivenessPeer()
        let tunnel = try self.tunnel(peer)
        let request = try await OpenClawIDNodeHTTPStream.open(tunnel: tunnel, method: "POST", path: "/run")
        let response = Task { try await request.responseHead() }
        await peer.clock.tick()
        let old = try #require(await peer.dials.first)
        await old.setSilent(true)
        await peer.clock.tick(2)
        #expect(await peer.dials.count == 1)
        await peer.clock.tick(2)
        try #require(await old.closes == [10])
        #expect(tunnel.isConnected)
        await #expect(throws: (any Error).self) { try await response.value }
        #expect(await peer.dials.count == 2)
        #expect(await peer.dials[1].streams.isEmpty)
        _ = try await tunnel.openStream()
        #expect(await peer.dials[1].streams.count == 1)
        await tunnel.shutdown()
    }

    @Test func `a connection that recovers during the redial is kept`() async throws {
        let peer = LivenessPeer()
        let tunnel = try self.tunnel(peer)
        try await tunnel.authenticate()
        await peer.clock.tick()
        let old = try #require(await peer.dials.first)
        await old.setSilent(true)
        await peer.setRedial(.revivesOld)
        await peer.clock.tick(4)
        #expect(await old.closes.isEmpty)
        #expect(await peer.dials.last?.closes == [0])
        #expect(tunnel.isConnected)
        await tunnel.shutdown()
    }

    @Test func `a Gateway that stays down disconnects and a later request redials`() async throws {
        let peer = LivenessPeer()
        let tunnel = try self.tunnel(peer)
        try await tunnel.authenticate()
        await peer.clock.tick()
        let old = try #require(await peer.dials.first)
        await old.setSilent(true)
        await peer.setRedial(.fails)
        await peer.clock.tick(4)
        #expect(!tunnel.isConnected)
        #expect(await old.closes == [10])
        await peer.setRedial(.succeeds)
        _ = try await tunnel.openStream()
        #expect(tunnel.isConnected)
        await tunnel.shutdown()
    }

    @Test(arguments: [nil, OpenClawIDNodeEnrollmentError.notAdmitted])
    func `a moved or refused route closes a healthy connection within a minute`(
        refusal: OpenClawIDNodeEnrollmentError?) async throws
    {
        let peer = LivenessPeer()
        let tunnel = try self.tunnel(peer)
        try await tunnel.authenticate()
        await peer.setRoute(refusal.map { .failure($0) } ?? .success("moved"))
        await peer.clock.tick(49)
        #expect(await peer.checks == 1)
        await peer.clock.tick(11)
        try await #require(await peer.dials.first).didClose.wait()
        #expect(!tunnel.isConnected)
        #expect(await peer.dials.count == 1)
        await tunnel.shutdown()
    }

    @Test(arguments: [true, false])
    func `waking or changing network checks the route once the connection answers`(waking: Bool) async throws {
        let peer = LivenessPeer()
        let network = LivenessNetwork()
        let tunnel = try self.tunnel(peer, network: network)
        try await tunnel.authenticate()
        await peer.clock.tick(2)
        let connection = try #require(await peer.dials.first)
        await connection.setSilent(true)
        if waking { peer.clock.sleepDevice() } else { try await network.change() }
        await peer.clock.tick()
        #expect(await peer.checks == 1)
        await connection.setSilent(false)
        await peer.clock.tick()
        try await peer.rechecked.wait()
        #expect(await peer.dials.count == 1)
        await tunnel.shutdown()
    }

    private func tunnel(
        _ peer: LivenessPeer,
        network: LivenessNetwork = LivenessNetwork()) throws -> OpenClawIDNodeTunnel
    {
        let relayURL = try #require(URL(string: "https://relay.example/"))
        return OpenClawIDNodeTunnel(
            endpoint: peer,
            relayURL: relayURL,
            clock: peer.clock.clock,
            requiresProof: true,
            networkPathUpdates: { network.paths })
        {
            try await OpenClawIDNodeTunnel.DialTarget(serverKey: peer.verify(), admission: { _ in })
        }
    }
}

/// Runs the one-second watchdog a tick at a time. Half-second polls pass at once; deadlines never fire.
private final class LivenessClock: Sendable {
    private let time = Mutex((now: 0.0, slept: 0.0))
    private let parked = AsyncStream<NodeTestWaiter<Void>>.makeStream()

    var clock: OpenClawIDNodeClock {
        .init(
            now: { self.time.withLock { $0.now } },
            continuousNow: { self.time.withLock { $0.now + $0.slept } },
            sleep: { duration in
                if duration == .milliseconds(500) { return }
                let waiter = NodeTestWaiter<Void>()
                if duration == .seconds(1) { self.parked.continuation.yield(waiter) }
                try await waiter.wait()
            })
    }

    func sleepDevice() {
        self.time.withLock { $0.slept += 10 }
    }

    /// Returns once the watchdog has finished its last check and is waiting again.
    func tick(_ count: Int = 1) async {
        var watchdog = self.parked.stream.makeAsyncIterator()
        for _ in 0..<count {
            guard let waiting = await watchdog.next() else { return }
            self.time.withLock { $0.now += 1 }
            waiting.resolve(())
        }
        if let waiting = await watchdog.next() { self.parked.continuation.yield(waiting) }
    }
}

/// Reports one network path, then a different one when told to.
private final class LivenessNetwork: Sendable {
    private let changed = NodeTestWaiter<Void>()
    private let handled = NodeTestWaiter<Void>()
    private let step = Mutex(0)

    var paths: AsyncStream<GatewayNetworkPath> {
        AsyncStream {
            let step = self.step.withLock { step in
                step += 1
                return step
            }
            if step == 2 { try? await self.changed.wait() }
            if step == 3 {
                self.handled.resolve(())
                return nil
            }
            return GatewayNetworkPath(isSatisfied: true, interfaces: ["en\(step)"])
        }
    }

    func change() async throws {
        self.changed.resolve(())
        try await self.handled.wait()
    }
}

private actor LivenessPeer: OpenClawIDNodeEndpoint {
    enum Redial { case succeeds, fails, revivesOld }

    nonisolated let clock = LivenessClock()
    nonisolated let rechecked = NodeTestWaiter<Void>()
    private(set) var dials: [LivenessConnection] = []
    private(set) var checks = 0
    private var redial = Redial.succeeds
    private var route: Result<String, OpenClawIDNodeEnrollmentError> = .success("server")

    func setRedial(_ redial: Redial) {
        self.redial = redial
    }

    func setRoute(_ route: Result<String, OpenClawIDNodeEnrollmentError>) {
        self.route = route
    }

    func verify() throws -> String {
        self.checks += 1
        if self.checks == 2 { self.rechecked.resolve(()) }
        return try self.route.get()
    }

    func connect(serverKey _: String, relayURL _: URL, alpn _: Data) async throws -> any OpenClawIDNodeConnection {
        if self.redial == .fails { throw OpenClawIDNodeTransportError.closed }
        if self.redial == .revivesOld { await self.dials.first?.setSilent(false) }
        let connection = LivenessConnection()
        self.dials.append(connection)
        return connection
    }

    func relayStatus() -> [OpenClawIDNodeRelayStatus] {
        []
    }

    func shutdown() {}
}

private actor LivenessConnection: OpenClawIDNodeConnection {
    nonisolated let didClose = NodeTestWaiter<Void>()
    private(set) var closes: [Int64] = []
    private(set) var streams: [NodeBlockedReadStream] = []
    private var datagrams: UInt64 = 0
    private var silent = false

    func setSilent(_ silent: Bool) {
        self.silent = silent
    }

    func receivedDatagrams() -> UInt64 {
        if !self.silent { self.datagrams += 1 }
        return self.datagrams
    }

    func openBi() -> any OpenClawIDNodeStream {
        let stream = NodeBlockedReadStream()
        self.streams.append(stream)
        return stream
    }

    func closed() async throws -> OpenClawIDNodeClose {
        try await NodeTestWaiter<OpenClawIDNodeClose>().wait()
    }

    func close(code: Int64) async {
        self.closes.append(code)
        self.didClose.resolve(())
        for stream in self.streams {
            await stream.reset(code: code)
        }
    }
}
