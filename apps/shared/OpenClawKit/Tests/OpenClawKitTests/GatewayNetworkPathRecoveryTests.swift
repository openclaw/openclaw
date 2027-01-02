import Foundation
import OpenClawProtocol
import Synchronization
import Testing
@testable import OpenClawKit

#if DEBUG
private final class PathRecoveryEvents<Value: Sendable>: Sendable {
    private struct State {
        var values: [Value] = []
        var waiters: [(Int, CheckedContinuation<Void, Never>)] = []
    }

    private let state = Mutex(State())

    func record(_ value: Value) {
        self.state.withLock { state in
            state.values.append(value)
            let valueCount = state.values.count
            state.waiters.removeAll { count, continuation in
                guard valueCount >= count else { return false }
                continuation.resume()
                return true
            }
        }
    }

    func wait(forCount count: Int) async {
        await withCheckedContinuation { continuation in
            self.state.withLock { state in
                if state.values.count >= count {
                    continuation.resume()
                } else {
                    state.waiters.append((count, continuation))
                }
            }
        }
    }

    var values: [Value] {
        self.state.withLock { $0.values }
    }
}

private final class PathRecoverySleep: Sendable {
    private let pending = Mutex<[UUID: CheckedContinuation<Void, Error>]>([:])
    let started = PathRecoveryEvents<Duration>()
    let cancelled = PathRecoveryEvents<Void>()

    func sleep(_ duration: Duration) async throws {
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                self.pending.withLock { pending in
                    if Task.isCancelled {
                        continuation.resume(throwing: CancellationError())
                    } else {
                        pending[id] = continuation
                    }
                }
                self.started.record(duration)
            }
        } onCancel: {
            let continuation = self.pending.withLock { $0.removeValue(forKey: id) }
            continuation?.resume(throwing: CancellationError())
            self.cancelled.record(())
        }
    }

    func release() {
        let continuations = self.pending.withLock { pending in
            defer { pending.removeAll() }
            return Array(pending.values)
        }
        continuations.forEach { $0.resume() }
    }
}

/// Hands out one scripted fake socket per connect attempt.
private final class ScriptedGatewaySession: WebSocketSessioning, Sendable {
    private let script: @Sendable (Int) -> FakeGatewayWebSocketTask
    private let tasks = Mutex<[FakeGatewayWebSocketTask]>([])
    let made = PathRecoveryEvents<Void>()

    init(_ script: @escaping @Sendable (Int) -> FakeGatewayWebSocketTask) {
        self.script = script
    }

    func task(_ index: Int) -> FakeGatewayWebSocketTask? {
        self.tasks.withLock { index < $0.count ? $0[index] : nil }
    }

    func makeWebSocketTask(url: URL) -> WebSocketTaskBox {
        self.makeWebSocketTask(request: URLRequest(url: url))
    }

    func makeWebSocketTask(request: URLRequest) -> WebSocketTaskBox {
        _ = request
        let task = self.tasks.withLock { tasks in
            let task = self.script(tasks.count)
            tasks.append(task)
            return task
        }
        self.made.record(())
        return WebSocketTaskBox(task: task)
    }
}

private func storedDeviceTokenRetryGrant() -> [String: Any] {
    [
        "code": GatewayConnectAuthDetailCode.authTokenMismatch.rawValue,
        "message": "token mismatch",
        "details": ["canRetryWithDeviceToken": true],
    ]
}

private struct PathRecoveryFixture: Sendable {
    static let wifi = GatewayNetworkPath(isSatisfied: true, interfaces: ["wifi"])
    static let cellular = GatewayNetworkPath(isSatisfied: true, interfaces: ["cellular"])
    static let offline = GatewayNetworkPath(isSatisfied: false, interfaces: [])

    let channel: GatewayChannelActor
    let session: FakeGatewayWebSocketSession
    let paths: AsyncStream<GatewayNetworkPath>.Continuation
    let observed = PathRecoveryEvents<GatewayNetworkPath>()
    let recovered = PathRecoveryEvents<Void>()
    let connectFinished = PathRecoveryEvents<Void>()
    let terminated: PathRecoveryEvents<Void>
    let settle = PathRecoverySleep()

    func emit(_ path: GatewayNetworkPath) async {
        let count = self.observed.values.count + 1
        self.paths.yield(path)
        await self.observed.wait(forCount: count)
    }

    func settleNext(_ path: GatewayNetworkPath) async {
        let count = self.settle.started.values.count + 1
        await self.emit(path)
        await self.settle.started.wait(forCount: count)
        self.settle.release()
    }
}

extension GatewayChannelActor {
    fileprivate func announceRestart() {
        self.connectFailureBackoff.restartAnnounced = true
    }

    fileprivate func nextRetry() -> ContinuousClock.Instant? {
        self.connectFailureBackoff.deadline
    }

    fileprivate func configurePathRecoveryTest(
        fixture: PathRecoveryFixture,
        probeTimeout: Duration,
        reconnectSleep: @escaping @Sendable (Duration) async throws -> Void)
    {
        let settle = fixture.settle
        let observed = fixture.observed
        let recovered = fixture.recovered
        let connectFinished = fixture.connectFinished
        let settleDuration = Duration.milliseconds(17)
        self.networkPathSettleDuration = settleDuration
        self.networkPathProbeTimeout = probeTimeout
        self.testRecoverySleep = { duration in
            if duration == settleDuration {
                try await settle.sleep(duration)
            } else {
                try await reconnectSleep(duration)
            }
        }
        self.testNetworkPathObserved = { observed.record($0) }
        self.testNetworkPathRecoveryFinished = { recovered.record(()) }
        self.testConnectRunFinishedHandler = { connectFinished.record(()) }
    }

    fileprivate func seedPathRecoveryConnectBackoff(_ sleep: PathRecoverySleep?) {
        for _ in 0..<7 {
            self.connectFailureBackoff.record(
                error: URLError(.networkConnectionLost),
                pendingDeviceTokenRetry: false,
                supportedProtocols: 3...4)
        }
        if let sleep {
            self.testConnectFailureBackoffWaitHandler = { try await sleep.sleep(.seconds(30)) }
        }
    }

    fileprivate func hasPathRecoveryConnectBackoff() -> Bool {
        self.connectFailureBackoff.deadline != nil
    }

    /// Keepalive recovery at the full 30-second rung, ready to connect now.
    fileprivate func seedKeepaliveRecoveryAtFullCooldown() {
        self.connectFailureBackoff.recoveringFromKeepalive = true
        self.seedPathRecoveryConnectBackoff(nil)
        if let deadline = self.connectFailureBackoff.deadline {
            self.connectFailureBackoff.clear(deadline: deadline)
        }
    }

    fileprivate func recordConnectFailures(_ count: Int) {
        for _ in 0..<count {
            self.connectFailureBackoff.record(
                error: URLError(.cannotConnectToHost),
                pendingDeviceTokenRetry: false,
                supportedProtocols: 3...4)
        }
    }

    /// Seconds the next challenge may wait: 6 normally, 30 when it borrows the cooldown.
    fileprivate func nextChallengeSeconds() -> Double {
        var probe = self.connectFailureBackoff
        return probe.beginChallenge(timeoutSeconds: 6, handshakeTimeoutSeconds: 30)
    }

    fileprivate func setKeepaliveSleep(_ sleep: PathRecoverySleep) {
        self.testKeepaliveSleep = { try await sleep.sleep($0) }
    }
}

/// Runs one keepalive round on `socket`: wakes the loop, waits for its ping, answers it.
private func answerKeepalive(
    round: Int,
    sleep: PathRecoverySleep,
    socket: FakeGatewayWebSocketTask,
    error: Error?) async
{
    await sleep.started.wait(forCount: round)
    sleep.release()
    await socket.waitForPings(count: round)
    socket.finishPongs(error: error)
}

private func withPathRecoveryFixture(
    probeTimeout: Duration = .seconds(5),
    reconnectSleep: @escaping @Sendable (Duration) async throws -> Void = { _ in },
    helloDelayNanoseconds: UInt64 = 0,
    onAdmission: (@Sendable (UInt64) async -> Void)? = nil,
    disconnectHandler: (@Sendable (String, UInt64) async -> Void)? = nil,
    extraHeadersProvider: (@Sendable () async throws -> [String: String])? = nil,
    body: (PathRecoveryFixture) async throws -> Void) async throws
{
    let stream = AsyncStream<GatewayNetworkPath>.makeStream(bufferingPolicy: .bufferingNewest(1))
    let terminated = PathRecoveryEvents<Void>()
    stream.continuation.onTermination = { _ in terminated.record(()) }
    let session = FakeGatewayWebSocketSession(helloDelayNanoseconds: helloDelayNanoseconds)
    let channel = try GatewayChannelActor(
        url: #require(URL(string: "wss://gateway.example.invalid")),
        token: nil,
        session: WebSocketSessionBox(session: session),
        connectSnapshotAdmissionHandler: { _, generation in await onAdmission?(generation) },
        connectOptions: GatewayConnectOptions(
            role: "node", scopes: [], caps: [], commands: [], permissions: [:],
            clientId: "openclaw-ios-test", clientMode: "node", clientDisplayName: "iOS Test",
            includeDeviceIdentity: false,
            allowStoredDeviceAuth: false),
        disconnectHandler: disconnectHandler,
        extraHeadersProvider: extraHeadersProvider,
        networkPathUpdates: { stream.stream })
    let fixture = PathRecoveryFixture(
        channel: channel, session: session, paths: stream.continuation, terminated: terminated)
    await channel.configurePathRecoveryTest(
        fixture: fixture, probeTimeout: probeTimeout, reconnectSleep: reconnectSleep)
    do {
        try await body(fixture)
        await channel.shutdown()
    } catch {
        await channel.shutdown()
        stream.continuation.finish()
        throw error
    }
    stream.continuation.finish()
}

struct GatewayNetworkPathRecoveryTests {
    @Test
    func `missing pong after a settled path change retires requests and reconnects`() async throws {
        try await withPathRecoveryFixture(probeTimeout: .zero) { fixture in
            try await fixture.channel.connect()
            await fixture.emit(PathRecoveryFixture.wifi)
            let oldSocket = try #require(fixture.session.latestTask())
            oldSocket.holdPongs()
            let pending = Task {
                try await fixture.channel.request(method: "health", params: nil, timeoutMs: 0)
            }
            await oldSocket.waitForSentRequests(method: "health", count: 1)

            await fixture.settleNext(PathRecoveryFixture.cellular)
            await fixture.recovered.wait(forCount: 1)
            await fixture.session.waitForTasks(count: 2)
            try await fixture.channel.connect()

            switch await pending.result {
            case .success:
                Issue.record("The retired socket left its request alive")
            case let .failure(error):
                #expect(error.localizedDescription == "gateway socket unresponsive after a network change")
            }
            #expect(oldSocket.snapshotPingCount() == 1)
            #expect(oldSocket.state == .canceling)
            #expect(fixture.session.snapshotMakeCount() == 2)
            #expect(fixture.session.latestTask()?.sentRequestCount(method: "connect") == 1)
            oldSocket.finishPongs()
        }
    }

    @Test(arguments: ["chat.send", "sessions.create", "agents.list", "sessions.branches.list"])
    func `a silent chat send reports socket loss without replaying the message`(method: String) async throws {
        try await withPathRecoveryFixture { fixture in
            await fixture.channel.setKeepaliveSleep(PathRecoverySleep())
            try await fixture.channel.connect()
            let socket = try #require(fixture.session.latestTask())
            let generation = try #require(await fixture.channel.currentConnectionGeneration())
            socket.holdPongs()
            let sending = Task {
                try await GatewayChannelActor.$preparingChatSend
                    .withValue(!["chat.send", "sessions.create"].contains(method)) {
                        try await fixture.channel.request(
                            method: method,
                            params: nil,
                            timeoutMs: 0,
                            ifCurrentConnectionGeneration: generation,
                            reportSocketLoss: true)
                    }
            }
            for _ in 0..<1000 where socket.snapshotPingCount() == 0 {
                try await Task.sleep(for: .milliseconds(5))
            }
            try #require(socket.snapshotPingCount() == 1)
            socket.finishPongs(error: URLError(.timedOut))
            await #expect(throws: GatewayRequestSocketLost.self) { try await sending.value }
            await fixture.session.waitForTasks(count: 2)
            try await fixture.channel.connect()
            #expect(socket.sentRequestCount(method: method) == 1)
            #expect(fixture.session.latestTask()?.sentRequestCount(method: method) == 0)
        }
    }

    @Test
    func `healthy pong preserves the connected socket`() async throws {
        try await withPathRecoveryFixture { fixture in
            try await fixture.channel.connect()
            await fixture.emit(PathRecoveryFixture.wifi)
            let socket = try #require(fixture.session.latestTask())
            let generation = await fixture.channel.currentConnectionGeneration()

            await fixture.settleNext(PathRecoveryFixture.cellular)
            await fixture.recovered.wait(forCount: 1)

            #expect(socket.snapshotPingCount() == 1)
            #expect(fixture.session.snapshotMakeCount() == 1)
            #expect(await fixture.channel.currentConnectionGeneration() == generation)
        }
    }

    @Test
    func `overlapping settled changes share one probe for a socket generation`() async throws {
        try await withPathRecoveryFixture { fixture in
            try await fixture.channel.connect()
            await fixture.emit(PathRecoveryFixture.wifi)
            let socket = try #require(fixture.session.latestTask())
            socket.holdPongs()
            await fixture.settleNext(PathRecoveryFixture.cellular)
            await socket.waitForPings(count: 1)

            await fixture.settleNext(GatewayNetworkPath(isSatisfied: true, interfaces: ["vpn"]))
            await fixture.recovered.wait(forCount: 1)
            #expect(socket.snapshotPingCount() == 1)

            socket.finishPongs()
            await fixture.recovered.wait(forCount: 2)
            #expect(fixture.session.snapshotMakeCount() == 1)
            #expect(await fixture.channel.currentConnectionGeneration() != nil)
        }
    }

    @Test
    func `an old probe failure cannot retire a replacement socket`() async throws {
        try await withPathRecoveryFixture { fixture in
            try await fixture.channel.connect()
            await fixture.emit(PathRecoveryFixture.wifi)
            let oldSocket = try #require(fixture.session.latestTask())
            oldSocket.holdPongs()
            await fixture.settleNext(PathRecoveryFixture.cellular)
            await oldSocket.waitForPings(count: 1)

            oldSocket.emitReceiveFailure()
            await fixture.session.waitForTasks(count: 2)
            try await fixture.channel.connect()
            let replacementGeneration = await fixture.channel.currentConnectionGeneration()
            oldSocket.finishPongs(error: URLError(.networkConnectionLost))
            await fixture.recovered.wait(forCount: 1)

            #expect(fixture.session.snapshotMakeCount() == 2)
            #expect(fixture.session.latestTask()?.state == .running)
            #expect(await fixture.channel.currentConnectionGeneration() == replacementGeneration)
        }
    }

    @Test
    func `satisfied path wakes the shared reconnect cooldown and coalesced callers`() async throws {
        let reconnect = PathRecoverySleep()
        let upgrade = PathRecoverySleep()
        let upgradeCalls = PathRecoveryEvents<Void>()
        try await withPathRecoveryFixture(
            reconnectSleep: { try await reconnect.sleep($0) },
            extraHeadersProvider: {
                upgradeCalls.record(())
                if upgradeCalls.values.count > 1 { try await upgrade.sleep(.zero) }
                return [:]
            }) { fixture in
                try await fixture.channel.connect()
                await fixture.emit(PathRecoveryFixture.offline)
                let oldSocket = try #require(fixture.session.latestTask())
                await fixture.channel.seedPathRecoveryConnectBackoff(reconnect)
                oldSocket.emitReceiveFailure()
                await reconnect.started.wait(forCount: 1)
                #expect(reconnect.started.values == [.seconds(30)])
                let caller = Task { try await fixture.channel.connect() }

                await fixture.settleNext(PathRecoveryFixture.wifi)
                await upgrade.started.wait(forCount: 1)
                #expect(reconnect.cancelled.values.count == 1)
                #expect(await fixture.channel.hasPathRecoveryConnectBackoff() == false)

                upgrade.release()
                try await caller.value
                #expect(fixture.session.snapshotMakeCount() == 2)
                #expect(upgradeCalls.values.count == 2)
            }
    }

    @Test(arguments: [false, true])
    func `a satisfied path leaves authentication paused`(legacyProtocolMismatch: Bool) async throws {
        let upgradeCalls = PathRecoveryEvents<Void>()
        try await withPathRecoveryFixture(extraHeadersProvider: {
            upgradeCalls.record(())
            if upgradeCalls.values.count > 1 {
                if legacyProtocolMismatch {
                    throw GatewayConnectAuthError(
                        message: "protocol mismatch",
                        detailCode: "INVALID_REQUEST",
                        canRetryWithDeviceToken: false,
                        expectedProtocol: 1)
                }
                throw GatewayExternalAuthorizationError()
            }
            return [:]
        }) { fixture in
            try await fixture.channel.connect()
            await fixture.emit(PathRecoveryFixture.offline)
            let oldSocket = try #require(fixture.session.latestTask())
            oldSocket.emitReceiveFailure()
            await fixture.connectFinished.wait(forCount: 2)

            await fixture.settleNext(PathRecoveryFixture.wifi)
            await fixture.recovered.wait(forCount: 1)

            #expect(upgradeCalls.values.count == 2)
            #expect(fixture.session.snapshotMakeCount() == 1)
            #expect(oldSocket.snapshotPingCount() == 0)
            #expect(await fixture.channel.currentConnectionGeneration() == nil)
        }
    }

    @Test
    func `initial repeated unsatisfied and unsettled path changes do not probe`() async throws {
        try await withPathRecoveryFixture { fixture in
            try await fixture.channel.connect()
            let socket = try #require(fixture.session.latestTask())
            await fixture.emit(PathRecoveryFixture.wifi)
            await fixture.emit(PathRecoveryFixture.wifi)
            #expect(fixture.settle.started.values.isEmpty)

            await fixture.emit(PathRecoveryFixture.cellular)
            await fixture.settle.started.wait(forCount: 1)
            await fixture.emit(PathRecoveryFixture.wifi)
            await fixture.settle.cancelled.wait(forCount: 1)
            #expect(socket.snapshotPingCount() == 0)

            await fixture.settleNext(PathRecoveryFixture.offline)
            await fixture.recovered.wait(forCount: 1)
            await fixture.emit(PathRecoveryFixture.offline)
            #expect(fixture.settle.started.values.count == 2)
            #expect(socket.snapshotPingCount() == 0)
            #expect(fixture.session.snapshotMakeCount() == 1)
        }
    }

    @Test
    func `consecutive keepalive misses reconnect before the tick watchdog`() async throws {
        let keepalive = PathRecoverySleep()
        try await withPathRecoveryFixture { fixture in
            await fixture.channel.setKeepaliveSleep(keepalive)
            try await fixture.channel.connect()
            let oldSocket = try #require(fixture.session.latestTask())
            oldSocket.holdPongs()

            await answerKeepalive(round: 1, sleep: keepalive, socket: oldSocket, error: URLError(.timedOut))
            await keepalive.started.wait(forCount: 2)
            // One lost pong alone keeps the socket.
            try #require(fixture.session.snapshotMakeCount() == 1)
            await answerKeepalive(round: 2, sleep: keepalive, socket: oldSocket, error: URLError(.timedOut))
            // Either the old loop sleeps again or the replacement socket starts its own loop.
            await keepalive.started.wait(forCount: 3)

            #expect(oldSocket.snapshotPingCount() == 2)
            #expect(oldSocket.state == .canceling)
            #expect(fixture.session.snapshotMakeCount() == 2)
            try await fixture.channel.connect()
            #expect(fixture.session.latestTask()?.sentRequestCount(method: "connect") == 1)
        }
    }

    private enum RecoveryWake: Sendable, CaseIterable { case none, beforeNonce, afterLateNonce, app, duringAdmission }

    @Test(arguments: RecoveryWake.allCases)
    private func `a late challenge or readiness wake restores a shared keepalive reconnect`(
        wake: RecoveryWake) async throws
    {
        let keepalive = PathRecoverySleep()
        let upgrades = PathRecoveryEvents<Void>()
        let disconnected = PathRecoveryEvents<UInt64>()
        let admission = PathRecoverySleep()
        let admissions = PathRecoveryEvents<UInt64>()
        let helloDelay: UInt64 = wake == .afterLateNonce || wake == .app ? 1_000_000_000 : 0
        try await withPathRecoveryFixture(helloDelayNanoseconds: helloDelay, onAdmission: { generation in
            admissions.record(generation)
            if wake == .duringAdmission, admissions.values.count == 2 { try? await admission.sleep(.seconds(30)) }
        }, disconnectHandler: { _, generation in
            disconnected.record(generation)
        }, extraHeadersProvider: {
            upgrades.record(())
            if (2...6).contains(upgrades.values.count) { throw URLError(.cannotConnectToHost) }
            return [:]
        }) { fixture in
            await fixture.channel.setKeepaliveSleep(keepalive)
            try await fixture.channel.connect()
            let oldSocket = try #require(fixture.session.latestTask())
            let connectedGeneration = try #require(await fixture.channel.currentConnectionGeneration())
            oldSocket.holdPongs()
            // Traffic returns after the ordinary six-second nonce deadline, during the retry delay.
            fixture.session.delayChallenge(nanoseconds: wake == .beforeNonce ? 30_000_000_000 : 7_000_000_000)
            await answerKeepalive(round: 1, sleep: keepalive, socket: oldSocket, error: URLError(.timedOut))
            await answerKeepalive(round: 2, sleep: keepalive, socket: oldSocket, error: URLError(.timedOut))
            try await AsyncTimeout.withTimeout(seconds: 15, onTimeout: { URLError(.timedOut) }) {
                await fixture.session.waitForTasks(count: 2)
                let caller = Task { try await fixture.channel.connect() }
                if wake != .none {
                    if wake == .duringAdmission {
                        await admission.started.wait(forCount: 1)
                    } else if helloDelay > 0 {
                        let stalled = try #require(fixture.session.latestTask())
                        await stalled.waitForSentRequests(method: "connect", count: 1)
                    } else {
                        try await Task.sleep(for: .seconds(7))
                    }
                    fixture.session.delayChallenge(nanoseconds: 0)
                    if helloDelay > 0 { await fixture.channel.recoverAfterSuspension(replacing: nil) }
                    if wake != .app { await fixture.channel.clearConnectFailureBackoff() }
                    if wake == .duringAdmission {
                        #expect(admission.cancelled.values.isEmpty)
                        admission.release()
                    }
                    try await AsyncTimeout.withTimeout(seconds: 3, onTimeout: { URLError(.timedOut) }) {
                        try await caller.value
                    }
                } else {
                    try await caller.value
                }
            }
            // Never publish an internal retry as an application disconnect for an unaccepted socket.
            #expect(disconnected.values == [connectedGeneration])
            #expect(oldSocket.state == .canceling)
            #expect(admissions.values.count == 2)
            #expect(fixture.session.snapshotMakeCount() == (wake == .beforeNonce || wake == .afterLateNonce ? 3 : 2))
            #expect(fixture.session.latestTask()?.sentRequestCount(method: "connect") == 1)
        }
    }

    @Test
    func `returning to the app replaces an unresponsive socket without a retry delay`() async throws {
        try await withPathRecoveryFixture { fixture in
            try await fixture.channel.connect()
            let generation = try #require(await fixture.channel.currentConnectionGeneration())
            let oldSocket = try #require(fixture.session.latestTask())
            let missed = Task { try await fixture.channel.request(method: "health", params: nil, timeoutMs: 0) }
            await oldSocket.waitForSentRequests(method: "health", count: 1)

            await fixture.channel.recoverAfterSuspension(replacing: generation)
            await fixture.session.waitForTasks(count: 2)
            try await fixture.channel.connect()
            await #expect(throws: (any Error).self) { try await missed.value }
            #expect(oldSocket.state == .canceling)

            await fixture.channel.recoverAfterSuspension(replacing: generation)
            await fixture.channel.recoverAfterSuspension(replacing: nil)
            #expect(fixture.session.snapshotMakeCount() == 2)
        }
    }

    @Test
    func `returning to the app restarts only a handshake that stalled before it`() async throws {
        let session = ScriptedGatewaySession { index in
            index == 0
                ? FakeGatewayWebSocketTask(challenge: (30_000_000_000, "nonce-1"))
                : FakeGatewayWebSocketTask()
        }
        let channel = try GatewayChannelActor(
            url: #require(URL(string: "ws://127.0.0.1:18789")),
            token: nil,
            session: WebSocketSessionBox(session: session),
            networkPathUpdates: nil)
        let connecting = Task { try await channel.connect() }
        await session.made.wait(forCount: 1)
        await channel.recoverAfterSuspension(replacing: nil)
        #expect(session.task(1) == nil)

        try await Task.sleep(for: .milliseconds(1100))
        await channel.recoverAfterSuspension(replacing: nil)
        await session.made.wait(forCount: 2)
        try await connecting.value
        await channel.shutdown()
    }

    @Test
    func `listening during a keepalive cooldown preserves the retry rate`() {
        var backoff = GatewayConnectFailureBackoff()
        let start = ContinuousClock.now
        let timeout = URLError(.timedOut)
        func record(_ policy: inout GatewayConnectFailureBackoff, _ error: Error, at seconds: Int) {
            policy.record(
                error: error,
                pendingDeviceTokenRetry: false,
                supportedProtocols: 3...4,
                now: start.advanced(by: .seconds(seconds)))
        }
        backoff.recoveringFromKeepalive = true
        // At shorter rungs a delayed hello could outlive the original retry slot.
        for _ in 0..<6 {
            #expect(backoff.beginChallenge(timeoutSeconds: 6, handshakeTimeoutSeconds: 30, now: start) == 6)
            record(&backoff, timeout, at: 0)
        }
        #expect(backoff.beginChallenge(timeoutSeconds: 6, handshakeTimeoutSeconds: 30, now: start) == 30)
        #expect(!backoff.isBorrowingCooldown(now: start.advanced(by: .seconds(5))))
        #expect(backoff.isBorrowingCooldown(now: start.advanced(by: .seconds(7))))
        var refused = backoff
        record(&refused, URLError(.cannotConnectToHost), at: 1)
        #expect(refused.deadline == start.advanced(by: .seconds(31)))
        var answered = backoff
        answered.receivedChallenge(now: start.advanced(by: .seconds(1)))
        #expect(!answered.isBorrowingCooldown(now: start.advanced(by: .seconds(7))))
        record(&answered, timeout, at: 20)
        #expect(answered.deadline == start.advanced(by: .seconds(50)))
        let losses: [Error] = [URLError(.networkConnectionLost), POSIXError(.ECONNRESET)]
        for loss in losses {
            var closed = backoff
            record(&closed, loss, at: 20)
            #expect(closed.deadline == start.advanced(by: .seconds(36)))
        }
        var denied = backoff
        record(&denied, URLError(.userAuthenticationRequired), at: 20)
        #expect(denied.deadline == start.advanced(by: .seconds(50)))
        var late = backoff
        late.receivedChallenge(now: start.advanced(by: .milliseconds(29600)))
        #expect(late.isBorrowingCooldown(now: start.advanced(by: .seconds(30))))
        record(&late, timeout, at: 30)
        #expect(late.deadline == start.advanced(by: .seconds(36)))
        // The outer 30-second handshake deadline wins. Only the unspent six seconds remain.
        record(&backoff, timeout, at: 30)
        #expect(backoff.deadline == start.advanced(by: .seconds(36)))
        backoff.reset()
        #expect(backoff.beginChallenge(timeoutSeconds: 6, handshakeTimeoutSeconds: 30, now: start) == 6)
    }

    @Test
    func `an announced restart keeps retries short for ninety seconds`() throws {
        let start = ContinuousClock.now
        func wait(_ policy: inout GatewayConnectFailureBackoff, _ error: Error, at seconds: Int) throws -> Duration {
            let now = start.advanced(by: .seconds(seconds))
            policy.record(error: error, pendingDeviceTokenRetry: false, supportedProtocols: 3...4, now: now)
            return try now.duration(to: #require(policy.deadline))
        }
        let refused = URLError(.cannotConnectToHost)
        var restarting = GatewayConnectFailureBackoff()
        restarting.restartAnnounced = true
        for (second, shortest) in [(0, 200), (9, 200), (10, 500), (34, 500), (35, 1500), (89, 1500)] {
            let pause = try wait(&restarting, refused, at: second)
            #expect(pause >= .milliseconds(shortest) && pause <= .milliseconds(shortest * 6 / 5))
        }
        for reason in ["startup-sidecars", "gateway-restarting"] {
            let starting = GatewayConnectAuthError(
                message: reason, detailCode: "UNAVAILABLE", canRetryWithDeviceToken: false, detailsReason: reason)
            #expect(try wait(&restarting, starting, at: 34) <= .milliseconds(600))
        }
        restarting.resetDelay()
        #expect(try wait(&restarting, refused, at: 50) >= .milliseconds(1500))
        let signedOut = GatewayConnectAuthError(
            message: "no", detailCode: "AUTH_PASSWORD_MISMATCH", canRetryWithDeviceToken: false)
        #expect(try wait(&restarting, signedOut, at: 51) == .milliseconds(500))
        restarting.resetDelay()
        #expect(try wait(&restarting, refused, at: 90) == .milliseconds(500))
        #expect(try wait(&restarting, refused, at: 91) == .seconds(1))

        var stopped = GatewayConnectFailureBackoff()
        #expect(try wait(&stopped, refused, at: 0) == .milliseconds(500))
        #expect(try wait(&stopped, refused, at: 1) == .seconds(1))
    }

    @Test
    func `an unreachable Gateway is tried again within five seconds`() throws {
        func longestPause(_ error: Error, answered: Bool = false) throws -> Duration {
            var policy = GatewayConnectFailureBackoff()
            let now = ContinuousClock.now
            for _ in 0..<10 {
                if answered { policy.receivedChallenge() }
                policy.record(error: error, pendingDeviceTokenRetry: false, supportedProtocols: 3...4, now: now)
            }
            return try now.duration(to: #require(policy.deadline))
        }
        #expect(try longestPause(URLError(.cannotConnectToHost)) == .seconds(5))
        #expect(try longestPause(URLError(.timedOut)) == .seconds(5))
        #expect(try longestPause(URLError(.timedOut), answered: true) == .seconds(30))
        #expect(try longestPause(URLError(.badServerResponse)) == .seconds(30))
        #expect(try longestPause(GatewayConnectAuthError(
            message: "no", detailCode: "AUTH_PASSWORD_MISMATCH", canRetryWithDeviceToken: false)) == .seconds(30))
    }

    @Test(.timeLimit(.minutes(1)), arguments: [true, false])
    func `only a restart notice shortens the first retry`(restarts: Bool) async throws {
        let reconnect = PathRecoverySleep()
        try await withPathRecoveryFixture(reconnectSleep: { try await reconnect.sleep($0) }) { fixture in
            try await fixture.channel.connect()
            let socket = try #require(fixture.session.latestTask())
            var payload = ["reason": AnyCodable("update")]
            if restarts { payload["restartExpectedMs"] = AnyCodable(1500) }
            try socket.emitEvent(EventFrame(type: "event", event: "shutdown", payload: AnyCodable(payload)))
            socket.emitReceiveFailure()
            await reconnect.started.wait(forCount: 1)
            let pause = try #require(reconnect.started.values.first)
            #expect((pause <= .milliseconds(240)) == restarts)
            reconnect.release()
        }
    }

    @Test(.timeLimit(.minutes(1)), arguments: ["startup-sidecars", "gateway-restarting"])
    func `a restarting Gateway sets the shortest retry pause`(reason: String) async throws {
        let session = ScriptedGatewaySession { _ in
            FakeGatewayWebSocketTask(connectError: [
                "code": "UNAVAILABLE",
                "message": "gateway starting; retry shortly",
                "retryable": true,
                "retryAfterMs": 20000,
                "details": ["reason": reason],
            ])
        }
        let channel = try GatewayChannelActor(
            url: #require(URL(string: "ws://127.0.0.1:18789")),
            token: nil,
            session: WebSocketSessionBox(session: session),
            networkPathUpdates: nil)
        await channel.announceRestart()
        let started = ContinuousClock.now
        await #expect(throws: GatewayConnectAuthError.self) { try await channel.connect() }
        let answered = ContinuousClock.now
        let retry = try #require(await channel.nextRetry())
        #expect(started.duration(to: retry) >= .seconds(20))
        #expect(answered.duration(to: retry) <= .seconds(24))
        await channel.shutdown()
    }

    @Test
    func `a readiness wake resets the delay but keeps keepalive recovery for later failures`() async throws {
        try await withPathRecoveryFixture { fixture in
            await fixture.channel.seedKeepaliveRecoveryAtFullCooldown()
            #expect(await fixture.channel.nextChallengeSeconds() == 30)

            await fixture.channel.clearConnectFailureBackoff()
            // The wake restarts the delay, so the next short rung cannot borrow the cooldown.
            #expect(await fixture.channel.hasPathRecoveryConnectBackoff() == false)
            #expect(await fixture.channel.nextChallengeSeconds() == 6)

            // Later failures of the same recovery climb back to the borrowed slot.
            await fixture.channel.recordConnectFailures(6)
            #expect(await fixture.channel.nextChallengeSeconds() == 30)

            // An accepted hello ends the recovery.
            try await fixture.channel.connect()
            await fixture.channel.recordConnectFailures(7)
            #expect(await fixture.channel.nextChallengeSeconds() == 6)
        }
    }

    enum DeviceTokenRetryRoute: Sendable, CaseIterable { case wakeBeforeNonce, silentRoute, rejectedAfterSend }

    @Test(.stateDirectoryIsolated, arguments: DeviceTokenRetryRoute.allCases)
    func `a stored device token retry never borrows the keepalive cooldown`(route: DeviceTokenRetryRoute) async throws {
        let identity = DeviceIdentityStore.loadOrCreate()
        _ = DeviceAuthStore.storeToken(deviceId: identity.deviceId, role: "operator", token: "synthetic-device-token")
        let session = ScriptedGatewaySession { index in
            switch index {
            case 0:
                FakeGatewayWebSocketTask(connectError: storedDeviceTokenRetryGrant())
            case 1 where route == .wakeBeforeNonce:
                FakeGatewayWebSocketTask(challenge: (3_000_000_000, "nonce-2"))
            case 1 where route == .silentRoute:
                FakeGatewayWebSocketTask(challenge: (60_000_000_000, "nonce-2"))
            case 1:
                FakeGatewayWebSocketTask(connectError: storedDeviceTokenRetryGrant())
            default:
                FakeGatewayWebSocketTask()
            }
        }
        let channel = try GatewayChannelActor(
            url: #require(URL(string: "ws://127.0.0.1:18789")),
            token: "synthetic-shared-token",
            session: WebSocketSessionBox(session: session),
            connectOptions: GatewayConnectOptions(
                role: "operator",
                scopes: ["operator.read"],
                caps: [],
                commands: [],
                permissions: [:],
                clientId: "openclaw-ios-test",
                clientMode: "ui",
                clientDisplayName: "iOS Test"),
            networkPathUpdates: nil)
        do {
            // Keepalive recovery at the capped delay could borrow the cooldown; the granted retry must not.
            await channel.seedKeepaliveRecoveryAtFullCooldown()
            await #expect(throws: GatewayConnectAuthError.self) { try await channel.connect() }
            await session.made.wait(forCount: 2)
            let started = ContinuousClock.now
            let retry = try #require(session.task(1))
            let caller = Task { try await channel.connect() }
            switch route {
            case .wakeBeforeNonce:
                // No borrowed deadline exists, so the wake leaves this handshake and its retry alone.
                try await Task.sleep(for: .seconds(1))
                await channel.clearConnectFailureBackoff()
                try await caller.value
                #expect(retry.latestConnectAuth()?["deviceToken"] as? String == "synthetic-device-token")
            case .silentRoute:
                // The challenge gets the ordinary six seconds, not the borrowed thirty.
                _ = try? await AsyncTimeout.withTimeout(
                    seconds: 20,
                    onTimeout: { URLError(.timedOut) },
                    operation: { try await caller.value })
                #expect(started.duration(to: .now) < .seconds(12))
                #expect(retry.sentRequestCount(method: "connect") == 0)
            case .rejectedAfterSend:
                // A sent and rejected retry is spent; the next connect never replays it.
                await #expect(throws: GatewayConnectAuthError.self) { try await caller.value }
                #expect(retry.latestConnectAuth()?["deviceToken"] as? String == "synthetic-device-token")
                await channel.clearConnectFailureBackoff()
                try await channel.connect()
                let next = try #require(session.task(2)?.latestConnectAuth())
                #expect(next["token"] as? String == "synthetic-shared-token")
                #expect(next["deviceToken"] == nil)
            }
        } catch {
            await channel.shutdown()
            throw error
        }
        await channel.shutdown()
    }

    @Test
    func `a socket that is no longer connected is a transport loss during a borrowed challenge`() {
        var backoff = GatewayConnectFailureBackoff()
        let start = ContinuousClock.now
        backoff.recoveringFromKeepalive = true
        for _ in 0..<6 {
            backoff.record(
                error: URLError(.timedOut), pendingDeviceTokenRetry: false, supportedProtocols: 3...4, now: start)
        }
        #expect(backoff.beginChallenge(timeoutSeconds: 6, handshakeTimeoutSeconds: 30, now: start) == 30)
        let notConnected: [Error] = [
            POSIXError(.ENOTCONN),
            NSError(domain: NSPOSIXErrorDomain, code: Int(POSIXErrorCode.ENOTCONN.rawValue)),
        ]
        for loss in notConnected {
            // Like ECONNRESET, keep the original retry slot: the six-second challenge plus 30 seconds.
            var lost = backoff
            lost.record(
                error: loss,
                pendingDeviceTokenRetry: false,
                supportedProtocols: 3...4,
                now: start.advanced(by: .seconds(20)))
            #expect(lost.deadline == start.advanced(by: .seconds(36)))
            // A pending device-token retry keeps its own short delay and borrows nothing.
            var pending = backoff
            pending.record(
                error: loss,
                pendingDeviceTokenRetry: true,
                supportedProtocols: 3...4,
                now: start.advanced(by: .seconds(20)))
            #expect(pending.deadline == start.advanced(by: .milliseconds(20250)))
        }
    }

    @Test
    func `a keepalive miss between healthy pongs keeps the socket`() async throws {
        let keepalive = PathRecoverySleep()
        try await withPathRecoveryFixture { fixture in
            await fixture.channel.setKeepaliveSleep(keepalive)
            try await fixture.channel.connect()
            let socket = try #require(fixture.session.latestTask())
            let generation = await fixture.channel.currentConnectionGeneration()
            socket.holdPongs()

            await answerKeepalive(round: 1, sleep: keepalive, socket: socket, error: URLError(.timedOut))
            await keepalive.started.wait(forCount: 2)
            // A replacement socket would never see the remaining pings, so stop here instead of hanging.
            try #require(fixture.session.snapshotMakeCount() == 1)
            await answerKeepalive(round: 2, sleep: keepalive, socket: socket, error: nil)
            await answerKeepalive(round: 3, sleep: keepalive, socket: socket, error: URLError(.timedOut))
            await keepalive.started.wait(forCount: 4)

            #expect(socket.snapshotPingCount() == 3)
            #expect(fixture.session.snapshotMakeCount() == 1)
            #expect(await fixture.channel.currentConnectionGeneration() == generation)
        }
    }

    @Test(arguments: [false, true])
    func `inbound frames between or during missed pongs keep a busy socket`(duringPing: Bool) async throws {
        let keepalive = PathRecoverySleep()
        try await withPathRecoveryFixture { fixture in
            await fixture.channel.setKeepaliveSleep(keepalive)
            try await fixture.channel.connect()
            let socket = try #require(fixture.session.latestTask())
            let generation = await fixture.channel.currentConnectionGeneration()
            socket.holdPongs()

            for round in 1...3 {
                await keepalive.started.wait(forCount: round)
                if duringPing {
                    keepalive.release()
                    await socket.waitForPings(count: round)
                }
                // Complete traffic proves liveness both between probes and while a pong is outstanding.
                let response = Task {
                    try await fixture.channel.request(method: "health", params: nil, timeoutMs: 0)
                }
                await socket.waitForSentRequests(method: "health", count: round)
                let id = try #require(socket.sentRequests(method: "health").last?["id"] as? String)
                socket.emitResponse(id: id, payload: [:])
                _ = try await response.value
                if !duringPing {
                    keepalive.release()
                    await socket.waitForPings(count: round)
                }
                socket.finishPongs(error: URLError(.timedOut))
                await keepalive.started.wait(forCount: round + 1)
                // A replacement socket would never see the next ping, so stop here instead of hanging.
                try #require(fixture.session.snapshotMakeCount() == 1)
            }

            #expect(socket.snapshotPingCount() == 3)
            #expect(fixture.session.snapshotMakeCount() == 1)
            #expect(await fixture.channel.currentConnectionGeneration() == generation)

            // A pre-ping response resets earlier misses, but must not forgive that ping's silence.
            if duringPing {
                await answerKeepalive(round: 4, sleep: keepalive, socket: socket, error: URLError(.timedOut))
                await keepalive.started.wait(forCount: 5)
                try #require(fixture.session.snapshotMakeCount() == 1)
            }
            let finalRound = duringPing ? 5 : 4
            await answerKeepalive(round: finalRound, sleep: keepalive, socket: socket, error: URLError(.timedOut))
            await keepalive.started.wait(forCount: finalRound + 1)
            #expect(socket.state == .canceling)
            #expect(fixture.session.snapshotMakeCount() == 2)
        }
    }

    @Test
    func `shutdown terminates path consumption and fences an outstanding probe`() async throws {
        try await withPathRecoveryFixture { fixture in
            try await fixture.channel.connect()
            await fixture.emit(PathRecoveryFixture.wifi)
            let socket = try #require(fixture.session.latestTask())
            socket.holdPongs()
            await fixture.settleNext(PathRecoveryFixture.cellular)
            await socket.waitForPings(count: 1)

            await fixture.channel.shutdown()
            await fixture.terminated.wait(forCount: 1)
            socket.finishPongs(error: URLError(.networkConnectionLost))
            await fixture.recovered.wait(forCount: 1)
            if case .terminated = fixture.paths.yield(PathRecoveryFixture.wifi) {
                // Stream cancellation makes the shutdown boundary observable without waiting on time.
            } else {
                Issue.record("Shutdown left network path consumption registered")
            }
            #expect(fixture.session.snapshotMakeCount() == 1)
            #expect(socket.snapshotPingCount() == 1)
            #expect(await fixture.channel.currentConnectionGeneration() == nil)
        }
    }
}
#endif
