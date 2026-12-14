import CryptoKit
import Foundation
import OpenClawProtocol
import Synchronization
import Testing
@testable import OpenClawKit

extension NSLock {
    fileprivate func withLock<T>(_ body: () -> T) -> T {
        lock()
        defer { self.unlock() }
        return body()
    }
}

private struct StateWaiters {
    private typealias Waiter = (isSatisfied: () -> Bool, continuation: CheckedContinuation<Void, Never>)
    private var waiters: [Waiter] = []

    mutating func append(_ continuation: CheckedContinuation<Void, Never>, until isSatisfied: @escaping () -> Bool) {
        self.waiters.append((isSatisfied, continuation))
    }

    mutating func resumeSatisfied() {
        self.waiters.removeAll { waiter in
            guard waiter.isSatisfied() else { return false }
            waiter.continuation.resume()
            return true
        }
    }
}

private final class InvokeCancellationFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var cancelled = false

    func markCancelled() {
        self.lock.withLock { self.cancelled = true }
    }

    func isCancelled() -> Bool {
        self.lock.withLock { self.cancelled }
    }
}

private actor StringCapture {
    private var value: String?
    private var recorded = false
    private var waiters = StateWaiters()

    func set(_ value: String?) {
        self.value = value
        self.recorded = true
        self.waiters.resumeSatisfied()
    }

    func waitForValue() async {
        guard !self.recorded else { return }
        await withCheckedContinuation { continuation in
            self.waiters.append(continuation) { self.recorded }
        }
    }

    func get() -> String? {
        self.value
    }
}

private final class PingWebSocketTask: WebSocketTasking, @unchecked Sendable {
    enum Behavior {
        case delayed(Duration)
        case omitted
        case callbacks([Error?])
    }

    private let behavior: Behavior

    init(_ behavior: Behavior) {
        self.behavior = behavior
    }

    var state: URLSessionTask.State {
        .running
    }

    func resume() {}

    func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        _ = (closeCode, reason)
    }

    func send(_ message: URLSessionWebSocketTask.Message) async throws {
        _ = message
    }

    func sendPing(pongReceiveHandler: @escaping @Sendable (Error?) -> Void) {
        switch self.behavior {
        case let .delayed(delay):
            Task {
                try? await Task.sleep(for: delay)
                pongReceiveHandler(nil)
            }
        case .omitted:
            _ = pongReceiveHandler
        case let .callbacks(callbacks):
            for callback in callbacks {
                pongReceiveHandler(callback)
            }
        }
    }

    func receive() async throws -> URLSessionWebSocketTask.Message {
        throw URLError(.badServerResponse)
    }

    func receive(
        completionHandler: @escaping @Sendable (Result<URLSessionWebSocketTask.Message, Error>) -> Void)
    {
        completionHandler(.failure(URLError(.badServerResponse)))
    }
}

final class FakeGatewayWebSocketTask: WebSocketTasking, @unchecked Sendable {
    private typealias ReceiveResult = Result<URLSessionWebSocketTask.Message, Error>

    private let lock = NSLock()
    private let helloAuth: [String: Any]?
    private let helloMethods: [String]
    private let helloCapabilities: [String]
    private let helloSessionDefaults: [String: Any]?
    private let helloControlUiBasePath: String?
    private let helloDelayNanoseconds: UInt64
    private let challenge: (delayNanoseconds: UInt64, nonce: String)
    private let challengeCapabilities: [String]
    private let connectError: [String: Any]?
    private let onConnectSent: (@Sendable () -> Void)?
    private var _state: URLSessionTask.State = .suspended
    private var resumeCount = 0
    private var connectRequestId: String?
    private var connectAuth: [String: Any]?
    private var connectDevice: [String: Any]?
    private var sentRequestMethods: [String] = []
    private var sentRequestPayloads: [[String: Any]] = []
    private var receivePhase = 0
    private var pendingReceiveHandler: (@Sendable (ReceiveResult) -> Void)?
    private var pendingInboundFrames: [ReceiveResult] = []
    private var holdsPongs = false
    private var pingCount = 0
    private var pendingPongs: [@Sendable (Error?) -> Void] = []
    private var waiters = StateWaiters()

    init(
        helloAuth: [String: Any]? = nil,
        helloMethods: [String] = [],
        helloCapabilities: [String] = [],
        helloSessionDefaults: [String: Any]? = nil,
        helloControlUiBasePath: String? = nil,
        helloDelayNanoseconds: UInt64 = 0,
        challenge: (delayNanoseconds: UInt64, nonce: String) = (0, "nonce-1"),
        challengeCapabilities: [String] = [],
        connectError: [String: Any]? = nil,
        onConnectSent: (@Sendable () -> Void)? = nil)
    {
        self.helloAuth = helloAuth
        self.helloMethods = helloMethods
        self.helloCapabilities = helloCapabilities
        self.helloSessionDefaults = helloSessionDefaults
        self.helloControlUiBasePath = helloControlUiBasePath
        self.helloDelayNanoseconds = helloDelayNanoseconds
        self.challenge = challenge
        self.challengeCapabilities = challengeCapabilities
        self.connectError = connectError
        self.onConnectSent = onConnectSent
    }

    var state: URLSessionTask.State {
        get { self.lock.withLock { self._state } }
        set { self.lock.withLock { self._state = newValue } }
    }

    func resume() {
        self.lock.withLock {
            self.resumeCount += 1
            self._state = .running
        }
    }

    func snapshotResumeCount() -> Int {
        self.lock.withLock { self.resumeCount }
    }

    func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        _ = (closeCode, reason)
        self.state = .canceling
        let handler = self.lock.withLock { () -> (@Sendable (Result<
            URLSessionWebSocketTask.Message,
            Error,
        >) -> Void)? in
            defer { self.pendingReceiveHandler = nil }
            return self.pendingReceiveHandler
        }
        handler?(Result<URLSessionWebSocketTask.Message, Error>.failure(URLError(.cancelled)))
    }

    func send(_ message: URLSessionWebSocketTask.Message) async throws {
        let data: Data? = switch message {
        case let .data(d): d
        case let .string(s): s.data(using: .utf8)
        @unknown default: nil
        }
        guard let data else { return }
        if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           obj["type"] as? String == "req",
           let method = obj["method"] as? String
        {
            self.lock.withLock {
                self.sentRequestMethods.append(method)
                self.sentRequestPayloads.append(obj)
                self.waiters.resumeSatisfied()
            }
            guard method == "connect", let id = obj["id"] as? String else { return }
            let params = obj["params"] as? [String: Any]
            let auth = (params?["auth"] as? [String: Any]) ?? [:]
            let device = params?["device"] as? [String: Any]
            self.lock.withLock {
                self.connectRequestId = id
                self.connectAuth = auth
                self.connectDevice = device
                self.waiters.resumeSatisfied()
            }
            self.onConnectSent?()
        }
    }

    func latestConnectAuth() -> [String: Any]? {
        self.lock.withLock { self.connectAuth }
    }

    func latestConnectDevice() -> [String: Any]? {
        self.lock.withLock { self.connectDevice }
    }

    func sentRequestCount(method: String) -> Int {
        self.lock.withLock { self.sentRequestMethods.count(where: { $0 == method }) }
    }

    func sentRequests(method: String) -> [[String: Any]] {
        self.lock.withLock {
            self.sentRequestPayloads.filter { $0["method"] as? String == method }
        }
    }

    func waitForSentRequests(method: String, count: Int) async {
        await withCheckedContinuation { continuation in
            self.lock.withLock {
                self.waiters.append(continuation) {
                    self.sentRequestMethods.count(where: { $0 == method }) >= count
                }
                self.waiters.resumeSatisfied()
            }
        }
    }

    func waitForConnectAuth() async {
        await withCheckedContinuation { continuation in
            self.lock.withLock {
                self.waiters.append(continuation) { self.connectAuth != nil }
                self.waiters.resumeSatisfied()
            }
        }
    }

    func waitForReceive() async {
        await withCheckedContinuation { continuation in
            self.lock.withLock {
                self.waiters.append(continuation) { self.pendingReceiveHandler != nil }
                self.waiters.resumeSatisfied()
            }
        }
    }

    func hasPendingReceiveHandler() -> Bool {
        self.lock.withLock { self.pendingReceiveHandler != nil }
    }

    func sendPing(pongReceiveHandler: @escaping @Sendable (Error?) -> Void) {
        let held = self.lock.withLock {
            self.pingCount += 1
            if self.holdsPongs { self.pendingPongs.append(pongReceiveHandler) }
            self.waiters.resumeSatisfied()
            return self.holdsPongs
        }
        if !held { pongReceiveHandler(nil) }
    }

    func holdPongs() {
        self.lock.withLock { self.holdsPongs = true }
    }

    func finishPongs(error: Error? = nil) {
        let callbacks = self.lock.withLock {
            defer { self.pendingPongs.removeAll() }
            return self.pendingPongs
        }
        callbacks.forEach { $0(error) }
    }

    func snapshotPingCount() -> Int {
        self.lock.withLock { self.pingCount }
    }

    func waitForPings(count: Int) async {
        await withCheckedContinuation { continuation in
            self.lock.withLock {
                self.waiters.append(continuation) { self.pingCount >= count }
                self.waiters.resumeSatisfied()
            }
        }
    }

    func receive() async throws -> URLSessionWebSocketTask.Message {
        let phase = self.lock.withLock { () -> Int in
            let current = self.receivePhase
            self.receivePhase += 1
            return current
        }
        if phase == 0 {
            if self.challenge.delayNanoseconds > 0 {
                try await Task.sleep(nanoseconds: self.challenge.delayNanoseconds)
            }
            return .data(Self.connectChallengeData(
                nonce: self.challenge.nonce,
                capabilities: self.challengeCapabilities))
        }
        if self.helloDelayNanoseconds > 0 {
            try await Task.sleep(nanoseconds: self.helloDelayNanoseconds)
        }
        for _ in 0..<50 {
            let id = self.lock.withLock { self.connectRequestId }
            if let id {
                if let connectError {
                    return .data(Self.connectErrorData(id: id, error: connectError))
                }
                return .data(Self.connectOkData(
                    id: id,
                    auth: self.helloAuth,
                    methods: self.helloMethods,
                    capabilities: self.helloCapabilities,
                    sessionDefaults: self.helloSessionDefaults,
                    controlUiBasePath: self.helloControlUiBasePath))
            }
            try await Task.sleep(nanoseconds: 1_000_000)
        }
        if let connectError {
            return .data(Self.connectErrorData(id: "connect", error: connectError))
        }
        return .data(Self.connectOkData(
            id: "connect",
            auth: self.helloAuth,
            methods: self.helloMethods,
            capabilities: self.helloCapabilities,
            sessionDefaults: self.helloSessionDefaults,
            controlUiBasePath: self.helloControlUiBasePath))
    }

    func receive(
        completionHandler: @escaping @Sendable (Result<URLSessionWebSocketTask.Message, Error>) -> Void)
    {
        let queued = self.lock.withLock { () -> ReceiveResult? in
            guard !self.pendingInboundFrames.isEmpty else {
                self.pendingReceiveHandler = completionHandler
                self.waiters.resumeSatisfied()
                return nil
            }
            return self.pendingInboundFrames.removeFirst()
        }
        if let queued {
            completionHandler(queued)
        }
    }

    func emitReceiveFailure() {
        self.lock.withLock { self._state = .canceling }
        self.emitInbound(.failure(URLError(.networkConnectionLost)))
    }

    func emitInvokeRequest(id: String, command: String, idempotencyKey: String? = nil) {
        self.emitInvokeRequest(
            id: id,
            command: command,
            paramsJSON: "{}",
            idempotencyKey: idempotencyKey)
    }

    func emitInvokeRequest(
        id: String,
        command: String,
        paramsJSON: String?,
        idempotencyKey: String? = nil)
    {
        self.emitInbound(.success(.data(Self.invokeRequestData(
            id: id,
            command: command,
            paramsJSON: paramsJSON,
            idempotencyKey: idempotencyKey))))
    }

    func emitResponse(id: String, payload: [String: Any], error: [String: Any]? = nil) {
        var frame: [String: Any] = [
            "type": "res",
            "id": id,
            "ok": error == nil,
        ]
        if let error {
            frame["error"] = error
        } else {
            frame["payload"] = payload
        }
        let data = (try? JSONSerialization.data(withJSONObject: frame)) ?? Data()
        self.emitInbound(.success(.data(data)))
    }

    func emitEvent(_ event: EventFrame) throws {
        try self.emitInbound(.success(.data(JSONEncoder().encode(event))))
    }

    func emitInvokeCancel(id: String) {
        let frame: [String: Any] = [
            "type": "event",
            "event": "node.invoke.cancel",
            "payload": ["invokeId": id, "nodeId": "test-node"],
        ]
        let data = (try? JSONSerialization.data(withJSONObject: frame)) ?? Data()
        self.emitInbound(.success(.data(data)))
    }

    private func emitInbound(_ result: ReceiveResult) {
        let handler = self.lock.withLock { () -> (@Sendable (ReceiveResult) -> Void)? in
            guard let handler = self.pendingReceiveHandler else {
                // URLSession preserves socket frame order even while the actor is
                // processing one callback and has not registered the next receive.
                self.pendingInboundFrames.append(result)
                return nil
            }
            self.pendingReceiveHandler = nil
            return handler
        }
        handler?(result)
    }

    private static func connectChallengeData(nonce: String, capabilities: [String]) -> Data {
        var payload: [String: Any] = ["nonce": nonce, "ts": 1_800_000_000_000]
        if !capabilities.isEmpty {
            payload["capabilities"] = capabilities
        }
        let frame: [String: Any] = [
            "type": "event",
            "event": "connect.challenge",
            "payload": payload,
        ]
        return (try? JSONSerialization.data(withJSONObject: frame)) ?? Data()
    }

    private static func connectOkData(
        id: String,
        auth: [String: Any]? = nil,
        methods: [String] = [],
        capabilities: [String] = [],
        sessionDefaults: [String: Any]? = nil,
        controlUiBasePath: String? = nil) -> Data
    {
        var payload: [String: Any] = [
            "type": "hello-ok",
            "protocol": 2,
            "server": [
                "version": "test",
                "connId": "test",
            ],
            "features": [
                "methods": methods,
                "events": [],
                "capabilities": capabilities,
            ],
            "snapshot": [
                "presence": [["ts": 1]],
                "health": [:],
                "stateVersion": [
                    "presence": 0,
                    "health": 0,
                ],
                "uptimeMs": 0,
            ],
            "policy": [
                "maxPayload": 1,
                "maxBufferedBytes": 1,
                "tickIntervalMs": 30000,
            ],
            "auth": [:],
        ]
        if let auth {
            payload["auth"] = auth
        }
        if let controlUiBasePath {
            payload["controlUiBasePath"] = controlUiBasePath
        }
        if let sessionDefaults {
            payload["snapshot"] = [
                "presence": [["ts": 1]],
                "health": [:],
                "stateVersion": [
                    "presence": 0,
                    "health": 0,
                ],
                "uptimeMs": 0,
                "sessionDefaults": sessionDefaults,
            ]
        }
        let frame: [String: Any] = [
            "type": "res",
            "id": id,
            "ok": true,
            "payload": payload,
        ]
        return (try? JSONSerialization.data(withJSONObject: frame)) ?? Data()
    }

    private static func connectErrorData(id: String, error: [String: Any]) -> Data {
        let frame: [String: Any] = [
            "type": "res",
            "id": id,
            "ok": false,
            "error": error,
        ]
        return (try? JSONSerialization.data(withJSONObject: frame)) ?? Data()
    }

    private static func invokeRequestData(
        id: String,
        command: String,
        paramsJSON: String?,
        idempotencyKey: String?) -> Data
    {
        var payload: [String: Any] = [
            "id": id,
            "nodeId": "test-node",
            "command": command,
            "paramsJSON": paramsJSON ?? NSNull(),
        ]
        if let idempotencyKey {
            payload["idempotencyKey"] = idempotencyKey
        }
        let frame: [String: Any] = [
            "type": "event",
            "event": "node.invoke.request",
            "payload": payload,
        ]
        return (try? JSONSerialization.data(withJSONObject: frame)) ?? Data()
    }
}

final class FakeGatewayWebSocketSession: WebSocketSessioning, GatewayTLSRouteMetadataProviding,
    @unchecked Sendable
{
    private let lock = NSLock()
    private let helloAuth: [String: Any]?
    private let helloMethods: [String]
    private let helloCapabilities: [String]
    private let helloSessionDefaults: [String: Any]?
    private let helloControlUiBasePath: String?
    private let helloDelayNanoseconds: UInt64
    private var challenge: (delayNanoseconds: UInt64, nonce: String)
    private let challengeCapabilities: [String]
    private let connectError: [String: Any]?
    private let onConnectSent: (@Sendable () -> Void)?
    let effectiveTLSFingerprintSHA256: String?
    private var tasks: [FakeGatewayWebSocketTask] = []
    private var requests: [URLRequest] = []
    private var makeCount = 0
    private var waiters = StateWaiters()

    init(
        helloAuth: [String: Any]? = nil,
        helloMethods: [String] = [],
        helloCapabilities: [String] = [],
        helloSessionDefaults: [String: Any]? = nil,
        helloControlUiBasePath: String? = nil,
        helloDelayNanoseconds: UInt64 = 0,
        challenge: (delayNanoseconds: UInt64, nonce: String) = (0, "nonce-1"),
        challengeCapabilities: [String] = [],
        connectError: [String: Any]? = nil,
        effectiveTLSFingerprintSHA256: String? = nil,
        onConnectSent: (@Sendable () -> Void)? = nil)
    {
        self.helloAuth = helloAuth
        self.helloMethods = helloMethods
        self.helloCapabilities = helloCapabilities
        self.helloSessionDefaults = helloSessionDefaults
        self.helloControlUiBasePath = helloControlUiBasePath
        self.helloDelayNanoseconds = helloDelayNanoseconds
        self.challenge = challenge
        self.challengeCapabilities = challengeCapabilities
        self.connectError = connectError
        self.effectiveTLSFingerprintSHA256 = effectiveTLSFingerprintSHA256
        self.onConnectSent = onConnectSent
    }

    func delayChallenge(nanoseconds: UInt64) {
        self.lock.withLock { self.challenge.delayNanoseconds = nanoseconds }
    }

    func waitForTasks(count: Int) async {
        await withCheckedContinuation { continuation in
            self.lock.withLock {
                self.waiters.append(continuation) { self.tasks.count >= count }
                self.waiters.resumeSatisfied()
            }
        }
    }

    func snapshotMakeCount() -> Int {
        self.lock.withLock { self.makeCount }
    }

    func snapshotResumeCount() -> Int {
        self.lock.withLock { self.tasks.reduce(0) { $0 + $1.snapshotResumeCount() } }
    }

    func latestTask() -> FakeGatewayWebSocketTask? {
        self.lock.withLock { self.tasks.last }
    }

    func latestRequest() -> URLRequest? {
        self.lock.withLock { self.requests.last }
    }

    func makeWebSocketTask(url: URL) -> WebSocketTaskBox {
        self.makeWebSocketTask(request: URLRequest(url: url))
    }

    func makeWebSocketTask(request: URLRequest) -> WebSocketTaskBox {
        self.lock.withLock {
            self.makeCount += 1
            self.requests.append(request)
            let task = FakeGatewayWebSocketTask(
                helloAuth: self.helloAuth,
                helloMethods: self.helloMethods,
                helloCapabilities: self.helloCapabilities,
                helloSessionDefaults: self.helloSessionDefaults,
                helloControlUiBasePath: self.helloControlUiBasePath,
                helloDelayNanoseconds: self.helloDelayNanoseconds,
                challenge: self.challenge,
                challengeCapabilities: self.challengeCapabilities,
                connectError: self.connectError,
                onConnectSent: self.onConnectSent)
            self.tasks.append(task)
            self.waiters.resumeSatisfied()
            return WebSocketTaskBox(task: task)
        }
    }
}

private final class MutableHeaderValue: @unchecked Sendable {
    private let lock = NSLock()
    private var value: String
    private var reads = 0

    init(value: String) {
        self.value = value
    }

    func get() -> String {
        self.lock.withLock {
            self.reads += 1
            return self.value
        }
    }

    func set(_ value: String) {
        self.lock.withLock { self.value = value }
    }

    func readCount() -> Int {
        self.lock.withLock { self.reads }
    }
}

private actor SeqGapProbe {
    private var saw = false
    func mark() {
        self.saw = true
    }

    func value() -> Bool {
        self.saw
    }
}

private actor DisconnectProbe {
    private var reasons: [String] = []
    private var waiters = StateWaiters()

    func record(_ reason: String) {
        self.reasons.append(reason)
        self.waiters.resumeSatisfied()
    }

    func waitForCount(_ count: Int) async {
        guard self.reasons.count < count else { return }
        await withCheckedContinuation { continuation in
            self.waiters.append(continuation) { self.reasons.count >= count }
        }
    }

    func values() -> [String] {
        self.reasons
    }
}

private actor AsyncGate {
    private var started = false
    private var released = false
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var startWaiters: [CheckedContinuation<Void, Never>] = []

    func wait() async {
        self.markStarted()
        guard !self.released else { return }
        await withCheckedContinuation { continuation in
            self.waiters.append(continuation)
        }
    }

    func markStarted() {
        self.started = true
        let waiters = self.startWaiters
        self.startWaiters.removeAll()
        for waiter in waiters {
            waiter.resume()
        }
    }

    func waitUntilStarted() async {
        guard !self.started else { return }
        await withCheckedContinuation { continuation in
            self.startWaiters.append(continuation)
        }
    }

    func hasStarted() -> Bool {
        self.started
    }

    func release() {
        self.released = true
        let waiters = self.waiters
        self.waiters.removeAll()
        for waiter in waiters {
            waiter.resume()
        }
    }
}

private actor ComputerInvokeProbe {
    private var invocationCount = 0
    private var waiters = StateWaiters()
    private var released = false
    private var releaseWaiters: [CheckedContinuation<Void, Never>] = []

    func execute(_ request: BridgeInvokeRequest) async -> BridgeInvokeResponse {
        self.invocationCount += 1
        self.waiters.resumeSatisfied()
        await withCheckedContinuation { continuation in
            if self.released {
                continuation.resume()
            } else {
                self.releaseWaiters.append(continuation)
            }
        }
        return BridgeInvokeResponse(
            id: request.id,
            ok: true,
            payloadJSON: #"{"acted":true}"#)
    }

    func count() -> Int {
        self.invocationCount
    }

    func waitForCount(_ count: Int) async {
        guard self.invocationCount < count else { return }
        await withCheckedContinuation { continuation in
            self.waiters.append(continuation) { self.invocationCount >= count }
        }
    }

    func release() {
        self.released = true
        let waiters = self.releaseWaiters
        self.releaseWaiters.removeAll()
        for waiter in waiters {
            waiter.resume()
        }
    }
}

private actor NodeInvokeControlProbe {
    private var inputs: [NodeInvokeInputEvent] = []
    private var cancellations: [String] = []
    private var waiters = StateWaiters()

    func recordInput(_ input: NodeInvokeInputEvent) {
        self.inputs.append(input)
    }

    func recordCancellation(_ invokeId: String) {
        self.cancellations.append(invokeId)
        self.waiters.resumeSatisfied()
    }

    func waitForCancellationCount(_ count: Int) async {
        guard self.cancellations.count < count else { return }
        await withCheckedContinuation { continuation in
            self.waiters.append(continuation) { self.cancellations.count >= count }
        }
    }

    func values() -> ([String], [String]) {
        (self.inputs.map { "\($0.id):\($0.seq):\($0.payloadjson)" }, self.cancellations)
    }
}

private func nodeConnectOptions(
    caps: [String] = [],
    commands: [String] = [],
    clientId: String = "openclaw-ios-test",
    clientDisplayName: String = "iOS Test",
    deviceIdentityProfile: GatewayDeviceIdentityProfile = .primary,
    includeDeviceIdentity: Bool = false,
    allowStoredDeviceAuth: Bool = true,
    deviceAuthGatewayID: String? = nil) -> GatewayConnectOptions
{
    GatewayConnectOptions(
        role: "node",
        scopes: [],
        caps: caps,
        commands: commands,
        permissions: [:],
        clientId: clientId,
        clientMode: "node",
        clientDisplayName: clientDisplayName,
        deviceIdentityProfile: deviceIdentityProfile,
        includeDeviceIdentity: includeDeviceIdentity,
        allowStoredDeviceAuth: allowStoredDeviceAuth,
        deviceAuthGatewayID: deviceAuthGatewayID)
}

private func operatorConnectOptions(
    scopes: [String] = ["operator.read"],
    caps: [String] = [],
    clientId: String = "openclaw-ios-test",
    clientMode: String = "ui",
    includeDeviceIdentity: Bool = false,
    deviceAuthGatewayID: String? = nil) -> GatewayConnectOptions
{
    GatewayConnectOptions(
        role: "operator",
        scopes: scopes,
        caps: caps,
        commands: [],
        permissions: [:],
        clientId: clientId,
        clientMode: clientMode,
        clientDisplayName: "iOS Test",
        includeDeviceIdentity: includeDeviceIdentity,
        deviceAuthGatewayID: deviceAuthGatewayID)
}

private func testURL(_ value: String) throws -> URL {
    try #require(URL(string: value))
}

extension GatewayNodeSession {
    fileprivate func signalAfterSuspension<Value: Sendable>(
        _ signal: AsyncGate,
        operation: @Sendable (isolated GatewayNodeSession) async throws -> Value) async rethrows -> Value
    {
        // The actor-bound signal cannot run until the operation reaches its first suspension.
        Task { [self] in
            _ = self._test_admissionGeneration()
            await signal.markStarted()
        }
        return try await operation(self)
    }

    fileprivate func connectForTest(
        _ url: URL,
        credentials: GatewayNodeSessionCredentials = .init(),
        options: GatewayConnectOptions,
        session: FakeGatewayWebSocketSession,
        workerTransportURL: String? = nil,
        extraHeadersProvider: (@Sendable () async throws -> [String: String])? = nil,
        onConnected: @escaping @Sendable () async -> Void = {},
        onDisconnected: @escaping @Sendable (String) async -> Void = { _ in },
        onInvoke: @escaping @Sendable (BridgeInvokeRequest) async -> BridgeInvokeResponse = {
            BridgeInvokeResponse(id: $0.id, ok: true)
        },
        onInvokeInput: (@Sendable (NodeInvokeInputEvent) async -> Void)? = nil,
        onInvokeCancel: (@Sendable (String) async -> Void)? = nil,
        onRouteInvalidated: (@Sendable () async -> Void)? = nil) async throws
    {
        try await self.connect(
            url: url,
            credentials: credentials,
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: session),
            workerTransportURL: workerTransportURL,
            extraHeadersProvider: extraHeadersProvider,
            onConnected: onConnected,
            onDisconnected: onDisconnected,
            onInvoke: onInvoke,
            onInvokeInput: onInvokeInput,
            onInvokeCancel: onInvokeCancel,
            onRouteInvalidated: onRouteInvalidated)
    }
}

private func nodeInvokePush(id: String, command: String) -> GatewayPush {
    .event(EventFrame(
        type: "event",
        event: "node.invoke.request",
        payload: AnyCodable([
            "id": AnyCodable(id),
            "nodeId": AnyCodable("test-node"),
            "command": AnyCodable(command),
            "paramsJSON": AnyCodable("{}"),
        ]),
        seq: nil,
        stateversion: nil))
}

#if DEBUG
extension GatewayNodeSession {
    fileprivate func holdChannelShutdown(_ gate: AsyncGate) {
        self.testBeforeChannelShutdown = { await gate.wait() }
    }
}

extension GatewayChannelActor {
    fileprivate func recordConnectRunCompletion(_ signal: AsyncGate) {
        self.testConnectRunFinishedHandler = { Task { await signal.markStarted() } }
    }
}
#endif

@Suite(.serialized)
struct GatewayNodeSessionTests {
    @Test(arguments: [false, true])
    func `wire presence is reconstructed before bounded delivery and gaps resynchronize`(
        versionGap: Bool) async throws
    {
        let session = FakeGatewayWebSocketSession()
        let events = AsyncStream<EventFrame>.makeStream(bufferingPolicy: .bufferingNewest(1))
        let patched = AsyncGate()
        let disconnected = AsyncGate()
        let channel = try GatewayChannelActor(
            url: testURL("ws://gateway.example.invalid"), token: nil,
            session: WebSocketSessionBox(session: session),
            pushHandler: { push, _ in
                guard case let .event(event) = push else { return }
                events.continuation.yield(event)
                if event.seq == 2 { await patched.markStarted() }
            },
            connectOptions: operatorConnectOptions(),
            disconnectHandler: { _, _ in await disconnected.markStarted() })
        do {
            try await channel.connect()
            let socket = try #require(session.latestTask())
            let request = try #require(socket.sentRequests(method: "connect").first)
            let params = try #require(request["params"] as? [String: Any])
            #expect((params["caps"] as? [String])?.contains("presence-deltas") == true)
            try socket.emitEvent(EventFrame(type: "event", event: "presence", payload: AnyCodable([
                "reset": true, "version": 1, "keys": ["opaque"],
                "presence": [["ts": 1, "connectionId": "one", "watchedSessions": ["old"]]],
            ]), seq: 1))
            try socket.emitEvent(EventFrame(type: "event", event: "presence", payload: AnyCodable([
                "base": 1, "version": 2,
                "upsert": [["key": "opaque", "set": ["ts": 2], "unset": ["watchedSessions"]]],
                "remove": [], "order": ["opaque"],
            ]), seq: 2))
            await patched.waitUntilStarted()
            var iterator = events.stream.makeAsyncIterator()
            let event = try #require(await iterator.next())
            #expect(event.payload == AnyCodable(["presence": [["ts": 2, "connectionId": "one"]]]))

            try socket.emitEvent(EventFrame(type: "event", event: "presence", payload: AnyCodable([
                "base": versionGap ? 3 : 2, "version": 4,
                "upsert": [], "remove": ["opaque"], "order": [],
            ]), seq: versionGap ? 3 : 4))
            await disconnected.waitUntilStarted()
            #expect(socket.state == .canceling)
            await channel.shutdown()
            events.continuation.finish()
            #expect(await iterator.next() == nil)
        } catch {
            await channel.shutdown()
            events.continuation.finish()
            throw error
        }
    }

    @Test(arguments: [false, true])
    func `wire text is projected before bounded native delivery and loss retires the socket`(
        missingBaseline: Bool) async throws
    {
        let session = FakeGatewayWebSocketSession()
        let events = AsyncStream<EventFrame>.makeStream(bufferingPolicy: .bufferingNewest(1))
        let appended = AsyncGate()
        let disconnected = AsyncGate()
        let channel = try GatewayChannelActor(
            url: testURL("ws://gateway.example.invalid"), token: nil,
            session: WebSocketSessionBox(session: session),
            pushHandler: { push, _ in
                guard case let .event(event) = push else { return }
                events.continuation.yield(event)
                if event.seq == 2 { await appended.markStarted() }
            },
            connectOptions: nodeConnectOptions(),
            disconnectHandler: { _, _ in await disconnected.markStarted() })
        do {
            try await channel.connect()
            let socket = try #require(session.latestTask())
            try socket.emitEvent(EventFrame(type: "event", event: "chat", payload: AnyCodable([
                "runId": "run", "state": "delta", "deltaText": "hello ",
                "message": ["role": "assistant", "content": [["type": "text", "text": "hello "]]],
            ]), seq: 1))
            try socket.emitEvent(EventFrame(type: "event", event: "chat", payload: AnyCodable([
                "runId": "run", "state": "delta", "deltaText": "world",
            ]), seq: 2))
            await appended.waitUntilStarted()
            var iterator = events.stream.makeAsyncIterator()
            let event = try #require(await iterator.next())
            #expect(event.payload?.dictionaryValue?["message"]?.dictionaryValue?["content"]?
                .arrayValue?.first?.dictionaryValue?["text"]?.stringValue == "hello world")

            try socket.emitEvent(EventFrame(type: "event", event: "chat", payload: AnyCodable([
                "runId": missingBaseline ? "unseen" : "run", "state": "delta", "deltaText": "lost suffix",
            ]), seq: missingBaseline ? 3 : 4))
            await disconnected.waitUntilStarted()
            #expect(socket.state == .canceling)
            await channel.shutdown()
            events.continuation.finish()
            #expect(await iterator.next() == nil)
        } catch {
            await channel.shutdown()
            events.continuation.finish()
            throw error
        }
    }

    @Test(arguments: ["final", "error", "aborted"])
    func `gap revealing chat terminal settles before native recovery`(terminalState: String) async throws {
        let session = FakeGatewayWebSocketSession()
        let pushes = AsyncStream<GatewayPush>.makeStream()
        let disconnected = AsyncGate()
        let channel = try GatewayChannelActor(
            url: testURL("ws://gateway.example.invalid"), token: nil,
            session: WebSocketSessionBox(session: session),
            pushHandler: { push, _ in
                if case .snapshot = push { return }
                pushes.continuation.yield(push)
            },
            connectOptions: nodeConnectOptions(),
            disconnectHandler: { _, _ in
                pushes.continuation.finish()
                await disconnected.markStarted()
            })
        do {
            try await channel.connect()
            let socket = try #require(session.latestTask())
            try socket.emitEvent(EventFrame(type: "event", event: "chat", payload: AnyCodable([
                "runId": "run", "state": "delta", "deltaText": "partial",
                "message": ["role": "assistant", "content": [["type": "text", "text": "partial"]]],
            ]), seq: 1))
            let terminal = AnyCodable([
                "runId": "run", "state": terminalState,
                "message": ["role": "assistant", "content": [["type": "text", "text": "settled"]]],
            ])
            try socket.emitEvent(EventFrame(type: "event", event: "chat", payload: terminal, seq: 3))
            await disconnected.waitUntilStarted()
            await channel.shutdown()
            var order: [String] = []
            var deliveredTerminal: AnyCodable?
            for await push in pushes.stream {
                switch push {
                case let .event(event):
                    let state = event.payload?.dictionaryValue?["state"]?.stringValue ?? ""
                    order.append(state)
                    if state == terminalState { deliveredTerminal = event.payload }
                case let .seqGap(expected, received):
                    #expect(expected == 2)
                    #expect(received == 3)
                    order.append("seqGap")
                case .snapshot:
                    Issue.record("unexpected hello in event trace")
                }
            }
            #expect(order == ["delta", terminalState, "seqGap"])
            #expect(deliveredTerminal == terminal)
        } catch {
            await channel.shutdown()
            pushes.continuation.finish()
            throw error
        }
    }

    @Test func `authenticated invoke metadata reaches the native dispatcher unchanged`() async throws {
        let gateway = GatewayNodeSession()
        let capture = StringCapture()
        try await gateway.connectForTest(
            testURL("ws://gateway.example.invalid/current"),
            options: nodeConnectOptions(caps: ["system"]),
            session: FakeGatewayWebSocketSession(),
            onInvoke: { request in
                let encoded = try? JSONEncoder().encode(request)
                await capture.set(encoded.flatMap { String(data: $0, encoding: .utf8) })
                return BridgeInvokeResponse(id: request.id, ok: true)
            })
        await gateway._test_handlePush(.event(EventFrame(
            type: "event", event: "node.invoke.request",
            payload: AnyCodable([
                "id": AnyCodable("invoke-metadata"), "nodeId": AnyCodable("node"),
                "command": AnyCodable("system.worker.start"),
                "paramsJSON": AnyCodable(#"{"sessionKey":"untrusted"}"#),
                "sessionKey": AnyCodable("agent:main:owner"),
                "timeoutMs": AnyCodable(42000), "idempotencyKey": AnyCodable("attempt"),
            ]), seq: nil, stateversion: nil)), socketGeneration: 1)
        await capture.waitForValue()
        let value = try #require(await capture.get())
        let request = try JSONDecoder().decode(BridgeInvokeRequest.self, from: Data(value.utf8))
        #expect(request.sessionKey == "agent:main:owner")
        #expect(request.timeoutMs == 42000)
        #expect(request.idempotencyKey == "attempt")
        await gateway.disconnect()
    }

    @Test(arguments: [
        [],
        [
            "node-worker-portal-stream-v1",
            "node-worker-environment-session-v1",
            "node-worker-bundle-status-v1",
            "node-worker-bundle-retention-v1",
        ],
    ])
    func `worker connection uses the active authenticated route and expires on disconnect`(
        capabilities: [String]) async throws
    {
        let fingerprint = String(repeating: "ab", count: 32)
        let gateway = GatewayNodeSession()
        try await gateway.connectForTest(
            testURL("wss://gateway.example.invalid/current"),
            options: nodeConnectOptions(caps: ["system"]),
            session: FakeGatewayWebSocketSession(
                helloCapabilities: capabilities,
                effectiveTLSFingerprintSHA256: fingerprint),
            extraHeadersProvider: { [
                "CF-Access-Client-Id": "test-edge-id",
                "CF-Access-Client-Secret": "test-edge-secret",
                "Authorization": "test-unrelated-header",
            ] })
        let route = try #require(await gateway.currentRoute())
        let data = try #require(await gateway.workerConnectionData(ifCurrentRoute: route))
        let connection = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect(connection["url"] as? String == "wss://gateway.example.invalid/current")
        #expect(connection["protocol"] as? Int == 2)
        #expect(connection["capabilities"] as? [String] == capabilities.sorted())
        #expect(connection["tlsFingerprint"] as? String == fingerprint)
        #expect(connection["cloudflareAccess"] as? [String: String] == [
            "clientId": "test-edge-id", "clientSecret": "test-edge-secret",
        ])
        #expect(connection["Authorization"] == nil)
        await gateway.disconnect()
        #expect(await gateway.workerConnectionData(ifCurrentRoute: route) == nil)
    }

    @Test func `private worker bridge belongs to its admitted route and expires on replacement`() async throws {
        let gateway = GatewayNodeSession()
        let session = FakeGatewayWebSocketSession(helloCapabilities: [
            "node-worker-portal-stream-v1", "node-worker-bundle-status-v1",
        ])
        let url = try testURL("wss://claw.example.invalid/")
        let options = nodeConnectOptions(allowStoredDeviceAuth: false)
        var previousRoute: GatewayNodeSessionRoute?
        for bridge in ["ws+unix:/tmp/test-node-a/gateway.sock:/", "ws+unix:/tmp/test-node-b/gateway.sock:/"] {
            try await gateway.connectForTest(
                url, options: options, session: session, workerTransportURL: bridge)
            let route = try #require(await gateway.currentRoute())
            if let previousRoute {
                #expect(route != previousRoute)
                #expect(await gateway.workerConnectionData(ifCurrentRoute: previousRoute) == nil)
            }
            let data = try #require(await gateway.workerConnectionData(ifCurrentRoute: route))
            let connection = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(connection["url"] as? String == bridge)
            #expect(connection["capabilities"] as? [String] == ["node-worker-bundle-status-v1"])
            #expect(Set(connection.keys) == ["url", "protocol", "capabilities"])
            previousRoute = route
        }
        #expect(session.snapshotMakeCount() == 2)
        let retiredRoute = try #require(previousRoute)
        await gateway.disconnect()
        #expect(await gateway.workerConnectionData(ifCurrentRoute: retiredRoute) == nil)
        try await gateway.connectForTest(url, options: options, session: session)
        let directRoute = try #require(await gateway.currentRoute())
        let directData = try #require(await gateway.workerConnectionData(ifCurrentRoute: directRoute))
        let directConnection = try #require(JSONSerialization.jsonObject(with: directData) as? [String: Any])
        #expect(directConnection["url"] as? String == url.absoluteString)
        #expect(directConnection["capabilities"] as? [String] == [
            "node-worker-bundle-status-v1", "node-worker-portal-stream-v1",
        ])
        await gateway.disconnect()
    }

    @Test func `changed connection options renegotiate the advertised handshake`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let url = try testURL("ws://gateway.example.invalid")
        var options = nodeConnectOptions()
        try await gateway.connectForTest(url, options: options, session: session)
        try await gateway.connectForTest(url, options: options, session: session)
        #expect(session.snapshotMakeCount() == 1)

        options.scopesAreExplicit = true
        try await gateway.connectForTest(url, options: options, session: session)
        #expect(session.snapshotMakeCount() == 2)

        options.computerUse = AnyCodable(["capabilities": ["screenshot"]])
        try await gateway.connectForTest(url, options: options, session: session)
        #expect(session.snapshotMakeCount() == 3)
        let socket = try #require(session.latestTask())
        let request = try #require(socket.sentRequests(method: "connect").last)
        let params = try #require(request["params"] as? [String: Any])
        let computerUse = try #require(params["computerUse"] as? [String: Any])
        #expect(computerUse["capabilities"] as? [String] == ["screenshot"])
        await gateway.disconnect()
    }

    @Test func `operator canvas refresh uses the operator surface method`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let options = operatorConnectOptions(
            caps: [OpenClawGatewayClientCapability.inlineWidgets],
            clientId: "openclaw-ios")

        try await gateway.connectForTest(testURL("ws://gateway.example.invalid"), options: options, session: session)

        async let refreshed = gateway.refreshCanvasHostUrl(replacing: nil)
        await session.waitForTasks(count: 1)
        await session.latestTask()?.waitForSentRequests(method: "plugin.surface.refresh", count: 1)
        #expect(session.latestTask()?.sentRequestCount(method: "plugin.surface.refresh") == 1)
        let task = try #require(session.latestTask())
        let request = try #require(task.sentRequests(method: "plugin.surface.refresh").first)
        try task.emitResponse(
            id: #require(request["id"] as? String),
            payload: [
                "surface": "canvas",
                "pluginSurfaceUrls": [
                    "canvas": "http://gateway.example.invalid/__openclaw__/cap/operator-token",
                ],
            ])

        #expect(await refreshed?.hasSuffix("/operator-token") == true)
        #expect(task.sentRequestCount(method: "node.pluginSurface.refresh") == 0)
        await gateway.disconnect()
    }

    @Test func `canvas surface refresh is shared across callers with different timeouts`() async throws {
        let expectedFingerprint = String(repeating: "ab", count: 32)
        let session = FakeGatewayWebSocketSession(effectiveTLSFingerprintSHA256: expectedFingerprint)
        let gateway = GatewayNodeSession()
        let options = nodeConnectOptions(caps: ["canvas"], clientId: "openclaw-macos", clientDisplayName: "macOS Test")

        try await gateway.connectForTest(testURL("wss://gateway.example.invalid"), options: options, session: session)

        async let first = gateway.refreshCanvasHostUrl(timeoutSeconds: 1)
        await session.waitForTasks(count: 1)
        await session.latestTask()?.waitForSentRequests(method: "node.pluginSurface.refresh", count: 1)
        #expect(session.latestTask()?.sentRequestCount(method: "node.pluginSurface.refresh") == 1)
        // Followers may start after the response; retain their original observation
        // so they reuse that rotation instead of requesting another one.
        async let second = gateway.refreshCanvasHostUrl(replacing: nil)
        async let third = gateway.refreshPluginSurfaceUrl(surface: "canvas", replacing: nil)
        let task = try #require(session.latestTask())
        let request = try #require(task.sentRequests(method: "node.pluginSurface.refresh").first)
        let requestID = try #require(request["id"] as? String)
        task.emitResponse(
            id: requestID,
            payload: [
                "surface": "canvas",
                "pluginSurfaceUrls": [
                    "canvas": "http://gateway.example.invalid/__openclaw__/cap/new-token",
                ],
            ])

        let values = await (first, second, third)
        #expect(values.0 == values.1)
        #expect(values.0 == values.2)
        #expect(values.0?.hasSuffix("/new-token") == true)
        #expect(task.sentRequestCount(method: "node.pluginSurface.refresh") == 1)
        let route = try #require(await gateway.currentCanvasHostRoute())
        #expect(route.url == values.0)
        #expect(route.tlsFingerprintSHA256 == expectedFingerprint)
        await gateway.disconnect()
    }

    @Test func `timed out surface caller does not cancel rotation with longer waiter`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let options = nodeConnectOptions(caps: ["canvas"], clientId: "openclaw-macos", clientDisplayName: "macOS Test")

        try await gateway.connectForTest(testURL("ws://gateway.example.invalid"), options: options, session: session)

        async let shortWait = gateway.refreshCanvasHostUrl(timeoutSeconds: 1)
        await session.waitForTasks(count: 1)
        await session.latestTask()?.waitForSentRequests(method: "node.pluginSurface.refresh", count: 1)
        #expect(session.latestTask()?.sentRequestCount(method: "node.pluginSurface.refresh") == 1)
        async let longWait = gateway.refreshCanvasHostUrl(replacing: nil)
        let shortValue = await shortWait
        #expect(shortValue == nil)

        let task = try #require(session.latestTask())
        #expect(task.sentRequestCount(method: "node.pluginSurface.refresh") == 1)
        let request = try #require(task.sentRequests(method: "node.pluginSurface.refresh").first)
        try task.emitResponse(
            id: #require(request["id"] as? String),
            payload: [
                "surface": "canvas",
                "pluginSurfaceUrls": [
                    "canvas": "http://gateway.example.invalid/__openclaw__/cap/new-token",
                ],
            ])

        #expect(await longWait?.hasSuffix("/new-token") == true)
        #expect(task.sentRequestCount(method: "node.pluginSurface.refresh") == 1)
        await gateway.disconnect()
    }

    @Test func `last timed out surface waiter releases stalled rotation for retry`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let options = nodeConnectOptions(caps: ["canvas"], clientId: "openclaw-macos", clientDisplayName: "macOS Test")

        try await gateway.connectForTest(testURL("ws://gateway.example.invalid"), options: options, session: session)

        let first = await gateway.refreshCanvasHostUrl(timeoutSeconds: 1)
        #expect(first == nil)

        async let retry = gateway.refreshCanvasHostUrl(timeoutSeconds: 1)
        let task = try #require(session.latestTask())
        await task.waitForSentRequests(method: "node.pluginSurface.refresh", count: 2)
        #expect(task.sentRequestCount(method: "node.pluginSurface.refresh") == 2)
        let request = try #require(task.sentRequests(method: "node.pluginSurface.refresh").last)
        try task.emitResponse(
            id: #require(request["id"] as? String),
            payload: [
                "surface": "canvas",
                "pluginSurfaceUrls": [
                    "canvas": "http://gateway.example.invalid/__openclaw__/cap/retry-token",
                ],
            ])

        let retryValue = await retry
        #expect(retryValue?.hasSuffix("/retry-token") == true)
        await gateway.disconnect()
    }

    @Test func `cancelled unbounded surface waiter releases stalled rotation for retry`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let options = nodeConnectOptions(caps: ["canvas"], clientId: "openclaw-macos", clientDisplayName: "macOS Test")

        try await gateway.connectForTest(testURL("ws://gateway.example.invalid"), options: options, session: session)

        let stalled = Task { await gateway.refreshCanvasHostUrl(timeoutSeconds: 0) }
        await session.waitForTasks(count: 1)
        await session.latestTask()?.waitForSentRequests(method: "node.pluginSurface.refresh", count: 1)
        #expect(session.latestTask()?.sentRequestCount(method: "node.pluginSurface.refresh") == 1)
        stalled.cancel()
        #expect(await stalled.value == nil)

        async let retry = gateway.refreshCanvasHostUrl(timeoutSeconds: 1)
        let task = try #require(session.latestTask())
        await task.waitForSentRequests(method: "node.pluginSurface.refresh", count: 2)
        #expect(task.sentRequestCount(method: "node.pluginSurface.refresh") == 2)
        let request = try #require(task.sentRequests(method: "node.pluginSurface.refresh").last)
        try task.emitResponse(
            id: #require(request["id"] as? String),
            payload: [
                "surface": "canvas",
                "pluginSurfaceUrls": [
                    "canvas": "http://gateway.example.invalid/__openclaw__/cap/retry-token",
                ],
            ])

        let retryValue = await retry
        #expect(retryValue?.hasSuffix("/retry-token") == true)
        await gateway.disconnect()
    }

    @Test func `lagging canvas refresh reuses the rotated capability`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let options = nodeConnectOptions(caps: ["canvas"], clientId: "openclaw-macos", clientDisplayName: "macOS Test")

        try await gateway.connectForTest(testURL("ws://gateway.example.invalid"), options: options, session: session)

        async let seeded = gateway.refreshCanvasHostUrl(replacing: nil)
        await session.waitForTasks(count: 1)
        await session.latestTask()?.waitForSentRequests(method: "node.pluginSurface.refresh", count: 1)
        #expect(session.latestTask()?.sentRequestCount(method: "node.pluginSurface.refresh") == 1)
        let task = try #require(session.latestTask())
        let seedRequest = try #require(task.sentRequests(method: "node.pluginSurface.refresh").first)
        try task.emitResponse(
            id: #require(seedRequest["id"] as? String),
            payload: [
                "surface": "canvas",
                "pluginSurfaceUrls": [
                    "canvas": "http://gateway.example.invalid/__openclaw__/cap/old-token",
                ],
            ])
        let oldURL = try #require(await seeded)

        async let rotated = gateway.refreshCanvasHostUrl(replacing: oldURL)
        await task.waitForSentRequests(method: "node.pluginSurface.refresh", count: 2)
        #expect(task.sentRequestCount(method: "node.pluginSurface.refresh") == 2)
        let rotateRequest = try #require(task.sentRequests(method: "node.pluginSurface.refresh").last)
        let rotateParams = try #require(rotateRequest["params"] as? [String: Any])
        #expect(rotateParams["observedUrl"] as? String == oldURL)
        try task.emitResponse(
            id: #require(rotateRequest["id"] as? String),
            payload: [
                "surface": "canvas",
                "pluginSurfaceUrls": [
                    "canvas": "http://gateway.example.invalid/__openclaw__/cap/new-token",
                ],
            ])
        let newURL = try #require(await rotated)

        let laggingURL = await gateway.refreshCanvasHostUrl(replacing: oldURL)

        #expect(laggingURL == newURL)
        #expect(task.sentRequestCount(method: "node.pluginSurface.refresh") == 2)
        await gateway.disconnect()
    }

    @Test func `node requests preserve numeric JSON params`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let options = nodeConnectOptions(
            caps: ["terminal"],
            commands: ["codex.terminal.resume.v1"],
            clientId: "openclaw-macos",
            clientDisplayName: "macOS Test")

        try await gateway.connectForTest(testURL("ws://gateway.example.invalid"), options: options, session: session)

        let pending = Task {
            try await gateway.request(
                method: "node.invoke.progress",
                paramsJSON: #"{"invokeId":"terminal-1","nodeId":"node-1","seq":0,"ratio":1.5}"#,
                timeoutSeconds: 30)
        }
        await session.waitForTasks(count: 1)
        await session.latestTask()?.waitForSentRequests(method: "node.invoke.progress", count: 1)
        #expect(session.latestTask()?.sentRequestCount(method: "node.invoke.progress") == 1)
        let task = try #require(session.latestTask())
        let request = try #require(task.sentRequests(method: "node.invoke.progress").first)
        let params = try #require(request["params"] as? [String: Any])
        let seq = try #require(params["seq"] as? NSNumber)
        let ratio = try #require(params["ratio"] as? NSNumber)

        #expect(CFGetTypeID(seq) != CFBooleanGetTypeID())
        #expect(seq.intValue == 0)
        #expect(ratio.doubleValue == 1.5)

        await gateway.disconnect()
        _ = try? await pending.value
    }

    @Test func `node invoke input and cancellation reach route callbacks`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let probe = NodeInvokeControlProbe()
        let options = nodeConnectOptions(
            caps: ["terminal"],
            commands: ["codex.terminal.resume.v1"],
            clientId: "openclaw-macos",
            clientDisplayName: "macOS Test")

        try await gateway.connectForTest(
            testURL("ws://gateway.example.invalid"),
            options: options,
            session: session,
            onInvokeInput: { input in await probe.recordInput(input) },
            onInvokeCancel: { invokeId in await probe.recordCancellation(invokeId) })

        await gateway._test_handlePush(
            .event(EventFrame(
                type: "event",
                event: "node.invoke.input",
                payload: AnyCodable([
                    "id": AnyCodable("terminal-1"),
                    "nodeId": AnyCodable("test-node"),
                    "seq": AnyCodable(3),
                    "payloadJSON": AnyCodable(#"{"data":"hello"}"#),
                ]),
                seq: nil,
                stateversion: nil)),
            socketGeneration: 1)
        await gateway._test_handlePush(
            .event(EventFrame(
                type: "event",
                event: "node.invoke.cancel",
                payload: AnyCodable([
                    "invokeId": AnyCodable("terminal-1"),
                    "nodeId": AnyCodable("test-node"),
                ]),
                seq: nil,
                stateversion: nil)),
            socketGeneration: 1)

        let values = await probe.values()
        #expect(values.0 == [#"terminal-1:3:{"data":"hello"}"#])
        #expect(values.1 == ["terminal-1"])
        await gateway.disconnect()
    }

    @Test func `node connections use the node protocol floor`() {
        #expect(
            GatewayChannelActor.minimumProtocolVersion(role: "node", clientMode: "node") ==
                GATEWAY_MIN_NODE_PROTOCOL_VERSION)
        #expect(
            GatewayChannelActor.minimumProtocolVersion(role: "operator", clientMode: "ui") ==
                GATEWAY_MIN_PROTOCOL_VERSION)
    }

    @Test
    func `watch approval warning text is optional and round trips`() throws {
        let legacy = try JSONDecoder().decode(
            OpenClawWatchExecApprovalItem.self,
            from: Data(#"{"id":"approval","commandText":"echo ok","allowedDecisions":["deny"]}"#.utf8))
        #expect(legacy.warningText == nil)

        var current = legacy
        current.warningText = "Review shell expansion"
        let decoded = try JSONDecoder().decode(
            OpenClawWatchExecApprovalItem.self,
            from: JSONEncoder().encode(current))
        #expect(decoded.warningText == "Review shell expansion")
    }

    @Test
    func `watch approval recovery schema carries exact resolution attempt identifiers`() throws {
        let resetAttemptID = "\u{0085}reset-attempt\u{0085}"
        let prompt = OpenClawWatchExecApprovalPromptMessage(
            approval: OpenClawWatchExecApprovalItem(
                id: "approval",
                commandText: "echo ok"),
            resetResolutionAttemptId: resetAttemptID)
        let promptData = try JSONEncoder().encode(prompt)
        let promptObject = try #require(
            JSONSerialization.jsonObject(with: promptData) as? [String: Any])
        #expect(try Array(#require(promptObject["resetResolutionAttemptId"] as? String).utf8) ==
            Array(resetAttemptID.utf8))
        #expect(promptObject["deliveryId"] == nil)
        #expect(promptObject["resetResolvingState"] == nil)

        let approvalID = "\u{0085}held-approval\u{0085}"
        let activeAttemptID = "\u{0085}active-attempt\u{0085}"
        let request = OpenClawWatchExecApprovalSnapshotRequestMessage(
            requestId: "request",
            heldApprovals: [OpenClawWatchExecApprovalSnapshotRequestItem(
                approvalId: approvalID,
                activeResolutionAttemptId: activeAttemptID)])
        let decoded = try JSONDecoder().decode(
            OpenClawWatchExecApprovalSnapshotRequestMessage.self,
            from: JSONEncoder().encode(request))
        #expect(decoded.heldApprovals.count == 1)
        #expect(Array(decoded.heldApprovals[0].approvalId.utf8) == Array(approvalID.utf8))
        #expect(try Array(#require(decoded.heldApprovals[0].activeResolutionAttemptId).utf8) ==
            Array(activeAttemptID.utf8))
    }

    @Test
    func `websocket ping times out when no pong callback ever arrives`() async throws {
        // Without the deadline this await never returns: the checked continuation is
        // orphaned, Swift logs CONTINUATION MISUSE, and the keepalive loop wedges forever.
        let task = PingWebSocketTask(.omitted)

        do {
            try await WebSocketTaskBox(task: task).sendPing(timeout: .milliseconds(50))
            Issue.record("sendPing unexpectedly succeeded without a pong")
        } catch let error as URLError {
            #expect(error.code == .timedOut)
        }
    }

    @Test
    func `websocket ping succeeds when the pong beats the deadline`() async throws {
        // Cancelling the deadline makes Task.sleep throw; if that cancellation were
        // swallowed the deadline task would fall through and race the pong callback,
        // reporting a healthy ping as timed out.
        let task = PingWebSocketTask(.delayed(.milliseconds(20)))

        for _ in 0..<20 {
            try await WebSocketTaskBox(task: task).sendPing(timeout: .seconds(5))
        }
    }

    @Test
    func `websocket ping ignores duplicate success callbacks`() async throws {
        let task = PingWebSocketTask(.callbacks([nil, nil]))
        try await WebSocketTaskBox(task: task).sendPing()
    }

    @Test
    func `websocket ping ignores duplicate callbacks after first error`() async throws {
        let firstError = URLError(.networkConnectionLost)
        let task = PingWebSocketTask(.callbacks([firstError, nil]))

        do {
            try await WebSocketTaskBox(task: task).sendPing()
            Issue.record("sendPing unexpectedly succeeded")
        } catch let error as URLError {
            #expect(error.code == firstError.code)
        }
    }

    @Test
    func `route invalidation follows the replaced channel owner`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let disconnects = DisconnectProbe()
        let invalidations = DisconnectProbe()
        let options = nodeConnectOptions()

        try await gateway.connectForTest(
            testURL("ws://first.example.invalid"),
            options: options,
            session: session,
            onDisconnected: { reason in await disconnects.record("first:\(reason)") },
            onRouteInvalidated: { await invalidations.record("first") })
        try await gateway.connect(
            url: #require(URL(string: "ws://first.example.invalid")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: session),
            onConnected: {},
            onDisconnected: { reason in await disconnects.record("same:\(reason)") },
            onInvoke: { req in BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: nil, error: nil) },
            onRouteInvalidated: { await invalidations.record("same") })
        #expect(await (invalidations.values()).isEmpty)
        try await gateway.connectForTest(
            testURL("ws://second.example.invalid"),
            options: options,
            session: session,
            onDisconnected: { reason in await disconnects.record("second:\(reason)") },
            onRouteInvalidated: { await invalidations.record("second") })

        for _ in 0..<20 {
            await Task.yield()
        }
        let replacementDisconnects = await disconnects.values()
        #expect(replacementDisconnects.isEmpty)
        #expect(await invalidations.values() == ["same"])

        await gateway.disconnect()
        for _ in 0..<20 {
            await Task.yield()
        }
        let finalDisconnects = await disconnects.values()
        #expect(finalDisconnects.isEmpty)
        #expect(await invalidations.values() == ["same", "second"])
    }

    @Test
    func `connect joins the snapshot dispatched connected callback`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let connectedGate = AsyncGate()
        let lifecycle = DisconnectProbe()
        let options = nodeConnectOptions()

        let connect = Task {
            try await gateway.connectForTest(
                testURL("ws://first.example.invalid"),
                options: options,
                session: session,
                onConnected: {
                    await lifecycle.record("connected-start")
                    await connectedGate.wait()
                    await lifecycle.record("connected-end")
                })
            await lifecycle.record("connect-returned")
        }
        defer { connect.cancel() }

        await connectedGate.waitUntilStarted()
        #expect(await connectedGate.hasStarted())
        for _ in 0..<20 {
            await Task.yield()
        }
        #expect(await lifecycle.values() == ["connected-start"])

        await connectedGate.release()
        try await connect.value
        #expect(await lifecycle.values() == [
            "connected-start",
            "connected-end",
            "connect-returned",
        ])
        await gateway.disconnect()
    }

    @Test
    func `concurrent replacements wait for route invalidation before installing a channel`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let invalidationGate = AsyncGate()
        let options = nodeConnectOptions()

        try await gateway.connectForTest(
            testURL("ws://first.example.invalid"),
            options: options,
            session: session,
            onRouteInvalidated: { await invalidationGate.wait() })

        let supersededReplacement = Task {
            try await gateway.connectForTest(testURL("ws://second.example.invalid"), options: options, session: session)
        }
        await invalidationGate.waitUntilStarted()
        #expect(await invalidationGate.hasStarted())
        let supersededAdmissionGeneration = await gateway._test_admissionGeneration()
        let finalAdmission = AsyncGate()
        let finalReplacement = Task {
            try await gateway.signalAfterSuspension(finalAdmission) { gateway in
                try await gateway.connectForTest(
                    testURL("ws://third.example.invalid"),
                    options: options,
                    session: session)
            }
        }
        await finalAdmission.waitUntilStarted()
        #expect(await gateway._test_admissionGeneration() != supersededAdmissionGeneration)

        #expect(await gateway.currentRoute() == nil)
        #expect(session.snapshotMakeCount() == 1)

        await invalidationGate.release()
        do {
            try await supersededReplacement.value
            Issue.record("superseded replacement unexpectedly connected")
        } catch is CancellationError {
            // Expected: the final replacement advanced the generation while teardown waited.
        }
        try await finalReplacement.value
        #expect(await gateway.currentRoute() != nil)
        #expect(session.snapshotMakeCount() == 2)
        await gateway.disconnect()
    }

    @Test
    func `route switch rejects a decoded invoke before detached admission`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let invocations = DisconnectProbe()
        let options = nodeConnectOptions(
            caps: ["computer"],
            commands: ["computer.act"],
            clientId: "openclaw-macos",
            clientDisplayName: "macOS Test")

        let onInvoke: @Sendable (BridgeInvokeRequest) async -> BridgeInvokeResponse = { request in
            await invocations.record(request.id)
            return BridgeInvokeResponse(id: request.id, ok: true)
        }
        try await gateway.connectForTest(
            testURL("ws://first.example.invalid"),
            options: options,
            session: session,
            onInvoke: onInvoke)
        let oldSocket = try #require(session.latestTask())

        func retireBeforeDetachedAdmission(to gateway: isolated GatewayNodeSession) async {
            await gateway._test_handlePush(
                nodeInvokePush(id: "stale-computer", command: OpenClawComputerCommand.act.rawValue),
                socketGeneration: 1)
            await gateway.disconnect()
        }
        await retireBeforeDetachedAdmission(to: gateway)

        try await gateway.connectForTest(
            testURL("ws://replacement.example.invalid"),
            options: options,
            session: session,
            onInvoke: onInvoke)
        let replacementSocket = try #require(session.latestTask())
        replacementSocket.emitInvokeRequest(id: "current-computer", command: OpenClawComputerCommand.act.rawValue)
        await replacementSocket.waitForSentRequests(method: "node.invoke.result", count: 1)
        #expect(replacementSocket.sentRequestCount(method: "node.invoke.result") == 1)

        #expect(await invocations.values() == ["current-computer"])
        #expect(oldSocket.sentRequestCount(method: "node.invoke.result") == 0)
        await gateway.disconnect()
    }

    @Test
    func `socket disconnect cancels a decoded invoke before delayed native admission`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let invokeStarted = AsyncGate()
        let allowAdmission = AsyncGate()
        let invocations = DisconnectProbe()
        let disconnects = DisconnectProbe()
        let options = nodeConnectOptions(
            caps: ["computer"],
            commands: ["computer.act"],
            clientId: "openclaw-macos",
            clientDisplayName: "macOS Test")

        try await gateway.connectForTest(
            testURL("ws://first.example.invalid"),
            options: options,
            session: session,
            onDisconnected: { reason in await disconnects.record(reason) },
            onInvoke: { request in
                await invokeStarted.wait()
                await allowAdmission.wait()
                guard !Task.isCancelled else {
                    return BridgeInvokeResponse(
                        id: request.id,
                        ok: false,
                        error: OpenClawNodeError(
                            code: .unavailable,
                            message: "UNAVAILABLE: canceled before native admission"))
                }
                await invocations.record(request.id)
                return BridgeInvokeResponse(id: request.id, ok: true, payloadJSON: nil, error: nil)
            })
        let firstTask = try #require(session.latestTask())
        await firstTask.waitForReceive()
        #expect(firstTask.hasPendingReceiveHandler())
        firstTask.emitInvokeRequest(id: "stale-computer", command: "computer.act")
        await invokeStarted.waitUntilStarted()
        #expect(await invokeStarted.hasStarted())
        await invokeStarted.release()
        await firstTask.waitForReceive()
        #expect(firstTask.hasPendingReceiveHandler())

        firstTask.emitReceiveFailure()
        await disconnects.waitForCount(1)
        #expect(await !(disconnects.values()).isEmpty)
        await allowAdmission.release()
        await session.waitForTasks(count: 2)
        #expect(session.snapshotMakeCount() >= 2)

        #expect(await invocations.values() == [])
        #expect(firstTask.sentRequestCount(method: "node.invoke.result") == 0)
        await gateway.disconnect()
    }

    @Test(arguments: [
        OpenClawComputerCommand.act.rawValue,
        OpenClawCameraCommand.ptzControl.rawValue,
        OpenClawTalkCommand.pttStart.rawValue,
    ])
    func `route switch cancels queued device work and waits for invoke cleanup`(command: String) async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let invokeGate = AsyncGate()
        let cancellations = DisconnectProbe()
        let options = nodeConnectOptions(commands: [command], clientId: "openclaw-macos")

        try await gateway.connectForTest(
            testURL("ws://first.example.invalid"),
            options: options,
            session: session,
            onInvoke: { request in
                await invokeGate.wait()
                if Task.isCancelled {
                    await cancellations.record(request.id)
                }
                return BridgeInvokeResponse(
                    id: request.id,
                    ok: false,
                    error: OpenClawNodeError(code: .unavailable, message: "UNAVAILABLE: route changed"))
            })
        let socket = try #require(session.latestTask())
        socket.emitInvokeRequest(id: "queued-device-work", command: command)
        await invokeGate.waitUntilStarted()
        #expect(await invokeGate.hasStarted())

        let replacementAdmission = AsyncGate()
        let replacement = Task {
            try await gateway.signalAfterSuspension(replacementAdmission) { gateway in
                try await gateway.connectForTest(
                    testURL("ws://replacement.example.invalid"),
                    options: options,
                    session: session)
            }
        }
        await replacementAdmission.waitUntilStarted()
        #expect(await gateway.currentRoute() == nil)
        #expect(session.snapshotMakeCount() == 1)

        await invokeGate.release()
        try await replacement.value
        #expect(await cancellations.values() == ["queued-device-work"])
        #expect(session.snapshotMakeCount() == 2)
        await gateway.disconnect()
    }

    @Test(arguments: [
        OpenClawComputerCommand.act.rawValue,
        OpenClawCameraCommand.ptzControl.rawValue,
        OpenClawTalkCommand.pttStart.rawValue,
        OpenClawSystemCommand.notify.rawValue,
        OpenClawChatCommand.push.rawValue,
        OpenClawWatchCommand.notify.rawValue,
    ])
    func `node invoke cancellation retires suspended side effects and preserves callbacks`(
        command: String) async throws
    {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let invokeGate = AsyncGate()
        let taskCancellations = DisconnectProbe()
        let admissions = DisconnectProbe()
        let callback = NodeInvokeControlProbe()
        let options = nodeConnectOptions(commands: [command], clientId: "openclaw-macos")

        try await gateway.connectForTest(
            testURL("ws://gateway.example.invalid"),
            options: options,
            session: session,
            onInvoke: { request in
                await invokeGate.wait()
                if Task.isCancelled {
                    await taskCancellations.record(request.id)
                    return BridgeInvokeResponse(
                        id: request.id,
                        ok: false,
                        error: OpenClawNodeError(code: .unavailable, message: "UNAVAILABLE: canceled"))
                }
                await admissions.record(request.id)
                return BridgeInvokeResponse(id: request.id, ok: true)
            },
            onInvokeCancel: { invokeID in await callback.recordCancellation(invokeID) })
        let socket = try #require(session.latestTask())
        socket.emitInvokeRequest(id: "suspended-effect", command: command)
        await invokeGate.waitUntilStarted()
        #expect(await invokeGate.hasStarted())
        socket.emitInvokeCancel(id: "suspended-effect")
        await callback.waitForCancellationCount(1)
        #expect(await (callback.values()).1 == ["suspended-effect"])
        await invokeGate.release()
        await socket.waitForSentRequests(method: "node.invoke.result", count: 1)
        #expect(socket.sentRequestCount(method: "node.invoke.result") == 1)

        let result = try #require(socket.sentRequests(method: "node.invoke.result").first)
        let params = try #require(result["params"] as? [String: Any])
        #expect(params["id"] as? String == "suspended-effect")
        #expect(params["ok"] as? Bool == false)
        #expect(await taskCancellations.values() == ["suspended-effect"])
        #expect(await admissions.values() == [])
        #expect(await (callback.values()).1 == ["suspended-effect"])
        await gateway.disconnect()
    }

    @Test
    func `node invoke cancellation before detached admission prevents the side effect`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let cancellation = InvokeCancellationFlag()
        let admissions = DisconnectProbe()
        let command = OpenClawCameraCommand.ptzControl.rawValue
        try await gateway.connectForTest(
            testURL("ws://gateway.example.invalid"),
            options: nodeConnectOptions(commands: [command], clientId: "openclaw-macos"),
            session: session,
            onInvoke: { request in
                #expect(cancellation.isCancelled(), "The cancel event must precede native admission")
                guard !Task.isCancelled else {
                    return BridgeInvokeResponse(id: request.id, ok: false)
                }
                await admissions.record(request.id)
                return BridgeInvokeResponse(id: request.id, ok: true)
            },
            onInvokeCancel: { _ in cancellation.markCancelled() })

        // Both decoded frames arrive in one actor turn: detached work cannot
        // register between them. The socket tests above exercise wire decoding.
        func deliverBeforeDetachedAdmission(to gateway: isolated GatewayNodeSession) async {
            await gateway._test_handlePush(
                nodeInvokePush(id: "cancel-before-admission", command: command),
                socketGeneration: 1)
            await gateway._test_handlePush(
                .event(EventFrame(
                    type: "event",
                    event: "node.invoke.cancel",
                    payload: AnyCodable([
                        "invokeId": AnyCodable("cancel-before-admission"),
                        "nodeId": AnyCodable("test-node"),
                    ]),
                    seq: nil,
                    stateversion: nil)),
                socketGeneration: 1)
        }
        await deliverBeforeDetachedAdmission(to: gateway)
        let socket = try #require(session.latestTask())
        await socket.waitForSentRequests(method: "node.invoke.result", count: 1)
        #expect(socket.sentRequestCount(method: "node.invoke.result") == 1)

        #expect(cancellation.isCancelled())
        #expect(await admissions.values() == [])
        let result = try #require(socket.sentRequests(method: "node.invoke.result").first)
        let params = try #require(result["params"] as? [String: Any])
        #expect(params["ok"] as? Bool == false)
        await gateway.disconnect()
    }

    @Test(arguments: [
        OpenClawSystemCommand.notify.rawValue,
        OpenClawChatCommand.push.rawValue,
        OpenClawWatchCommand.notify.rawValue,
    ])
    func `route replacement cancels notification work without awaiting its permission callback`(
        command: String) async throws
    {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let permission = AsyncGate()
        let settled = DisconnectProbe()
        let cancellation = InvokeCancellationFlag()
        let options = nodeConnectOptions(commands: [command], clientId: "openclaw-ios")
        try await gateway.connectForTest(
            testURL("ws://first.example.invalid"),
            options: options,
            session: session,
            onInvoke: { request in
                await permission.wait()
                if Task.isCancelled {
                    cancellation.markCancelled()
                }
                await settled.record(request.id)
                return BridgeInvokeResponse(id: request.id, ok: !Task.isCancelled)
            })
        let firstSocket = try #require(session.latestTask())
        firstSocket.emitInvokeRequest(id: "pending-permission", command: command)
        await permission.waitUntilStarted()
        #expect(await permission.hasStarted())

        let replacement = Task {
            try await gateway.connectForTest(
                testURL("ws://replacement.example.invalid"),
                options: options,
                session: session)
        }
        do {
            try await replacement.value
            #expect(session.snapshotMakeCount() == 2)
        } catch {
            await permission.release()
            _ = try? await replacement.value
            await gateway.disconnect()
            throw error
        }
        #expect(await settled.values().isEmpty)
        await permission.release()
        await settled.waitForCount(1)
        #expect(await !settled.values().isEmpty)
        #expect(cancellation.isCancelled())
        #expect(firstSocket.sentRequestCount(method: "node.invoke.result") == 0)
        await gateway.disconnect()
    }

    @Test
    func `queued old socket invoke cannot adopt replacement admission after disconnect cleanup`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let invocations = DisconnectProbe()
        let options = nodeConnectOptions(
            caps: ["computer"],
            commands: ["computer.act"],
            clientId: "openclaw-macos",
            clientDisplayName: "macOS Test")

        try await gateway.connectForTest(
            testURL("ws://first.example.invalid"),
            options: options,
            session: session,
            onInvoke: { request in
                await invocations.record(request.id)
                return BridgeInvokeResponse(id: request.id, ok: true, payloadJSON: nil, error: nil)
            })

        // Model an old push callback that was already queued on the session actor:
        // cleanup retires socket 1, then socket 2 becomes the active route before it runs.
        await gateway._test_handleChannelDisconnected("socket 1 lost", socketGeneration: 1)
        // Replacement invokes are intentionally rejected until disconnect lifecycle cleanup
        // clears its barrier, so establish the post-cleanup state this test models.
        await gateway._test_waitForLifecycleCallbacks()
        await gateway._test_handlePush(
            .event(EventFrame(
                type: "event",
                event: "tick",
                payload: nil,
                seq: nil,
                stateversion: nil)),
            socketGeneration: 2)
        await gateway._test_handlePush(
            nodeInvokePush(id: "queued-old-computer", command: "computer.act"),
            socketGeneration: 1)
        await gateway._test_handlePush(
            nodeInvokePush(id: "replacement-computer", command: "computer.act"),
            socketGeneration: 2)

        await invocations.waitForCount(1)
        #expect(await invocations.values() == ["replacement-computer"])
        #expect(await invocations.values() == ["replacement-computer"])
        await gateway.disconnect()
    }

    @Test
    func `stale connect completion cannot notify after admission changes`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let lifecycle = DisconnectProbe()
        let options = nodeConnectOptions(
            caps: ["computer"],
            commands: ["computer.act"],
            clientId: "openclaw-macos",
            clientDisplayName: "macOS Test")

        try await gateway.connectForTest(
            testURL("ws://first.example.invalid"),
            options: options,
            session: session,
            onConnected: { await lifecycle.record("connected") },
            onDisconnected: { _ in await lifecycle.record("disconnected") })
        #expect(await lifecycle.values() == ["connected"])
        let staleAdmissionGeneration = await gateway._test_admissionGeneration()

        await gateway._test_handleChannelDisconnected("socket lost", socketGeneration: 1)
        await gateway._test_notifyConnectedIfNeeded(
            admissionGeneration: staleAdmissionGeneration)

        await lifecycle.waitForCount(2)
        #expect(await lifecycle.values().contains("disconnected"))
        #expect(await lifecycle.values() == ["connected", "disconnected"])
        await gateway.disconnect()
    }

    @Test
    func `transport reconnect does not wait for blocked disconnect lifecycle`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let invalidationGate = AsyncGate()
        let lifecycle = DisconnectProbe()
        let options = nodeConnectOptions(
            caps: ["computer"],
            commands: ["computer.act"],
            clientId: "openclaw-macos",
            clientDisplayName: "macOS Test")

        try await gateway.connectForTest(
            testURL("ws://first.example.invalid"),
            options: options,
            session: session,
            onConnected: { await lifecycle.record("connected") },
            onDisconnected: { _ in await lifecycle.record("disconnected") },
            onRouteInvalidated: { await invalidationGate.wait() })
        let firstTask = try #require(session.latestTask())
        await firstTask.waitForReceive()
        #expect(firstTask.hasPendingReceiveHandler())

        firstTask.emitReceiveFailure()
        await invalidationGate.waitUntilStarted()
        #expect(await invalidationGate.hasStarted())
        await session.waitForTasks(count: 2)
        #expect(session.snapshotMakeCount() == 2)
        #expect(await lifecycle.values() == ["connected"])

        await invalidationGate.release()
        await lifecycle.waitForCount(3)
        #expect(await lifecycle.values() == ["connected", "disconnected", "connected"])
        await gateway.disconnect()
    }

    @Test
    func `replacement invoke fails promptly while disconnect lifecycle is blocked`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let invalidationGate = AsyncGate()
        let invocations = DisconnectProbe()
        let options = nodeConnectOptions(
            commands: ["system.which"],
            clientId: "openclaw-macos",
            clientDisplayName: "macOS Test")

        try await gateway.connectForTest(
            testURL("ws://first.example.invalid"),
            options: options,
            session: session,
            onInvoke: { request in
                await invocations.record(request.id)
                return BridgeInvokeResponse(id: request.id, ok: true, payloadJSON: nil, error: nil)
            },
            onRouteInvalidated: { await invalidationGate.wait() })
        let firstTask = try #require(session.latestTask())
        await firstTask.waitForReceive()
        #expect(firstTask.hasPendingReceiveHandler())

        firstTask.emitReceiveFailure()
        await invalidationGate.waitUntilStarted()
        #expect(await invalidationGate.hasStarted())
        await session.waitForTasks(count: 2)
        #expect(session.snapshotMakeCount() == 2)
        let replacementTask = try #require(session.latestTask())
        await replacementTask.waitForReceive()
        #expect(replacementTask.hasPendingReceiveHandler())
        replacementTask.emitInvokeRequest(id: "during-lifecycle", command: "system.which")

        await replacementTask.waitForSentRequests(method: "node.invoke.result", count: 1)
        #expect(replacementTask.sentRequestCount(method: "node.invoke.result") == 1)
        let result = try #require(replacementTask.sentRequests(method: "node.invoke.result").first)
        let params = try #require(result["params"] as? [String: Any])
        let error = try #require(params["error"] as? [String: Any])
        #expect(params["id"] as? String == "during-lifecycle")
        #expect(params["ok"] as? Bool == false)
        #expect(error["code"] as? String == OpenClawNodeErrorCode.notReady.rawValue)
        #expect(error["message"] as? String == "Node lifecycle transition in progress")
        #expect(await invocations.values() == [])

        await invalidationGate.release()
        await gateway.disconnect()
    }

    @Test
    func `disconnect cleanup finishes after an in flight connected callback`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let connectedGate = AsyncGate()
        let lifecycle = DisconnectProbe()
        let options = nodeConnectOptions(
            caps: ["computer"],
            commands: ["computer.act"],
            clientId: "openclaw-macos",
            clientDisplayName: "macOS Test")

        let connect = Task {
            try await gateway.connectForTest(
                testURL("ws://first.example.invalid"),
                options: options,
                session: session,
                onConnected: {
                    await lifecycle.record("connected-start")
                    await connectedGate.wait()
                    await lifecycle.record("connected-end")
                },
                onDisconnected: { _ in await lifecycle.record("disconnected") },
                onRouteInvalidated: { await lifecycle.record("invalidated") })
        }
        await connectedGate.waitUntilStarted()
        #expect(await connectedGate.hasStarted())
        let firstTask = try #require(session.latestTask())
        await firstTask.waitForReceive()
        #expect(firstTask.hasPendingReceiveHandler())

        firstTask.emitReceiveFailure()
        await lifecycle.waitForCount(2)
        #expect(await lifecycle.values().contains("invalidated"))
        let invalidatedLifecycle = await lifecycle.values()
        #expect(!invalidatedLifecycle.contains("disconnected"))

        await connectedGate.release()
        _ = try? await connect.value
        await lifecycle.waitForCount(4)
        #expect(await lifecycle.values().contains("disconnected"))
        let completedLifecycle = await lifecycle.values()
        let orderedLifecycle = Array(completedLifecycle.prefix(4))
        #expect(orderedLifecycle == [
            "connected-start",
            "invalidated",
            "connected-end",
            "disconnected",
        ])
        await gateway.disconnect()
    }

    @Test
    func `connected callback can disconnect its own route without deadlock`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let lifecycle = DisconnectProbe()
        let connectedExitGate = AsyncGate()
        let options = nodeConnectOptions(
            caps: ["computer"],
            commands: ["computer.act"],
            clientId: "openclaw-macos",
            clientDisplayName: "macOS Test")

        let connect = Task {
            try? await gateway.connectForTest(
                testURL("ws://first.example.invalid"),
                options: options,
                session: session,
                onConnected: {
                    await lifecycle.record("connected-start")
                    await gateway.disconnect()
                    await lifecycle.record("disconnect-returned")
                    await connectedExitGate.wait()
                    await lifecycle.record("connected-end")
                },
                onDisconnected: { _ in await lifecycle.record("disconnected") },
                onRouteInvalidated: { await lifecycle.record("invalidated") })
        }
        defer { connect.cancel() }

        await lifecycle.waitForCount(3)
        #expect(await lifecycle.values().contains("disconnect-returned"))

        let replacement = Task {
            try await gateway.connectForTest(
                testURL("ws://second.example.invalid"),
                options: options,
                session: session,
                onRouteInvalidated: {})
        }
        defer { replacement.cancel() }
        for _ in 0..<20 {
            await Task.yield()
        }
        #expect(session.snapshotMakeCount() == 1)
        #expect(await gateway.currentRoute() == nil)

        await connectedExitGate.release()
        _ = await connect.value
        try await replacement.value

        #expect(await gateway.currentRoute() != nil)
        #expect(session.snapshotMakeCount() == 2)
        let values = await lifecycle.values()
        #expect(values.first == "connected-start")
        #expect(values.contains("invalidated"))
        #expect(values.contains("connected-end"))
        await gateway.disconnect()
    }

    @Test
    func `route invalidation callback can disconnect without awaiting its own teardown`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let lifecycle = DisconnectProbe()
        let options = nodeConnectOptions(
            caps: ["computer"],
            commands: ["computer.act"],
            clientId: "openclaw-macos",
            clientDisplayName: "macOS Test")

        try await gateway.connectForTest(
            testURL("ws://first.example.invalid"),
            options: options,
            session: session,
            onRouteInvalidated: {
                await lifecycle.record("invalidation-start")
                await gateway.disconnect()
                await lifecycle.record("invalidation-end")
            })

        await gateway.disconnect()
        let values = await lifecycle.values()
        #expect(values.first == "invalidation-start")
        #expect(values.last == "invalidation-end")
        #expect(values.filter { $0 == "invalidation-start" }.count ==
            values.filter { $0 == "invalidation-end" }.count)
        #expect(await gateway.currentRoute() == nil)
    }

    @Test
    func `socket loss releases connected callback pending request before disconnect cleanup`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let lifecycle = DisconnectProbe()
        let options = nodeConnectOptions()

        let connect = Task {
            try? await gateway.connectForTest(
                testURL("ws://first.example.invalid"),
                options: options,
                session: session,
                onConnected: {
                    do {
                        _ = try await gateway.request(
                            method: "node.test.pending",
                            paramsJSON: nil,
                            timeoutSeconds: 0)
                    } catch {
                        await lifecycle.record("request-failed")
                    }
                },
                onDisconnected: { _ in await lifecycle.record("disconnected") })
        }
        defer { connect.cancel() }

        await session.waitForTasks(count: 1)
        await session.latestTask()?.waitForSentRequests(method: "node.test.pending", count: 1)
        #expect(session.latestTask()?.sentRequestCount(method: "node.test.pending") == 1)
        let firstTask = try #require(session.latestTask())
        await firstTask.waitForReceive()
        #expect(firstTask.hasPendingReceiveHandler())
        firstTask.emitReceiveFailure()

        await lifecycle.waitForCount(2)
        #expect(await lifecycle.values().contains("disconnected"))
        _ = await connect.value
        #expect(await lifecycle.values().prefix(2) == ["request-failed", "disconnected"])
        await gateway.disconnect()
    }

    @Test
    func `detached channel cannot reconnect while route invalidation is suspended`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let invalidationGate = AsyncGate()
        let options = nodeConnectOptions(
            caps: ["computer"],
            commands: ["computer.act"],
            clientId: "openclaw-macos",
            clientDisplayName: "macOS Test")

        try await gateway.connectForTest(
            testURL("ws://first.example.invalid"),
            options: options,
            session: session,
            onRouteInvalidated: { await invalidationGate.wait() })
        let firstTask = try #require(session.latestTask())

        let replacement = Task {
            try await gateway.connectForTest(
                testURL("ws://second.example.invalid"),
                options: options,
                session: session,
                onRouteInvalidated: {})
        }
        defer { replacement.cancel() }
        await invalidationGate.waitUntilStarted()
        #expect(await invalidationGate.hasStarted())

        firstTask.emitReceiveFailure()
        try await Task.sleep(for: .milliseconds(650))
        #expect(session.snapshotMakeCount() == 1)

        await invalidationGate.release()
        try await replacement.value
        #expect(session.snapshotMakeCount() == 2)
        await gateway.disconnect()
    }

    @Test
    func `upgrade request carries sanitized custom headers read per connect`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let secret = MutableHeaderValue(value: "first-secret")
        let options = nodeConnectOptions()
        let url = try #require(URL(string: "wss://gateway.example.invalid"))
        let provider: @Sendable () -> [String: String] = {
            [
                "CF-Access-Client-Id": "client-id",
                "CF-Access-Client-Secret": secret.get(),
                "Host": "smuggled.example.invalid",
            ]
        }
        let connectOnce: () async throws -> Void = {
            try await gateway.connectForTest(
                url,
                options: options,
                session: session,
                extraHeadersProvider: provider)
        }

        try await connectOnce()
        let request = try #require(session.latestRequest())
        #expect(request.url == url)
        #expect(request.value(forHTTPHeaderField: "CF-Access-Client-Id") == "client-id")
        #expect(request.value(forHTTPHeaderField: "CF-Access-Client-Secret") == "first-secret")
        #expect(request.value(forHTTPHeaderField: "Host") == nil)

        // Header edits must ride the next upgrade without re-pairing or a new channel identity.
        secret.set("second-secret")
        await gateway.disconnect()
        try await connectOnce()
        let reconnectRequest = try #require(session.latestRequest())
        #expect(reconnectRequest.value(forHTTPHeaderField: "CF-Access-Client-Secret") == "second-secret")

        await gateway.disconnect()
    }

    @Test
    func `automatic reconnect recovers after a transient upgrade provider failure`() async throws {
        let session = FakeGatewayWebSocketSession()
        let headers = MutableHeaderValue(value: "current-grant")
        let reconnected = AsyncGate()
        let channel = try GatewayChannelActor(
            url: testURL("wss://gateway.example.invalid"), token: nil,
            session: WebSocketSessionBox(session: session),
            pushHandler: { push, generation in
                if case .snapshot = push, generation > 1 {
                    await reconnected.markStarted()
                }
            },
            connectOptions: nodeConnectOptions(),
            extraHeadersProvider: {
                let value = headers.get()
                if headers.readCount() == 2 { throw URLError(.timedOut) }
                return ["X-Test-Upgrade": value]
            })
        do {
            try await channel.connect()
            let first = try #require(session.latestTask())
            first.emitReceiveFailure()
            // Preserve the original five-second bound to exclude watchdog fallback.
            try await AsyncTimeout.withTimeout(seconds: 5, onTimeout: { URLError(.timedOut) }) {
                await reconnected.waitUntilStarted()
            }
            #expect(headers.readCount() == 3)
            #expect(session.snapshotMakeCount() == 2)
            #expect(session.snapshotResumeCount() == 2)
            #expect(session.latestRequest()?.value(forHTTPHeaderField: "X-Test-Upgrade") == "current-grant")
            #expect(await channel.currentConnectionGeneration() == 2)
        } catch {
            await channel.shutdown()
            throw error
        }
        await channel.shutdown()
    }

    enum ConnectEntryPoint: CaseIterable, Sendable {
        case connect, request, send
    }

    private enum UpgradeAuthorizationFailure: LocalizedError, Equatable, Sendable {
        case rejected(profile: String, revision: Int)

        var errorDescription: String? {
            switch self {
            case let .rejected(profile, revision):
                "Authorization rejected for \(profile) at revision \(revision)"
            }
        }

        var recoverySuggestion: String? {
            "Authorize the selected profile again."
        }
    }

    @Test(arguments: ConnectEntryPoint.allCases)
    func `connect entry points preserve upgrade provider errors`(entryPoint: ConnectEntryPoint) async throws {
        let session = FakeGatewayWebSocketSession()
        let expected = UpgradeAuthorizationFailure.rejected(profile: "test-profile", revision: 7)
        let channel = try GatewayChannelActor(
            url: testURL("wss://gateway.example.invalid"), token: nil,
            session: WebSocketSessionBox(session: session), connectOptions: nodeConnectOptions(),
            extraHeadersProvider: { throw expected })
        var caught: (any Error)?
        do {
            switch entryPoint {
            case .connect:
                try await channel.connect()
            case .request:
                _ = try await channel.request(method: "health", params: nil)
            case .send:
                try await channel.send(method: "health", params: nil)
            }
        } catch {
            caught = error
        }
        #expect(session.snapshotMakeCount() == 0)
        #expect(await channel.currentConnectionGeneration() == nil)
        await channel.shutdown()

        let error = try #require(caught)
        #expect(error as? UpgradeAuthorizationFailure == expected)
        #expect(error.localizedDescription == expected.localizedDescription)
        let localizedError = try #require(error as? any LocalizedError)
        #expect(localizedError.recoverySuggestion == expected.recoverySuggestion)
    }

    #if DEBUG
    enum NativeRouteRetirement: CaseIterable, Sendable {
        case disconnect, replacement
    }

    @Test(arguments: NativeRouteRetirement.allCases)
    func `native route retirement fences authorization before queued shutdown`(
        retirement: NativeRouteRetirement) async throws
    {
        let gateway = GatewayNodeSession()
        let oldSession = FakeGatewayWebSocketSession()
        let replacementSession = FakeGatewayWebSocketSession()
        let authorizationGate = AsyncGate()
        let shutdownGate = AsyncGate()
        let url = try testURL("wss://gateway.example.invalid")
        await gateway.holdChannelShutdown(shutdownGate)
        let pending = Task {
            try await gateway.connectForTest(
                url, options: nodeConnectOptions(), session: oldSession,
                extraHeadersProvider: {
                    await authorizationGate.wait()
                    return ["Cf-Access-Token": "test-only-old-grant"]
                })
        }
        var retiring: Task<Void, Error>?
        do {
            await authorizationGate.waitUntilStarted()
            #expect(oldSession.snapshotMakeCount() == 0)
            retiring = Task {
                switch retirement {
                case .disconnect:
                    await gateway.disconnect()
                case .replacement:
                    try await gateway.connectForTest(
                        url, options: nodeConnectOptions(), session: replacementSession,
                        extraHeadersProvider: { ["Cf-Access-Token": "test-only-new-grant"] })
                }
            }
            await shutdownGate.waitUntilStarted()
            // The owner has retired the route, but shutdown has not changed channel-local
            // flags. Authorization must settle without creating or resuming a socket.
            await authorizationGate.release()
            let result = try await AsyncTimeout.withTimeout(
                seconds: 5, onTimeout: { URLError(.timedOut) },
                operation: { await pending.result })
            if case .success = result {
                Issue.record("retired route authorization unexpectedly connected")
            }
            #expect(oldSession.snapshotMakeCount() == 0)
            #expect(oldSession.snapshotResumeCount() == 0)
            await shutdownGate.release()
            try await retiring?.value
            if retirement == .replacement {
                #expect(replacementSession.snapshotMakeCount() == 1)
                #expect(replacementSession.snapshotResumeCount() == 1)
                #expect(replacementSession.latestRequest()?
                    .value(forHTTPHeaderField: "Cf-Access-Token") == "test-only-new-grant")
            }
            await gateway.disconnect()
        } catch {
            await authorizationGate.release()
            await shutdownGate.release()
            pending.cancel()
            await gateway.disconnect()
            _ = await pending.result
            _ = await retiring?.result
            throw error
        }
    }

    @Test
    func `active native route admits suspended authorization once`() async throws {
        let gateway = GatewayNodeSession()
        let session = FakeGatewayWebSocketSession()
        let gate = AsyncGate()
        let url = try testURL("wss://gateway.example.invalid")
        let pending = Task {
            try await gateway.connectForTest(
                url, options: nodeConnectOptions(), session: session,
                extraHeadersProvider: {
                    await gate.wait()
                    return ["Cf-Access-Token": "test-only-grant"]
                })
        }
        do {
            await gate.waitUntilStarted()
            #expect(session.snapshotMakeCount() == 0)
            await gate.release()
            try await AsyncTimeout.withTimeout(
                seconds: 5, onTimeout: { URLError(.timedOut) },
                operation: { try await pending.value })
            #expect(session.snapshotMakeCount() == 1)
            #expect(session.snapshotResumeCount() == 1)
            #expect(session.latestRequest()?
                .value(forHTTPHeaderField: "Cf-Access-Token") == "test-only-grant")
            await gateway.disconnect()
        } catch {
            await gate.release()
            pending.cancel()
            await gateway.disconnect()
            _ = await pending.result
            throw error
        }
    }

    @Test
    func `disconnect fences a suspended upgrade authorization before creating a socket`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gate = AsyncGate()
        let finished = AsyncGate()
        let channel = try GatewayChannelActor(
            url: testURL("wss://gateway.example.invalid"), token: nil,
            session: WebSocketSessionBox(session: session), connectOptions: nodeConnectOptions(),
            extraHeadersProvider: {
                await gate.wait()
                return ["Cf-Access-Token": "test-only-grant"]
            })
        await channel.recordConnectRunCompletion(finished)
        let pending = Task { try await channel.connect() }
        await gate.waitUntilStarted()
        await channel.shutdown()
        await gate.release()
        // Shutdown releases the public waiter before the owning run settles.
        await finished.waitUntilStarted()
        let result = await pending.result
        if case .success = result { Issue.record("disconnected authorization unexpectedly connected") }
        #expect(session.snapshotMakeCount() == 0)
        #expect(await channel.currentConnectionGeneration() == nil)
    }
    #endif

    @Test
    func `external authorization failure stays actionable without sending Gateway credentials`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        do {
            try await gateway.connectForTest(
                testURL("wss://gateway.example.invalid"),
                credentials: .init(bootstrapToken: "unused-bootstrap"),
                options: nodeConnectOptions(),
                session: session,
                extraHeadersProvider: { throw GatewayExternalAuthorizationError() })
            Issue.record("unauthorized upgrade unexpectedly connected")
        } catch {
            let problem = GatewayConnectionProblemMapper.map(error: error)
            #expect(problem?.kind == .externalAuthorizationRequired)
            #expect(problem?.actionLabel == "Sign in")
            #expect(problem?.pauseReconnect == true)
            #expect(problem?.retryable == true)
        }
        #expect(session.snapshotMakeCount() == 0)
        #expect(await gateway.currentRoute() == nil)
        await gateway.disconnect()
    }

    @Test(arguments: [false, true])
    func `public request and send preserve actionable upgrade denial`(send: Bool) async throws {
        let session = FakeGatewayWebSocketSession()
        let url = try testURL("wss://gateway.example.invalid")
        let channel = GatewayChannelActor(
            url: url, token: nil,
            session: WebSocketSessionBox(session: session), connectOptions: nodeConnectOptions(),
            extraHeadersProvider: { throw GatewayExternalAuthorizationError() })
        do {
            if send {
                try await channel.send(method: "status", params: nil)
            } else {
                _ = try await channel.request(method: "status", params: nil)
            }
            Issue.record("unauthorized operation unexpectedly connected")
        } catch {
            #expect(error is GatewayExternalAuthorizationError)
            let problem = GatewayConnectionProblemMapper.map(error: error)
            #expect(problem?.kind == .externalAuthorizationRequired)
            #expect(problem?.actionLabel == "Sign in")
            #expect(problem?.pauseReconnect == true)
            #expect(problem?.retryable == true)
        }
        #expect(session.snapshotMakeCount() == 0)
        #expect(await channel.currentConnectionGeneration() == nil)
        await channel.shutdown()
    }

    @Test
    func `cleartext upgrade never reads or attaches custom headers`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let secret = MutableHeaderValue(value: "must-not-be-read")
        let options = nodeConnectOptions()

        try await gateway.connectForTest(
            testURL("ws://gateway.example.invalid"),
            options: options,
            session: session,
            extraHeadersProvider: { [secret] in ["Authorization": secret.get()] })

        let request = try #require(session.latestRequest())
        #expect(secret.readCount() == 0)
        #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
        await gateway.disconnect()
    }

    @Test
    func `server methods stay bound to the connected route`() async throws {
        let session = FakeGatewayWebSocketSession(helloMethods: [
            "approval.get",
            "approval.resolve",
            "exec.approval.get",
            "exec.approval.resolve",
        ])
        let gateway = GatewayNodeSession()
        let options = operatorConnectOptions(scopes: [], clientMode: "operator")

        try await gateway.connectForTest(testURL("ws://gateway.example.invalid"), options: options, session: session)
        let route = try #require(await gateway.currentRoute())
        #expect(await gateway.supportsServerMethod("approval.get", ifCurrentRoute: route) == true)
        #expect(await gateway.supportsServerMethod("missing", ifCurrentRoute: route) == false)

        await gateway.disconnect()
        #expect(await gateway.supportsServerMethod("approval.get", ifCurrentRoute: route) == nil)
    }

    @Test
    func `route bound node event request distinguishes handled and legacy acknowledgements`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let options = nodeConnectOptions(clientId: "openclaw-macos-test", clientDisplayName: "macOS Test")

        try await gateway.connectForTest(testURL("ws://gateway.example.invalid"), options: options, session: session)
        let route = try #require(await gateway.currentRoute())
        let task = try #require(session.latestTask())

        let handledRequest = Task {
            try await gateway.requestEventResult(
                event: "node.presence.activity",
                payloadJSON: #"{"action":"clear"}"#,
                ifCurrentRoute: route)
        }
        await task.waitForSentRequests(method: "node.event", count: 1)
        #expect(task.sentRequestCount(method: "node.event") == 1)
        let firstRequest = try #require(task.sentRequests(method: "node.event").first)
        try task.emitResponse(
            id: #require(firstRequest["id"] as? String),
            payload: [
                "ok": true,
                "event": "node.presence.activity",
                "handled": true,
                "reason": "cleared",
            ])
        let handled = try await handledRequest.value
        #expect(handled?.handled == true)
        #expect(handled?.reason == "cleared")

        let unsupportedRequest = Task {
            try await gateway.requestEventResult(
                event: "node.presence.activity",
                payloadJSON: #"{"action":"clear"}"#,
                ifCurrentRoute: route)
        }
        await task.waitForSentRequests(method: "node.event", count: 2)
        #expect(task.sentRequestCount(method: "node.event") == 2)
        let secondRequest = try #require(task.sentRequests(method: "node.event").last)
        try task.emitResponse(
            id: #require(secondRequest["id"] as? String),
            payload: [
                "ok": true,
                "event": "node.presence.activity",
                "handled": false,
                "reason": "invalid_payload",
            ])
        let unsupported = try await unsupportedRequest.value
        #expect(unsupported?.handled == false)
        #expect(unsupported?.reason == "invalid_payload")

        let legacyRequest = Task {
            try await gateway.requestEventResult(
                event: "node.presence.activity",
                payloadJSON: #"{"action":"clear"}"#,
                ifCurrentRoute: route)
        }
        await task.waitForSentRequests(method: "node.event", count: 3)
        #expect(task.sentRequestCount(method: "node.event") == 3)
        let thirdRequest = try #require(task.sentRequests(method: "node.event").last)
        try task.emitResponse(
            id: #require(thirdRequest["id"] as? String),
            payload: ["ok": true])
        let legacy = try await legacyRequest.value
        #expect(legacy == nil)

        await gateway.disconnect()
    }

    @Test(arguments: [false, true], [false, true])
    func `route bound requests validate both responses and denials`(retireRoute: Bool, deny: Bool) async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let options = nodeConnectOptions()

        try await gateway.connectForTest(testURL("ws://gateway.example.invalid"), options: options, session: session)
        let route = try #require(await gateway.currentRoute())
        let socket = try #require(session.latestTask())
        let request = Task {
            try await gateway.request(
                method: "progressCard.get",
                paramsJSON: #"{"sessionKey":"agent:main:main"}"#,
                ifCurrentRoute: route)
        }
        await socket.waitForSentRequests(method: "progressCard.get", count: 1)
        #expect(socket.sentRequestCount(method: "progressCard.get") == 1)
        let sent = try #require(socket.sentRequests(method: "progressCard.get").first)

        if retireRoute {
            await gateway._test_handleChannelDisconnected("socket retired", socketGeneration: 1)
        }
        try socket.emitResponse(
            id: #require(sent["id"] as? String),
            payload: ["card": NSNull()],
            error: deny ? [
                "code": "INVALID_REQUEST",
                "message": "Session access denied",
                "details": ["code": "SESSION_PARTICIPATION_REQUIRED"],
            ] : nil)

        do {
            let data = try await request.value
            #expect(!retireRoute && !deny)
            #expect(!data.isEmpty)
        } catch is CancellationError {
            #expect(retireRoute)
        } catch let error as GatewayResponseError {
            #expect(!retireRoute && deny)
            #expect(error.method == "progressCard.get")
            #expect(error.code == "INVALID_REQUEST")
            #expect(error.details["code"]?.stringValue == "SESSION_PARTICIPATION_REQUIRED")
        } catch {
            await gateway.disconnect()
            throw error
        }
        #expect(socket.sentRequestCount(method: "progressCard.get") == 1)
        await gateway.disconnect()
    }

    @Test
    func `captured route bound operations never use a replacement channel`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let composedGatewayID = "gw-\u{00E9}"
        let decomposedGatewayID = "gw-e\u{0301}"
        let options = nodeConnectOptions(deviceAuthGatewayID: composedGatewayID)

        try await gateway.connectForTest(testURL("ws://first.example.invalid"), options: options, session: session)
        let firstRoute = try #require(await gateway.currentRoute(ifGatewayID: composedGatewayID))
        #expect(composedGatewayID == decomposedGatewayID)
        #expect(await gateway.currentRoute(ifGatewayID: decomposedGatewayID) == nil)
        let capturedFirstRouteSender: @Sendable (String, String?) async -> Bool = { event, payloadJSON in
            await gateway.sendEvent(
                event: event,
                payloadJSON: payloadJSON,
                ifCurrentRoute: firstRoute)
        }

        var replacementOptions = options
        replacementOptions.deviceAuthGatewayID = decomposedGatewayID
        try await gateway.connectForTest(
            testURL("ws://first.example.invalid"),
            options: replacementOptions,
            session: session)

        #expect(await gateway.currentRoute(ifGatewayID: composedGatewayID) == nil)
        #expect(await gateway.currentRoute(ifGatewayID: decomposedGatewayID) != nil)

        let sent = await capturedFirstRouteSender("push.apns.register", "{}")
        #expect(!sent)
        do {
            _ = try await gateway.request(
                method: "approval.get",
                paramsJSON: "{}",
                ifCurrentRoute: firstRoute)
            Issue.record("stale route request unexpectedly reached the replacement channel")
        } catch is CancellationError {
            // Expected: the route lease belongs to the first channel.
        }
        do {
            _ = try await gateway.request(
                method: "approval.get",
                paramsJSON: "{}",
                ifCurrentRoute: firstRoute,
                distinguishPreDispatchRouteChange: true)
            Issue.record("typed stale route request unexpectedly reached the replacement channel")
        } catch is GatewayNodeSessionRequestError {
            // Expected: callers can distinguish a request rejected before dispatch.
        }
        let replacementTask = try #require(session.latestTask())
        #expect(replacementTask.sentRequestCount(method: "node.event") == 0)
        #expect(replacementTask.sentRequestCount(method: "approval.get") == 0)
        await gateway.disconnect()
    }

    @Test
    func `disconnect during channel shutdown prevents stale channel install`() async throws {
        let shutdownGate = AsyncGate()
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let options = nodeConnectOptions()
        await gateway.holdChannelShutdown(shutdownGate)

        try await gateway.connectForTest(
            testURL("ws://first.example.invalid"),
            credentials: .init(token: "first-token"),
            options: options,
            session: session)

        let replacement = Task {
            try await gateway.connectForTest(
                testURL("ws://stale.example.invalid"),
                credentials: .init(token: "stale-token"),
                options: options,
                session: session)
        }
        await shutdownGate.waitUntilStarted()
        #expect(await gateway.currentRoute() == nil)

        let disconnectAdmission = AsyncGate()
        let disconnect = Task {
            await gateway.signalAfterSuspension(disconnectAdmission) { gateway in
                await gateway.disconnect()
            }
        }
        await disconnectAdmission.waitUntilStarted()
        await shutdownGate.release()
        await disconnect.value
        do {
            try await replacement.value
            Issue.record("superseded replacement unexpectedly connected")
        } catch is CancellationError {
            // Expected: disconnect advanced the generation while old-channel shutdown was suspended.
        }

        #expect(session.snapshotMakeCount() == 1)
    }

    @Test
    func `invoke result is discarded after target switch`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let invokeStarted = AsyncStream<Void>.makeStream()
        let invokeRelease = AsyncStream<Void>.makeStream()
        var startedIterator = invokeStarted.stream.makeAsyncIterator()
        let options = nodeConnectOptions(commands: ["camera.snap"])

        try await gateway.connectForTest(
            testURL("ws://first.example.invalid"),
            credentials: .init(token: "first-token"),
            options: options,
            session: session,
            onInvoke: { request in
                invokeStarted.continuation.yield()
                for await _ in invokeRelease.stream {
                    return BridgeInvokeResponse(
                        id: request.id,
                        ok: true,
                        payloadJSON: #"{"sensitive":"camera-result"}"#,
                        error: nil)
                }
                return BridgeInvokeResponse(id: request.id, ok: false, payloadJSON: nil, error: nil)
            })
        let firstTask = try #require(session.latestTask())
        firstTask.emitInvokeRequest(id: "invoke-old", command: "camera.snap")
        _ = await startedIterator.next()

        try await gateway.connectForTest(
            testURL("ws://replacement.example.invalid"),
            credentials: .init(token: "replacement-token"),
            options: options,
            session: session)
        let replacementTask = try #require(session.latestTask())

        invokeRelease.continuation.yield()
        invokeRelease.continuation.finish()
        for _ in 0..<100 {
            await Task.yield()
        }

        #expect(firstTask.sentRequestCount(method: "node.invoke.result") == 0)
        #expect(replacementTask.sentRequestCount(method: "node.invoke.result") == 0)
        await gateway.disconnect()
    }

    @Test
    func `node invoke requests keep receiving while system run is blocked`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let systemRunStarted = AsyncStream<Void>.makeStream()
        var startedIterator = systemRunStarted.stream.makeAsyncIterator()
        let systemRunRelease = AsyncStream<Void>.makeStream()
        let options = nodeConnectOptions(
            commands: ["system.run"],
            clientId: "openclaw-macos",
            clientDisplayName: "macOS Test")

        try await gateway.connectForTest(
            testURL("ws://example.invalid"),
            options: options,
            session: session,
            onInvoke: { request in
                if request.id == "system-run-blocked" {
                    systemRunStarted.continuation.yield()
                    for await _ in systemRunRelease.stream {
                        return BridgeInvokeResponse(
                            id: request.id,
                            ok: false,
                            error: OpenClawNodeError(
                                code: .unavailable,
                                message: "UNSUPPORTED: system.run unavailable"))
                    }
                }
                return BridgeInvokeResponse(id: request.id, ok: true, payloadJSON: #"{"ok":true}"#)
            })
        let task = try #require(session.latestTask())

        task.emitInvokeRequest(
            id: "system-run-blocked",
            command: "system.run",
            paramsJSON: #"{"command":["/bin/echo","ok"]}"#)
        _ = await startedIterator.next()
        await task.waitForReceive()
        #expect(task.hasPendingReceiveHandler())
        task.emitInvokeRequest(id: "camera-after-system-run", command: "camera.snap")

        await task.waitForSentRequests(method: "node.invoke.result", count: 1)
        #expect(task.sentRequestCount(method: "node.invoke.result") == 1)
        let earlyResults = task.sentRequests(method: "node.invoke.result")
        #expect(earlyResults.count == 1)
        let earlyParams = try #require(earlyResults.first?["params"] as? [String: Any])
        #expect(earlyParams["id"] as? String == "camera-after-system-run")
        #expect(earlyParams["ok"] as? Bool == true)

        systemRunRelease.continuation.yield()
        systemRunRelease.continuation.finish()
        await task.waitForSentRequests(method: "node.invoke.result", count: 2)
        #expect(task.sentRequestCount(method: "node.invoke.result") == 2)
        let finalResults = task.sentRequests(method: "node.invoke.result")
        #expect(finalResults.count == 2)
        let blockedResult = try #require(finalResults.first {
            ($0["params"] as? [String: Any])?["id"] as? String == "system-run-blocked"
        })
        let blockedParams = try #require(blockedResult["params"] as? [String: Any])
        #expect(blockedParams["ok"] as? Bool == false)
        let error = try #require(blockedParams["error"] as? [String: Any])
        #expect(error["code"] as? String == OpenClawNodeErrorCode.unavailable.rawValue)

        await gateway.disconnect()
    }

    @Test(arguments: [false, true])
    func `node invoke result preserves worker payload and negotiates permission details`(
        permissionErrorsSupported: Bool) async throws
    {
        let session = FakeGatewayWebSocketSession(
            helloCapabilities: permissionErrorsSupported ? ["node-permission-errors"] : [])
        let gateway = GatewayNodeSession()
        let options = nodeConnectOptions(
            caps: ["mcp"],
            commands: ["mcp.tools.call.v1", "system.run"],
            clientId: "openclaw-macos",
            clientDisplayName: "macOS Test")

        try await gateway.connectForTest(
            testURL("ws://example.invalid"),
            options: options,
            session: session,
            onInvoke: { request in
                if request.id == "permission-structured" {
                    return BridgeInvokeResponse(
                        id: request.id,
                        ok: false,
                        error: .init(
                            code: .permissionMissing,
                            message: "PERMISSION_MISSING: screenRecording",
                            details: .init(capabilities: ["screenRecording"], state: .restartRequired)))
                }
                return BridgeInvokeResponse(
                    id: request.id,
                    ok: true,
                    payload: AnyCodable(["content": [["type": "text", "text": "worker-ok"]]]))
            })
        let task = try #require(session.latestTask())
        task.emitInvokeRequest(id: "mcp-structured", command: "mcp.tools.call.v1")

        await task.waitForSentRequests(method: "node.invoke.result", count: 1)
        #expect(task.sentRequestCount(method: "node.invoke.result") == 1)
        let result = try #require(task.sentRequests(method: "node.invoke.result").first)
        let params = try #require(result["params"] as? [String: Any])
        let payload = try #require(params["payload"] as? [String: Any])
        let content = try #require(payload["content"] as? [[String: Any]])
        #expect(content.first?["text"] as? String == "worker-ok")

        task.emitInvokeRequest(id: "permission-structured", command: "system.run")
        await task.waitForSentRequests(method: "node.invoke.result", count: 2)
        let permissionResult = try #require(task.sentRequests(method: "node.invoke.result").last)
        let permissionParams = try #require(permissionResult["params"] as? [String: Any])
        #expect(permissionParams["ok"] as? Bool == false)
        let error = try #require(permissionParams["error"] as? [String: Any])
        #expect(error["code"] as? String == "PERMISSION_MISSING")
        #expect(error["message"] as? String == "PERMISSION_MISSING: screenRecording")
        if permissionErrorsSupported {
            let details = try #require(error["details"] as? [String: Any])
            #expect(Set(details.keys) == ["capabilities", "state"])
            #expect(details["capabilities"] as? [String] == ["screenRecording"])
            #expect(details["state"] as? String == "restart-required")
        } else {
            // The released v2026.10.2 node-invoke result decoder rejects extra error keys.
            #expect(Set(error.keys) == ["code", "message"])
        }

        await gateway.disconnect()
    }

    @Test
    func `computer invoke receipts deduplicate in flight and after reconnect`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let probe = ComputerInvokeProbe()
        let options = nodeConnectOptions(
            caps: ["computer"],
            commands: ["computer.act"],
            clientId: "openclaw-macos",
            clientDisplayName: "macOS Test")

        try await gateway.connectForTest(
            testURL("ws://example.invalid"),
            options: options,
            session: session,
            onInvoke: { request in await probe.execute(request) })
        let firstTask = try #require(session.latestTask())
        let idempotencyKey = "computer.act:v1:stable-call"
        let paramsJSON = #"{"action":"type","text":"hello","refWidth":1280}"#

        firstTask.emitInvokeRequest(
            id: "computer-first",
            command: "computer.act",
            paramsJSON: paramsJSON,
            idempotencyKey: idempotencyKey)
        await probe.waitForCount(1)
        #expect(await probe.count() == 1)
        await firstTask.waitForReceive()
        #expect(firstTask.hasPendingReceiveHandler())
        firstTask.emitInvokeRequest(
            id: "computer-in-flight-replay",
            command: "computer.act",
            paramsJSON: paramsJSON,
            idempotencyKey: idempotencyKey)
        await gateway.waitForComputerReceiptJoinsForTesting(
            idempotencyKey: idempotencyKey,
            receiptScope: "url:ws://example.invalid",
            count: 1)
        #expect(await gateway.computerReceiptJoinCountForTesting(
            idempotencyKey: idempotencyKey,
            receiptScope: "url:ws://example.invalid") == 1)
        #expect(await probe.count() == 1)

        await probe.release()
        await firstTask.waitForSentRequests(method: "node.invoke.result", count: 2)
        #expect(firstTask.sentRequestCount(method: "node.invoke.result") == 2)
        await firstTask.waitForReceive()
        #expect(firstTask.hasPendingReceiveHandler())
        firstTask.emitReceiveFailure()
        await session.waitForTasks(count: 2)
        #expect(session.snapshotMakeCount() >= 2)
        let replayTask = try #require(session.latestTask())
        await replayTask.waitForReceive()
        #expect(replayTask.hasPendingReceiveHandler())
        replayTask.emitInvokeRequest(
            id: "computer-completed-replay",
            command: "computer.act",
            paramsJSON: paramsJSON,
            idempotencyKey: idempotencyKey)
        await replayTask.waitForSentRequests(method: "node.invoke.result", count: 1)
        #expect(replayTask.sentRequestCount(method: "node.invoke.result") == 1)
        #expect(await probe.count() == 1)

        await replayTask.waitForReceive()
        #expect(replayTask.hasPendingReceiveHandler())
        replayTask.emitInvokeRequest(
            id: "computer-key-mismatch",
            command: "computer.act",
            paramsJSON: #"{"action":"type","text":"different","refWidth":1280}"#,
            idempotencyKey: idempotencyKey)
        await replayTask.waitForSentRequests(method: "node.invoke.result", count: 2)
        #expect(replayTask.sentRequestCount(method: "node.invoke.result") == 2)
        let mismatch = try #require(replayTask.sentRequests(method: "node.invoke.result").last)
        let mismatchParams = try #require(mismatch["params"] as? [String: Any])
        let mismatchError = try #require(mismatchParams["error"] as? [String: Any])
        #expect(mismatchParams["ok"] as? Bool == false)
        #expect(mismatchError["code"] as? String == OpenClawNodeErrorCode.invalidRequest.rawValue)
        #expect(await probe.count() == 1)

        await gateway.disconnect()
    }

    @Test
    func `computer invoke receipts isolate canonically equivalent gateway owners`() async {
        let gateway = GatewayNodeSession()
        let probe = ComputerInvokeProbe()
        await probe.release()
        let paramsJSON = #"{"action":"type","text":"hello"}"#
        let idempotencyKey = "computer.act:v1:exact-owner"
        let composedScope = "gateway:gw-\u{00E9}"
        let decomposedScope = "gateway:gw-e\u{0301}"

        #expect(composedScope == decomposedScope)
        _ = await gateway.invokeComputerWithReceiptForTesting(
            requestId: "composed-owner",
            paramsJSON: paramsJSON,
            idempotencyKey: idempotencyKey,
            receiptScope: composedScope,
            onInvoke: { request in await probe.execute(request) })
        _ = await gateway.invokeComputerWithReceiptForTesting(
            requestId: "decomposed-owner",
            paramsJSON: paramsJSON,
            idempotencyKey: idempotencyKey,
            receiptScope: decomposedScope,
            onInvoke: { request in await probe.execute(request) })

        #expect(await probe.count() == 2)
    }

    @Test
    func `concurrent reconnect replays replace one stale receipt without duplicate input`() async {
        let gateway = GatewayNodeSession()
        let staleGate = AsyncGate()
        let freshProbe = ComputerInvokeProbe()
        let paramsJSON = #"{"action":"type","text":"hello"}"#
        let key = "computer.act:v1:stale-reconnect"
        let scope = "gateway:test"
        let stale = Task {
            await gateway.invokeComputerWithReceiptForTesting(
                requestId: "stale",
                paramsJSON: paramsJSON,
                idempotencyKey: key,
                receiptScope: scope,
                onInvoke: { request in
                    await staleGate.wait()
                    return BridgeInvokeResponse(
                        id: request.id,
                        ok: false,
                        error: OpenClawNodeError(
                            code: .unavailable,
                            message: "UNAVAILABLE: node route changed before dispatch"))
                })
        }
        await staleGate.waitUntilStarted()
        #expect(await staleGate.hasStarted())

        let firstReplay = Task {
            await gateway.invokeComputerWithReceiptForTesting(
                requestId: "replay-1",
                paramsJSON: paramsJSON,
                idempotencyKey: key,
                receiptScope: scope,
                onInvoke: { request in await freshProbe.execute(request) })
        }
        let secondReplay = Task {
            await gateway.invokeComputerWithReceiptForTesting(
                requestId: "replay-2",
                paramsJSON: paramsJSON,
                idempotencyKey: key,
                receiptScope: scope,
                onInvoke: { request in await freshProbe.execute(request) })
        }
        await gateway.waitForComputerReceiptJoinsForTesting(
            idempotencyKey: key,
            receiptScope: scope,
            count: 2)
        #expect(await gateway.computerReceiptJoinCountForTesting(
            idempotencyKey: key,
            receiptScope: scope) == 2)
        await staleGate.release()
        await freshProbe.waitForCount(1)
        #expect(await freshProbe.count() == 1)
        await freshProbe.release()

        #expect(await (stale.value).ok == false)
        #expect(await (firstReplay.value).ok)
        #expect(await (secondReplay.value).ok)
        #expect(await freshProbe.count() == 1)
    }

    @Test
    func `timed out computer receipt stays non evictable until operation settles`() async {
        let gateway = GatewayNodeSession()
        let blockedProbe = ComputerInvokeProbe()
        let replayProbe = ComputerInvokeProbe()
        await replayProbe.release()
        let scope = "gateway:timeout-capacity"
        let key = "computer.act:v1:unsettled"
        let paramsJSON = #"{"action":"type","text":"blocked"}"#

        let timedOut = await gateway.invokeComputerWithReceiptForTesting(
            requestId: "blocked-first",
            paramsJSON: paramsJSON,
            idempotencyKey: key,
            receiptScope: scope,
            timeoutMs: 1,
            onInvoke: { request in await blockedProbe.execute(request) })
        #expect(!timedOut.ok)
        await blockedProbe.waitForCount(1)
        #expect(await blockedProbe.count() == 1)

        // Fill past the bounded cache. Eviction may remove settled results, but
        // must preserve the timed-out receipt while its side effect is unresolved.
        for index in 0...256 {
            _ = await gateway.invokeComputerWithReceiptForTesting(
                requestId: "filler-\(index)",
                paramsJSON: #"{"action":"type","text":"filler"}"#,
                idempotencyKey: "computer.act:v1:filler-\(index)",
                receiptScope: scope,
                onInvoke: { request in
                    BridgeInvokeResponse(id: request.id, ok: true)
                })
        }

        let replay = await gateway.invokeComputerWithReceiptForTesting(
            requestId: "blocked-replay",
            paramsJSON: paramsJSON,
            idempotencyKey: key,
            receiptScope: scope,
            timeoutMs: 1,
            onInvoke: { request in await replayProbe.execute(request) })

        #expect(!replay.ok)
        #expect(await replayProbe.count() == 0)
        #expect(await blockedProbe.count() == 1)
        await blockedProbe.release()
    }

    @Test(.stateDirectoryIsolated)
    func `Dashboard challenge signs the accepted operator grant with the native client identity`() async throws {
        let gatewayID = "dashboard-auth-\(UUID().uuidString)"
        let identity = DeviceIdentityStore.loadOrCreate()
        defer { DeviceAuthStore.clearToken(deviceId: identity.deviceId, role: "operator", gatewayID: gatewayID) }
        _ = DeviceAuthStore.storeToken(
            deviceId: identity.deviceId,
            role: "operator",
            token: "accepted-dashboard-grant",
            scopes: ["operator.read", "operator.admin"],
            gatewayID: gatewayID)

        let scopes = ["operator.admin", "operator.read"]
        let socket = FakeGatewayWebSocketSession(helloAuth: [
            "deviceToken": "accepted-dashboard-grant",
            "role": "operator",
            "scopes": scopes,
        ])
        let gateway = GatewayNodeSession()
        try await gateway.connectForTest(
            testURL("wss://dashboard-auth.example.invalid"),
            options: operatorConnectOptions(
                scopes: scopes,
                clientId: "openclaw-ios",
                includeDeviceIdentity: true,
                deviceAuthGatewayID: gatewayID),
            session: socket)

        let route = try #require(await gateway.currentRoute(ifGatewayID: gatewayID))
        let data = try await gateway.controlUIDashboardAuthorization(
            ifCurrentRoute: route,
            nonce: "dashboard-nonce",
            signedAtMs: 1_800_000_000_000)
        let response = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let client = try #require(response["client"] as? [String: Any])
        let auth = try #require(response["auth"] as? [String: String])
        let device = try #require(response["device"] as? [String: Any])

        #expect(client["id"] as? String == "openclaw-ios")
        #expect(client["mode"] as? String == "ui")
        #expect(auth == ["deviceToken": "accepted-dashboard-grant"])
        #expect(response["scopes"] as? [String] == scopes)
        #expect(device["id"] as? String == identity.deviceId)
        #expect(device["nonce"] as? String == "dashboard-nonce")
        #expect(device["signedAt"] as? Int64 == 1_800_000_000_000)
        #expect(device["signature"] as? String != nil)
        #expect(response["privateKey"] == nil)
        #expect(await gateway.controlUIDashboardLegacyCredentials(ifCurrentRoute: route) == nil)
        await gateway.disconnect()
    }

    @Test(.stateDirectoryIsolated)
    func `Dashboard challenge denies a route without native device authority and rejects a retired route`() async throws {
        let socket = FakeGatewayWebSocketSession(helloAuth: [
            "role": "operator",
            "scopes": ["operator.admin"],
        ])
        let gateway = GatewayNodeSession()
        try await gateway.connectForTest(
            testURL("wss://dashboard-denial.example.invalid"),
            credentials: .init(password: "accepted-password"),
            options: operatorConnectOptions(includeDeviceIdentity: false),
            session: socket)
        let route = try #require(await gateway.currentRoute())
        do {
            _ = try await gateway.controlUIDashboardAuthorization(
                ifCurrentRoute: route,
                nonce: "dashboard-nonce",
                signedAtMs: 1_800_000_000_000)
            Issue.record("A route without device identity must not sign Dashboard challenges")
        } catch is CancellationError {
            // Expected: the operator connection has no accepted native identity.
        }
        #expect(await gateway.controlUIDashboardLegacyCredentials(ifCurrentRoute: route) == nil)

        await gateway.disconnect()
        do {
            _ = try await gateway.controlUIDashboardAuthorization(
                ifCurrentRoute: route,
                nonce: "dashboard-nonce",
                signedAtMs: 1_800_000_000_000)
            Issue.record("A retired route must not sign Dashboard challenges")
        } catch is CancellationError {
            // Expected: the physical operator route has been retired.
        }
    }

    @Test(.stateDirectoryIsolated)
    func `Dashboard legacy bootstrap uses only the accepted shared credential`() async throws {
        let sharedGateway = GatewayNodeSession()
        let sharedSocket = FakeGatewayWebSocketSession(helloAuth: [
            "role": "operator",
            "scopes": ["operator.admin"],
        ])
        try await sharedGateway.connectForTest(
            testURL("wss://dashboard-shared.example.invalid"),
            credentials: .init(token: "accepted-shared-token"),
            options: operatorConnectOptions(includeDeviceIdentity: true),
            session: sharedSocket)
        let sharedRoute = try #require(await sharedGateway.currentRoute())
        #expect(await sharedGateway.controlUIDashboardLegacyCredentials(ifCurrentRoute: sharedRoute) == [
            "token": "accepted-shared-token",
        ])
        await sharedGateway.disconnect()

        let identity = DeviceIdentityStore.loadOrCreate()
        let gatewayID = "dashboard-bootstrap-\(UUID().uuidString)"
        defer { DeviceAuthStore.clearToken(deviceId: identity.deviceId, role: "operator", gatewayID: gatewayID) }
        let bootstrapGateway = GatewayNodeSession()
        let bootstrapSocket = FakeGatewayWebSocketSession(helloAuth: [
            "deviceToken": "gateway-issued-dashboard-grant",
            "role": "operator",
            "scopes": ["operator.admin", "operator.read"],
        ])
        try await bootstrapGateway.connectForTest(
            testURL("wss://dashboard-bootstrap.example.invalid"),
            credentials: .init(bootstrapToken: "pairing-bootstrap-secret"),
            options: operatorConnectOptions(
                includeDeviceIdentity: true,
                deviceAuthGatewayID: gatewayID),
            session: bootstrapSocket)
        let bootstrapRoute = try #require(await bootstrapGateway.currentRoute(ifGatewayID: gatewayID))
        #expect(await bootstrapGateway.controlUIDashboardLegacyCredentials(ifCurrentRoute: bootstrapRoute) == nil)
        let authData = try await bootstrapGateway.controlUIDashboardAuthorization(
            ifCurrentRoute: bootstrapRoute,
            nonce: "post-pairing-dashboard-nonce",
            signedAtMs: 1_800_000_000_000)
        let authResult = try #require(JSONSerialization.jsonObject(with: authData) as? [String: Any])
        #expect((authResult["auth"] as? [String: String]) == [
            "deviceToken": "gateway-issued-dashboard-grant",
        ])
        await bootstrapGateway.disconnect()
    }

    @Test(.stateDirectoryIsolated)
    func `scanned setup code prefers bootstrap auth over stored device token`() async throws {
        let identity = DeviceIdentityStore.loadOrCreate()
        _ = DeviceAuthStore.storeToken(
            deviceId: identity.deviceId,
            role: "operator",
            token: "stored-device-token")

        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let options = operatorConnectOptions(includeDeviceIdentity: true)

        try await gateway.connectForTest(
            testURL("ws://example.invalid"),
            credentials: .init(bootstrapToken: "fresh-bootstrap-token"),
            options: options,
            session: session)

        let auth = try #require(session.latestTask()?.latestConnectAuth())
        #expect(auth["bootstrapToken"] as? String == "fresh-bootstrap-token")
        #expect(auth["token"] == nil)
        #expect(auth["deviceToken"] == nil)

        await gateway.disconnect()
    }

    @Test(.stateDirectoryIsolated, arguments: [false, true])
    func `credential-free issuance replaces only the retained token observed before connect`(
        newerWrite: Bool) async throws
    {
        let identity = DeviceIdentityStore.loadOrCreate()
        let gatewayID = "native-ingress-repair"
        _ = DeviceAuthStore.storeToken(
            deviceId: identity.deviceId, role: "node", token: "retained-node-token", gatewayID: gatewayID)
        let session = FakeGatewayWebSocketSession(
            helloAuth: ["deviceToken": "fresh-node-token", "role": "node", "scopes": []],
            onConnectSent: {
                if newerWrite {
                    // This separate writer lands after auth selection and before the issued hello.
                    _ = DeviceAuthStore.storeToken(
                        deviceId: identity.deviceId, role: "node", token: "newer-node-token", gatewayID: gatewayID)
                }
            })
        let gateway = GatewayNodeSession()
        do {
            try await gateway.connectForTest(
                testURL("wss://ingress.example.invalid"),
                options: nodeConnectOptions(
                    includeDeviceIdentity: true, allowStoredDeviceAuth: false, deviceAuthGatewayID: gatewayID),
                session: session)

            let task = try #require(session.latestTask())
            #expect(try #require(task.latestConnectAuth()).isEmpty)
            let device = try #require(task.latestConnectDevice())
            #expect(device["id"] as? String == identity.deviceId)
            #expect(device["nonce"] as? String == "nonce-1")
            #expect((device["signedAt"] as? NSNumber)?.int64Value == 1_800_000_000_000)
            let signatureText = try #require(device["signature"] as? String)
                .replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
            let signature = try #require(Data(base64Encoded: signatureText +
                    String(repeating: "=", count: (4 - signatureText.count % 4) % 4)))
            let key = try Curve25519.Signing
                .PublicKey(rawRepresentation: #require(Data(base64Encoded: identity.publicKey)))
            let expectedPayload = "v2|\(identity.deviceId)|openclaw-ios-test|node|node||1800000000000||nonce-1"
            #expect(key.isValidSignature(signature, for: Data(expectedPayload.utf8)))

            let stored = try #require(DeviceAuthStore.loadToken(
                deviceId: identity.deviceId, role: "node", gatewayID: gatewayID))
            #expect(stored.token == (newerWrite ? "newer-node-token" : "fresh-node-token"))
            let roles = await gateway.currentDeviceAuthRoles()
            #expect(roles.received == ["node"])
            #expect(roles.persisted == (newerWrite ? [] : ["node"]))
        } catch {
            await gateway.disconnect()
            throw error
        }
        await gateway.disconnect()
    }

    @Test(.stateDirectoryIsolated)
    func `ownerless handoff does not persist or reuse an issued device token`() async throws {
        let identity = DeviceIdentityStore.loadOrCreate()
        _ = DeviceAuthStore.storeToken(
            deviceId: identity.deviceId,
            role: "node",
            token: "previous-gateway-device-token")

        let session = FakeGatewayWebSocketSession(helloAuth: [
            "deviceToken": "ownerless-issued-device-token",
            "role": "node",
            "scopes": [],
        ])
        let gateway = GatewayNodeSession()
        let options = nodeConnectOptions(includeDeviceIdentity: true, allowStoredDeviceAuth: false)

        try await gateway.connectForTest(
            testURL("ws://new-gateway.example.invalid"),
            options: options,
            session: session)

        let task = try #require(session.latestTask())
        let auth = try #require(task.latestConnectAuth())
        #expect(auth["token"] == nil)
        #expect(auth["bootstrapToken"] == nil)
        #expect(auth["deviceToken"] == nil)
        #expect(task.latestConnectDevice() != nil)
        let initialRoles = await gateway.currentDeviceAuthRoles()
        #expect(initialRoles.received == ["node"])
        #expect(initialRoles.persisted.isEmpty)
        #expect(DeviceAuthStore.loadToken(deviceId: identity.deviceId, role: "node")?
            .token == "previous-gateway-device-token")

        await task.waitForReceive()
        #expect(task.hasPendingReceiveHandler())
        task.emitReceiveFailure()
        await session.waitForTasks(count: 2)
        await session.latestTask()?.waitForConnectAuth()
        #expect(session.snapshotMakeCount() == 2)
        #expect(session.latestTask()?.latestConnectAuth() != nil)
        let reconnectAuth = try #require(session.latestTask()?.latestConnectAuth())
        #expect(reconnectAuth["token"] == nil)
        #expect(reconnectAuth["bootstrapToken"] == nil)
        #expect(reconnectAuth["deviceToken"] == nil)
        await gateway.disconnect()
    }

    @Test(.stateDirectoryIsolated)
    func `stored device token cannot cross gateway owner`() async throws {
        let identity = DeviceIdentityStore.loadOrCreate()
        _ = DeviceAuthStore.storeToken(
            deviceId: identity.deviceId,
            role: "node",
            token: "gateway-a-device-token",
            gatewayID: "gateway-a")

        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let options = nodeConnectOptions(
            includeDeviceIdentity: true,
            allowStoredDeviceAuth: true,
            deviceAuthGatewayID: "gateway-b")

        try await gateway.connectForTest(testURL("ws://gateway-b.example.invalid"), options: options, session: session)

        let auth = try #require(session.latestTask()?.latestConnectAuth())
        #expect(auth["token"] == nil)
        #expect(auth["deviceToken"] == nil)
        #expect(DeviceAuthStore.loadToken(
            deviceId: identity.deviceId,
            role: "node",
            gatewayID: "gateway-a")?.token == "gateway-a-device-token")

        await gateway.disconnect()
    }

    @Test(.stateDirectoryIsolated)
    func `share extension identity profile uses separate node identity and token store`() async throws {
        let gatewayID = "share-gateway"
        let primaryIdentity = DeviceIdentityStore.loadOrCreate()
        _ = DeviceAuthStore.storeToken(
            deviceId: primaryIdentity.deviceId,
            role: "node",
            token: "primary-node-token")

        let session = FakeGatewayWebSocketSession(helloAuth: [
            "deviceToken": "share-node-token",
            "role": "node",
            "scopes": ["node.exec"],
        ])
        let gateway = GatewayNodeSession()
        let options = nodeConnectOptions(
            clientId: "openclaw-ios",
            clientDisplayName: "OpenClaw Share",
            deviceIdentityProfile: .shareExtension,
            includeDeviceIdentity: true,
            deviceAuthGatewayID: gatewayID)

        try await gateway.connectForTest(
            testURL("ws://example.invalid"),
            credentials: .init(password: "shared-password"),
            options: options,
            session: session)

        let shareDevice = try #require(session.latestTask()?.latestConnectDevice())
        let shareDeviceId = try #require(shareDevice["id"] as? String)
        #expect(shareDeviceId != primaryIdentity.deviceId)
        #expect(DeviceAuthStore.loadToken(deviceId: primaryIdentity.deviceId, role: "node")?
            .token == "primary-node-token")
        // Profile selects identity resolution; the stable Gateway owner scopes the token within that identity.
        #expect(DeviceAuthStore.loadToken(
            deviceId: shareDeviceId,
            role: "node",
            gatewayID: gatewayID)?.token == "share-node-token")
        #expect(
            DeviceAuthStore
                .loadToken(
                    deviceId: shareDeviceId,
                    role: "node",
                    gatewayID: gatewayID,
                    profile: .shareExtension)?.token ==
                "share-node-token")
        #expect(DeviceAuthStore.loadToken(deviceId: shareDeviceId, role: "node") == nil)

        await gateway.disconnect()
    }

    @Test
    func `password takes precedence over bootstrap token`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let options = operatorConnectOptions()

        try await gateway.connectForTest(
            testURL("ws://example.invalid"),
            credentials: .init(
                bootstrapToken: "stale-bootstrap-token",
                password: "shared-password"),
            options: options,
            session: session)

        let auth = try #require(session.latestTask()?.latestConnectAuth())
        #expect(auth["password"] as? String == "shared-password")
        #expect(auth["bootstrapToken"] == nil)
        #expect(auth["token"] == nil)

        await gateway.disconnect()
    }

    @Test
    func `connect failure preserves protocol mismatch details`() async throws {
        let session = FakeGatewayWebSocketSession(connectError: [
            "code": "INVALID_REQUEST",
            "message": "protocol mismatch",
            "details": [
                "code": "PROTOCOL_MISMATCH",
                "clientMinProtocol": 4,
                "clientMaxProtocol": 4,
                "expectedProtocol": 5,
                "minimumProbeProtocol": 4,
            ],
        ])
        let gateway = GatewayNodeSession()
        let options = operatorConnectOptions()

        do {
            try await gateway.connectForTest(
                testURL("ws://example.invalid"),
                credentials: .init(token: "shared-token"),
                options: options,
                session: session)
            Issue.record("connect unexpectedly succeeded")
        } catch let error as GatewayConnectAuthError {
            #expect(error.detail == .protocolMismatch)
            #expect(error.clientMinProtocol == 4)
            #expect(error.clientMaxProtocol == 4)
            #expect(error.expectedProtocol == 5)
            #expect(error.minimumProbeProtocol == 4)

            let problem = GatewayConnectionProblemMapper.map(error: error)
            #expect(problem?.kind == .protocolMismatch)
            #expect(problem?.owner == .iphone)
            #expect(problem?
                .message == "This app is older than the gateway. Update OpenClaw on this device, then retry.")
            #expect(problem?.pauseReconnect == true)
            #expect(problem?.retryable == false)
        } catch {
            Issue.record("unexpected error type: \(error)")
        }

        await gateway.disconnect()
    }

    @Test(arguments: [[], ["model-catalog-snapshot", "future-capability"]])
    func `unknown challenge capabilities preserve native connect without catalog opt in`(
        capabilities: [String]) async throws
    {
        let session = FakeGatewayWebSocketSession(challengeCapabilities: capabilities)
        let gateway = GatewayNodeSession()
        try await gateway.connectForTest(
            testURL("wss://gateway.example.invalid"),
            options: operatorConnectOptions(),
            session: session)
        #expect(await gateway.currentRoute() != nil)
        let task = try #require(session.latestTask())
        let request = try #require(task.sentRequests(method: "connect").first)
        let params = try #require(request["params"] as? [String: Any])
        #expect(params["modelCatalog"] == nil)
        #expect(params["caps"] as? [String] == ["presence-deltas", "health-summary", "question-form-message"])
        await gateway.disconnect()
    }

    @Test(arguments: [false, true])
    func `delayed valid handshake connects but malformed challenge is not a transport timeout`(
        malformed: Bool) async throws
    {
        let session = FakeGatewayWebSocketSession(
            helloDelayNanoseconds: 20_000_000,
            challenge: (20_000_000, malformed ? "" : "nonce-1"))
        let gateway = GatewayNodeSession()
        do {
            try await gateway.connectForTest(
                testURL("wss://gateway.example.invalid"),
                options: operatorConnectOptions(),
                session: session)
            #expect(!malformed)
            #expect(await gateway.currentRoute() != nil)
        } catch {
            #expect(malformed)
            #expect((error as NSError).domain != NSURLErrorDomain)
        }
        await gateway.disconnect()
    }

    @Test
    func `changed session box rebuilds existing gateway channel`() async throws {
        let firstSession = FakeGatewayWebSocketSession()
        let secondSession = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let options = nodeConnectOptions()

        try await gateway.connectForTest(
            testURL("wss://example.invalid"),
            credentials: .init(token: "shared-token"),
            options: options,
            session: firstSession)

        try await gateway.connectForTest(
            testURL("wss://example.invalid"),
            credentials: .init(token: "shared-token"),
            options: options,
            session: secondSession)

        #expect(firstSession.snapshotMakeCount() == 1)
        #expect(secondSession.snapshotMakeCount() == 1)

        await gateway.disconnect()
    }

    @Test(.stateDirectoryIsolated)
    func `bootstrap hello stores additional device tokens`() async throws {
        let identity = DeviceIdentityStore.loadOrCreate()
        let session = FakeGatewayWebSocketSession(helloAuth: [
            "deviceToken": "node-device-token",
            "role": "node",
            "scopes": [],
            "issuedAtMs": 1000,
            "deviceTokens": [
                [
                    "deviceToken": "operator-device-token",
                    "role": "operator",
                    "scopes": [
                        "node.exec",
                        "operator.admin",
                        "operator.approvals",
                        "operator.pairing",
                        "operator.read",
                        "operator.talk.secrets",
                        "operator.write",
                    ],
                    "issuedAtMs": 1001,
                ],
            ],
        ])
        let gateway = GatewayNodeSession()
        let options = nodeConnectOptions(includeDeviceIdentity: true)

        try await gateway.connectForTest(
            testURL("wss://example.invalid"),
            credentials: .init(bootstrapToken: "fresh-bootstrap-token"),
            options: options,
            session: session)

        let nodeEntry = try #require(DeviceAuthStore.loadToken(deviceId: identity.deviceId, role: "node"))
        let operatorEntry = try #require(DeviceAuthStore.loadToken(deviceId: identity.deviceId, role: "operator"))
        #expect(nodeEntry.token == "node-device-token")
        #expect(nodeEntry.scopes == [])
        #expect(operatorEntry.token == "operator-device-token")
        #expect(operatorEntry.scopes == [
            "operator.admin",
            "operator.approvals",
            "operator.read",
            "operator.talk.secrets",
            "operator.write",
        ])
        let authRoles = await gateway.currentDeviceAuthRoles()
        #expect(authRoles.received == ["node", "operator"])
        #expect(authRoles.persisted == ["node", "operator"])

        await gateway.disconnect()
    }

    @Test(.stateDirectoryIsolated)
    func `failed device token write retains issuance without claiming persistence`() async throws {
        let gatewayID = "blocked-storage-gateway"
        let attemptedTokens = Mutex<[String]>([])
        DeviceCredentialAccess.install { root, operation in
            if operation.kind == .tokenReplace {
                attemptedTokens.withLock { $0.append(operation.token?.token ?? "") }
                throw CocoaError(.fileWriteNoPermission)
            }
            return try DeviceCredentialAccess.executeOffline(root: root, operation: operation)
        }
        defer { DeviceCredentialAccess.close() }
        let identity = try DeviceIdentityStore.loadOrCreatePersistedOrThrow()

        let session = FakeGatewayWebSocketSession(helloAuth: [
            "deviceToken": "node-device-token",
            "role": "node",
            "scopes": [],
        ])
        let gateway = GatewayNodeSession()
        let options = nodeConnectOptions(
            includeDeviceIdentity: true,
            deviceAuthGatewayID: gatewayID)

        try await gateway.connectForTest(
            testURL("wss://example.invalid"),
            credentials: .init(bootstrapToken: "fresh-bootstrap-token"),
            options: options,
            session: session)

        let authRoles = await gateway.currentDeviceAuthRoles()
        #expect(attemptedTokens.withLock { $0 } == ["node-device-token"])
        #expect(authRoles.received == ["node"])
        #expect(authRoles.persisted.isEmpty)
        #expect(DeviceAuthStore.loadToken(deviceId: identity.deviceId, role: "node", gatewayID: gatewayID) == nil)
        await gateway.disconnect()
    }

    @Test(.stateDirectoryIsolated)
    func `same primary device token preserves stored scopes`() async throws {
        let gatewayID = "operator-gateway"
        let identity = DeviceIdentityStore.loadOrCreate()
        _ = DeviceAuthStore.storeToken(
            deviceId: identity.deviceId,
            role: "operator",
            token: "server-operator-token",
            scopes: ["operator.admin", "operator.read"],
            gatewayID: gatewayID)
        let session = FakeGatewayWebSocketSession(helloAuth: [
            "deviceToken": "server-operator-token",
            "role": "operator",
            "scopes": ["operator.read"],
        ])
        let gateway = GatewayNodeSession()
        let options = operatorConnectOptions(
            includeDeviceIdentity: true,
            deviceAuthGatewayID: gatewayID)

        try await gateway.connectForTest(
            testURL("wss://example.invalid"),
            credentials: .init(token: "shared-token"),
            options: options,
            session: session)

        let operatorEntry = try #require(DeviceAuthStore.loadToken(
            deviceId: identity.deviceId,
            role: "operator",
            gatewayID: gatewayID))
        #expect(operatorEntry.token == "server-operator-token")
        #expect(operatorEntry.scopes == ["operator.admin", "operator.read"])

        await gateway.disconnect()
    }

    @Test(.stateDirectoryIsolated)
    func `rotated primary device token uses hello scopes and ignores additional handoff tokens`() async throws {
        let gatewayID = "rotating-operator-gateway"
        let identity = DeviceIdentityStore.loadOrCreate()
        _ = DeviceAuthStore.storeToken(
            deviceId: identity.deviceId,
            role: "operator",
            token: "old-operator-token",
            scopes: ["operator.admin", "operator.read"],
            gatewayID: gatewayID)
        let session = FakeGatewayWebSocketSession(helloAuth: [
            "deviceToken": "rotated-operator-token",
            "role": "operator",
            "scopes": ["operator.read"],
            "deviceTokens": [
                [
                    "deviceToken": "server-node-token",
                    "role": "node",
                    "scopes": [],
                ],
            ],
        ])
        let gateway = GatewayNodeSession()
        let options = operatorConnectOptions(
            includeDeviceIdentity: true,
            deviceAuthGatewayID: gatewayID)

        try await gateway.connectForTest(
            testURL("wss://example.invalid"),
            credentials: .init(token: "shared-token"),
            options: options,
            session: session)

        let operatorEntry = try #require(DeviceAuthStore.loadToken(
            deviceId: identity.deviceId,
            role: "operator",
            gatewayID: gatewayID))
        #expect(operatorEntry.token == "rotated-operator-token")
        #expect(operatorEntry.scopes == ["operator.read"])
        #expect(DeviceAuthStore.loadToken(deviceId: identity.deviceId, role: "node") == nil)

        await gateway.disconnect()
    }

    @Test(.stateDirectoryIsolated)
    func `untrusted bootstrap hello does not persist bootstrap handoff tokens`() async throws {
        let gatewayID = "untrusted-bootstrap-gateway"
        let identity = DeviceIdentityStore.loadOrCreate()
        let session = FakeGatewayWebSocketSession(helloAuth: [
            "deviceToken": "untrusted-node-token",
            "role": "node",
            "scopes": [],
            "deviceTokens": [
                [
                    "deviceToken": "untrusted-operator-token",
                    "role": "operator",
                    "scopes": [
                        "operator.approvals",
                        "operator.read",
                    ],
                ],
            ],
        ])
        let gateway = GatewayNodeSession()
        let options = nodeConnectOptions(
            includeDeviceIdentity: true,
            deviceAuthGatewayID: gatewayID)

        try await gateway.connectForTest(
            testURL("ws://example.invalid"),
            credentials: .init(bootstrapToken: "fresh-bootstrap-token"),
            options: options,
            session: session)

        #expect(DeviceAuthStore.loadToken(
            deviceId: identity.deviceId,
            role: "node",
            gatewayID: gatewayID) == nil)
        #expect(DeviceAuthStore.loadToken(
            deviceId: identity.deviceId,
            role: "operator",
            gatewayID: gatewayID) == nil)

        await gateway.disconnect()
    }

    @Test(.stateDirectoryIsolated)
    func `owner-bound bootstrap persists handoff tokens when lookup is disabled`() async throws {
        let gatewayID = "loopback-gateway"
        let identity = DeviceIdentityStore.loadOrCreate()
        let url = try #require(URL(string: "ws://127.0.0.1:18889"))
        let bootstrapSession = FakeGatewayWebSocketSession(helloAuth: [
            "deviceToken": "lan-node-token",
            "role": "node",
            "scopes": [],
            "deviceTokens": [
                [
                    "deviceToken": "lan-operator-token",
                    "role": "operator",
                    "scopes": [
                        "operator.approvals",
                        "operator.read",
                    ],
                ],
            ],
        ])
        let gateway = GatewayNodeSession()
        let options = nodeConnectOptions(
            includeDeviceIdentity: true,
            allowStoredDeviceAuth: false,
            deviceAuthGatewayID: gatewayID)

        try await gateway.connectForTest(
            url,
            credentials: .init(bootstrapToken: "fresh-bootstrap-token"),
            options: options,
            session: bootstrapSession)
        await gateway.disconnect()

        let nodeEntry = try #require(DeviceAuthStore.loadToken(
            deviceId: identity.deviceId,
            role: "node",
            gatewayID: gatewayID))
        let operatorEntry = try #require(DeviceAuthStore.loadToken(
            deviceId: identity.deviceId,
            role: "operator",
            gatewayID: gatewayID))
        #expect(nodeEntry.token == "lan-node-token")
        #expect(nodeEntry.scopes == [])
        #expect(operatorEntry.token == "lan-operator-token")
        #expect(operatorEntry.scopes == [
            "operator.approvals",
            "operator.read",
        ])

        let reconnectSession = FakeGatewayWebSocketSession()
        var reconnectOptions = options
        reconnectOptions.allowStoredDeviceAuth = true
        try await gateway.connectForTest(url, options: reconnectOptions, session: reconnectSession)

        let reconnectAuth = try #require(reconnectSession.latestTask()?.latestConnectAuth())
        #expect(reconnectAuth["token"] as? String == "lan-node-token")
        #expect(reconnectAuth["bootstrapToken"] == nil)
        #expect(reconnectAuth["deviceToken"] == nil)

        await gateway.disconnect()
    }

    @Test(.stateDirectoryIsolated)
    func `token mismatch retries stored device token only for trusted loopback hosts`() async throws {
        let identity = DeviceIdentityStore.loadOrCreate()
        _ = DeviceAuthStore.storeToken(
            deviceId: identity.deviceId,
            role: "operator",
            token: "stored-device-token")

        let options = operatorConnectOptions(includeDeviceIdentity: true)

        let connectError: [String: Any] = [
            "code": GatewayConnectAuthDetailCode.authTokenMismatch.rawValue,
            "message": "token mismatch",
            "details": [
                "canRetryWithDeviceToken": true,
            ],
        ]

        func retryAuth(for rawURL: String) async throws -> [String: Any] {
            let session = FakeGatewayWebSocketSession(connectError: connectError)
            let gateway = GatewayNodeSession()
            let url = try #require(URL(string: rawURL))

            for _ in 0..<2 {
                do {
                    try await gateway.connectForTest(
                        url,
                        credentials: .init(token: "shared-gateway-token"),
                        options: options,
                        session: session)
                    Issue.record("connect unexpectedly succeeded")
                } catch let error as GatewayConnectAuthError {
                    #expect(error.detail == .authTokenMismatch)
                }
            }

            let retryAuth = try #require(session.latestTask()?.latestConnectAuth())
            await gateway.disconnect()
            return retryAuth
        }

        for rawURL in [
            "ws://127.attacker.example:18789",
            "ws://0.0.0.0:18789",
            "ws://[::]:18789",
        ] {
            let retryAuth = try await retryAuth(for: rawURL)
            #expect(retryAuth["token"] as? String == "shared-gateway-token")
            #expect(retryAuth["deviceToken"] == nil)
        }

        for rawURL in [
            "ws://localhost:18789",
            "ws://127.0.0.2:18789",
            "ws://[::1]:18789",
        ] {
            let retryAuth = try await retryAuth(for: rawURL)
            #expect(retryAuth["token"] as? String == "shared-gateway-token")
            #expect(retryAuth["deviceToken"] as? String == "stored-device-token")
        }
    }

    @Test
    func `normalize canvas host url preserves explicit secure canvas port`() {
        let normalized = GatewayPluginSurfaceURL.canonicalize(
            raw: "https://canvas.example.com:9443/__openclaw__/cap/token",
            against: URL(string: "wss://gateway.example.com"))

        #expect(normalized == "https://canvas.example.com:9443/__openclaw__/cap/token")
    }

    @Test
    func `normalize canvas host url backfills gateway host for loopback canvas`() {
        let normalized = GatewayPluginSurfaceURL.canonicalize(
            raw: "http://127.0.0.1:18789/__openclaw__/cap/token",
            against: URL(string: "wss://gateway.example.com:7443"))

        #expect(normalized == "https://gateway.example.com:7443/__openclaw__/cap/token")
    }

    @Test
    func `resolve gateway HTTP url supports relative broker routes and preserves absolute providers`() {
        let gateway = URL(string: "wss://gateway.example.com:7443/control?tenant=a")

        #expect(GatewayPluginSurfaceURL.resolveHTTPURL(
            raw: "/plugins/codex/realtime/calls",
            against: gateway)?.absoluteString == "https://gateway.example.com:7443/plugins/codex/realtime/calls")
        #expect(GatewayPluginSurfaceURL.resolveHTTPURL(
            raw: "https://api.openai.com/v1/realtime/calls",
            against: gateway)?.absoluteString == "https://api.openai.com/v1/realtime/calls")
        #expect(GatewayPluginSurfaceURL.resolveHTTPURL(
            raw: "wss://gateway.example.com/realtime",
            against: gateway) == nil)
    }

    @Test
    func `watch broker routes preserve the active endpoint context`() async throws {
        let gateway = GatewayNodeSession()
        let session = FakeGatewayWebSocketSession()
        let options = operatorConnectOptions(
            scopes: ["operator.read", "operator.talk"],
            clientId: "openclaw-watchos",
            clientMode: "node")
        let cases = [
            ("wss://gateway.example.invalid", "https://gateway.example.invalid/plugins/openai/realtime/calls"),
            ("wss://gateway.example.invalid/", "https://gateway.example.invalid/plugins/openai/realtime/calls"),
            (
                "wss://gateway.example.invalid/team-a",
                "https://gateway.example.invalid/team-a/plugins/openai/realtime/calls"),
            (
                "wss://gateway.example.invalid/team-a/",
                "https://gateway.example.invalid/team-a/plugins/openai/realtime/calls"),
            (
                "wss://backup.example.invalid:7443/team-b",
                "https://backup.example.invalid:7443/team-b/plugins/openai/realtime/calls"),
            (
                "wss://gateway.example.invalid/team%20a",
                "https://gateway.example.invalid/team%20a/plugins/openai/realtime/calls"),
            (
                "wss://gateway.example.invalid/team%2Fa",
                "https://gateway.example.invalid/team%2Fa/plugins/openai/realtime/calls"),
            (
                "wss://gateway.example.invalid/team%FFa",
                "https://gateway.example.invalid/team%FFa/plugins/openai/realtime/calls"),
            (
                "wss://gateway.example.invalid/plugins",
                "https://gateway.example.invalid/plugins/plugins/openai/realtime/calls"),
        ]
        var capturedRoutes: [GatewayNodeSessionRoute] = []
        for (endpoint, expected) in cases {
            try await gateway.connectForTest(testURL(endpoint), options: options, session: session)
            let route = try #require(await gateway.currentRoute())
            let resolved = await gateway.resolveGatewayHTTPURL(
                "/plugins/openai/realtime/calls", relativeToGatewayContextOf: route)
            #expect(resolved?.absoluteString == expected)
            capturedRoutes.append(route)
        }
        for oldRoute in capturedRoutes.dropLast() {
            #expect(await gateway.resolveGatewayHTTPURL(
                "/plugins/openai/realtime/calls", relativeToGatewayContextOf: oldRoute) == nil)
        }
        let route = try #require(await gateway.currentRoute())
        #expect(await gateway.resolveGatewayHTTPURL(
            "https://api.openai.com/v1/realtime/calls", relativeToGatewayContextOf: route)?.absoluteString
            == "https://api.openai.com/v1/realtime/calls")
        await gateway.disconnect()
        #expect(await gateway.resolveGatewayHTTPURL(
            "/plugins/openai/realtime/calls", relativeToGatewayContextOf: route) == nil)
    }

    @Test
    func `mounted broker references preserve encoding without inheriting socket query or fragment`() throws {
        let gateway = try testURL("wss://gateway.example.invalid/team%2Fa/?socket=only#socket-fragment")
        #expect(GatewayPluginSurfaceURL.resolveHTTPURL(
            raw: "/plugins/tool%2Fv1/calls?reservation=a%2Fb#answer",
            against: gateway,
            relativeToGatewayContext: true)?.absoluteString
            == "https://gateway.example.invalid/team%2Fa/plugins/tool%2Fv1/calls?reservation=a%2Fb#answer")
        #expect(GatewayPluginSurfaceURL.resolveHTTPURL(
            raw: "plugins/calls", against: gateway, relativeToGatewayContext: true)?.absoluteString
            == "https://gateway.example.invalid/team%2Fa/plugins/calls")
        #expect(try GatewayPluginSurfaceURL.resolveHTTPURL(
            raw: "/plugins/calls", against: testURL("wss://127.0.0.1:7443/team"),
            relativeToGatewayContext: true)?.absoluteString == "https://127.0.0.1:7443/team/plugins/calls")
    }

    @Test(arguments: ["../calls", "/plugins/../calls", "/%2e%2e/calls", "//other.example/calls", "?query=only"])
    func `mounted broker references cannot escape the gateway context`(reference: String) throws {
        #expect(try GatewayPluginSurfaceURL.resolveHTTPURL(
            raw: reference,
            against: testURL("wss://gateway.example.invalid/team"),
            relativeToGatewayContext: true) == nil)
    }

    @Test
    func `gateway TLS pin applies only to the same canvas endpoint`() {
        let fingerprint = String(repeating: "ab", count: 32)
        let gateway = URL(string: "wss://gateway.example.com:7443")

        #expect(GatewayPluginSurfaceURL.tlsFingerprintForSurface(
            fingerprint,
            surfaceURL: "https://gateway.example.com:7443/__openclaw__/cap/token",
            gatewayURL: gateway) == fingerprint)
        #expect(GatewayPluginSurfaceURL.tlsFingerprintForSurface(
            fingerprint,
            surfaceURL: "https://canvas.example.com:7443/__openclaw__/cap/token",
            gatewayURL: gateway) == nil)
        #expect(GatewayPluginSurfaceURL.tlsFingerprintForSurface(
            fingerprint,
            surfaceURL: "https://gateway.example.com:9443/__openclaw__/cap/token",
            gatewayURL: gateway) == nil)
    }

    @Test
    func `watch invoke payload decodes without bridge frame type`() throws {
        let data = Data(
            #"{"id":"invoke-1","nodeId":"watch-1","command":"device.info","paramsJSON":null,"timeoutMs":2000}"#
                .utf8)
        let request = try JSONDecoder().decode(NodeInvokeRequestEvent.self, from: data)

        #expect(request.id == "invoke-1")
        #expect(request.nodeid == "watch-1")
        #expect(request.command == "device.info")
        #expect(request.paramsjson == nil)
        #expect(request.timeoutms == 2000)
    }

    @Test
    func `invoke with timeout returns underlying response before timeout`() async {
        let request = BridgeInvokeRequest(id: "1", command: "x", paramsJSON: nil)
        let response = await GatewayNodeSession.invokeWithTimeout(
            request: request,
            timeoutMs: 50,
            onInvoke: { req in
                #expect(req.id == "1")
                return BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: "{}", error: nil)
            })

        #expect(response.ok == true)
        #expect(response.error == nil)
        #expect(response.payloadJSON == "{}")
    }

    @Test
    func `invoke with timeout returns timeout error`() async {
        let request = BridgeInvokeRequest(id: "abc", command: "x", paramsJSON: nil)
        let response = await GatewayNodeSession.invokeWithTimeout(
            request: request,
            timeoutMs: 10,
            onInvoke: { _ in
                try? await Task.sleep(nanoseconds: 200_000_000) // 200ms
                return BridgeInvokeResponse(id: "abc", ok: true, payloadJSON: "{}", error: nil)
            })

        #expect(response.ok == false)
        #expect(response.error?.code == .unavailable)
        #expect(response.error?.message.contains("timed out") == true)
    }

    @Test
    func `invoke timeout cancels the in-flight operation`() async {
        let cancellation = InvokeCancellationFlag()
        let response = await GatewayNodeSession.invokeWithTimeout(
            request: BridgeInvokeRequest(id: "cancelled", command: "x", paramsJSON: nil),
            timeoutMs: 10,
            onInvoke: { request in
                await withTaskCancellationHandler {
                    try? await Task.sleep(for: .seconds(1))
                    return BridgeInvokeResponse(id: request.id, ok: true, payloadJSON: nil, error: nil)
                } onCancel: {
                    cancellation.markCancelled()
                }
            })

        for _ in 0..<50 where !cancellation.isCancelled() {
            try? await Task.sleep(for: .milliseconds(1))
        }
        #expect(response.ok == false)
        #expect(cancellation.isCancelled())
    }

    @Test
    func `positive invoke timeout admits work from a pre cancelled caller`() async {
        let entry = AsyncGate()
        let task = Task {
            await entry.wait()
            return await GatewayNodeSession.invokeWithTimeout(
                request: BridgeInvokeRequest(id: "isolated", command: "x", paramsJSON: nil),
                timeoutMs: 2000,
                onInvoke: { _ in
                    BridgeInvokeResponse(
                        id: "isolated-response",
                        ok: true,
                        payloadJSON: #"{"settled":true}"#)
                })
        }

        task.cancel()
        await entry.release()
        let response = await task.value

        #expect(response.id == "isolated-response")
        #expect(response.payloadJSON == #"{"settled":true}"#)
    }

    @Test
    func `invoke with timeout zero disables timeout`() async {
        let request = BridgeInvokeRequest(id: "1", command: "x", paramsJSON: nil)
        let response = await GatewayNodeSession.invokeWithTimeout(
            request: request,
            timeoutMs: 0,
            onInvoke: { req in
                try? await Task.sleep(nanoseconds: 5_000_000)
                return BridgeInvokeResponse(id: req.id, ok: true, payloadJSON: nil, error: nil)
            })

        #expect(response.ok == true)
        #expect(response.error == nil)
    }

    @Test
    func `invoke timeout clamps hostile integer without trapping`() async {
        let response = await GatewayNodeSession.invokeWithTimeout(
            request: BridgeInvokeRequest(id: "large-timeout", command: "computer.act", paramsJSON: nil),
            timeoutMs: .max,
            onInvoke: { request in
                try? await Task.sleep(nanoseconds: 1_000_000)
                return BridgeInvokeResponse(id: request.id, ok: true, payloadJSON: nil, error: nil)
            })

        #expect(response.ok == true)
    }

    @Test
    func `gateway request timeout zero disables the client deadline`() {
        #expect(GatewayChannelActor.resolveRequestTimeoutMs(0, defaultMs: 15000) == nil)
        #expect(GatewayChannelActor.resolveRequestTimeoutMs(nil, defaultMs: 15000) == 15000)
        #expect(GatewayChannelActor.resolveRequestTimeoutMs(30000, defaultMs: 15000) == 30000)
    }

    @Test
    func `a snapshot subscriber learns about events lost while loading`() async {
        let gateway = GatewayNodeSession()
        let subscription = await gateway.makeServerEventSubscription(bufferingNewest: 1, signalsBufferGaps: true)
        defer { subscription.cancel() }
        for sequence in 1...3 {
            await gateway._test_broadcastServerEvent(
                EventFrame(type: "event", event: "sessions.changed", seq: sequence))
        }
        var iterator = subscription.events.makeAsyncIterator()
        #expect(await iterator.next()?.event == "seqGap")
        await gateway._test_broadcastServerEvent(EventFrame(type: "event", event: "sessions.changed", seq: 4))
        #expect(await iterator.next()?.seq == 4)
    }

    @Test
    func `server event overflow counts only admitted drops until cancellation`() async {
        let gateway = GatewayNodeSession()
        let subscription = await gateway.makeServerEventSubscription(
            bufferingNewest: 1,
            matching: { $0.event == "target" })
        let fast = await gateway.makeServerEventSubscription(bufferingNewest: 1)
        defer {
            subscription.cancel()
            fast.cancel()
        }
        var fastIterator = fast.events.makeAsyncIterator()
        for sequence in 1...8 {
            let counts = await gateway._test_broadcastServerEvent(
                EventFrame(type: "event", event: "target", seq: sequence))
            #expect(counts == [0, sequence - 1])
            #expect(await fastIterator.next()?.seq == sequence)
            let afterNoise = await gateway._test_broadcastServerEvent(EventFrame(type: "event", event: "noise"))
            #expect(afterNoise == counts)
            #expect(await fastIterator.next()?.event == "noise")
        }

        subscription.cancel()
        // Exercise .terminated as well as the scheduled onTermination cleanup.
        // Either path must discard the old counter without recording another drop.
        let afterCancel = await gateway._test_broadcastServerEvent(
            EventFrame(type: "event", event: "target", seq: 9))
        #expect(afterCancel == [0])
        #expect(await fastIterator.next()?.seq == 9)
        var iterator = subscription.events.makeAsyncIterator()
        #expect(await iterator.next()?.seq == 8)
        #expect(await iterator.next() == nil)

        let replacement = await gateway.makeServerEventSubscription(bufferingNewest: 1)
        defer { replacement.cancel() }
        let afterReplacement = await gateway._test_broadcastServerEvent(
            EventFrame(type: "event", event: "target", seq: 10))
        #expect(afterReplacement == [0, 0])
        #expect(await fastIterator.next()?.seq == 10)
    }

    @Test
    func `main session key follows the current node snapshot route`() async throws {
        let session = FakeGatewayWebSocketSession(
            helloSessionDefaults: ["mainSessionKey": " agent:main:main "],
            helloDelayNanoseconds: 750_000_000)
        let gateway = GatewayNodeSession()
        let capturedMainSessionKey = StringCapture()
        let options = nodeConnectOptions(clientId: "openclaw-macos", clientDisplayName: "macOS Test")

        try await gateway.connectForTest(
            testURL("ws://example.invalid"),
            options: options,
            session: session,
            onConnected: {
                let route = await gateway.currentRoute()
                let key: String? = if let route {
                    await gateway.waitForCurrentMainSessionKey(ifCurrentRoute: route)
                } else {
                    nil
                }
                await capturedMainSessionKey.set(key)
            })

        let route = try #require(await gateway.currentRoute())
        #expect(await capturedMainSessionKey.get() == "agent:main:main")
        #expect(await gateway.waitForCurrentMainSessionKey(ifCurrentRoute: route) == "agent:main:main")

        await gateway.disconnect()
        #expect(await gateway.waitForCurrentMainSessionKey(ifCurrentRoute: route) == nil)
    }

    @Test
    func `control UI base path follows the current hello route`() async throws {
        let session = FakeGatewayWebSocketSession(helloControlUiBasePath: " /gateway ")
        let gateway = GatewayNodeSession()

        try await gateway.connectForTest(
            testURL("ws://example.invalid"),
            options: operatorConnectOptions(),
            session: session)

        let route = try #require(await gateway.currentRoute())
        #expect(await gateway.currentControlUiBasePath(ifCurrentRoute: route) == "/gateway")

        await gateway.disconnect()
        #expect(await gateway.currentControlUiBasePath(ifCurrentRoute: route) == nil)
    }

    @Test
    func `emits synthetic seq gap after reconnect snapshot`() async throws {
        let session = FakeGatewayWebSocketSession()
        let gateway = GatewayNodeSession()
        let options = operatorConnectOptions()

        let stream = await gateway.subscribeServerEvents(bufferingNewest: 32)
        let probe = SeqGapProbe()
        let listenTask = Task {
            for await evt in stream {
                if evt.event == "seqGap" {
                    await probe.mark()
                    return
                }
            }
        }

        try await gateway.connectForTest(testURL("ws://example.invalid"), options: options, session: session)

        let firstTask = try #require(session.latestTask())
        firstTask.emitReceiveFailure()

        await session.waitForTasks(count: 2)
        #expect(session.snapshotMakeCount() >= 2)
        await listenTask.value
        #expect(await probe.value())

        listenTask.cancel()
        await gateway.disconnect()
    }
}

struct GatewayNodeSessionDeadlineTests {
    @Test(arguments: [false, true])
    func `gateway handshake deadlines are transport timeouts`(waitingForChallenge: Bool) async throws {
        let session = FakeGatewayWebSocketSession(
            helloDelayNanoseconds: waitingForChallenge ? 0 : 60_000_000_000,
            challenge: (waitingForChallenge ? 60_000_000_000 : 0, "nonce-1"))
        let gateway = GatewayNodeSession()
        do {
            try await gateway.connectForTest(
                testURL("wss://gateway.example.invalid"),
                options: operatorConnectOptions(),
                session: session)
            Issue.record("A stalled handshake unexpectedly connected")
        } catch {
            let failure = error as NSError
            #expect(failure.domain == NSURLErrorDomain)
            #expect(failure.code == URLError.timedOut.rawValue)
        }
        await gateway.disconnect()
        #expect(session.latestTask()?.state != .running)
    }
}
