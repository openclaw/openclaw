import CryptoKit
import Foundation
import Testing
@testable import OpenClawKit

extension NSLock {
    fileprivate func withDeviceRetryLock<T>(_ body: () -> T) -> T {
        self.lock()
        defer { self.unlock() }
        return body()
    }
}

private final class ConnectAuthRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var auths: [[String: Any]] = []

    func append(from message: URLSessionWebSocketTask.Message) {
        guard let auth = Self.connectAuth(from: message) else { return }
        self.lock.withDeviceRetryLock {
            self.auths.append(auth)
        }
    }

    func auth(at index: Int) -> [String: Any]? {
        self.lock.withDeviceRetryLock {
            guard self.auths.indices.contains(index) else { return nil }
            return self.auths[index]
        }
    }

    private static func connectAuth(from message: URLSessionWebSocketTask.Message) -> [String: Any]? {
        let data: Data? = switch message {
        case let .data(raw):
            raw
        case let .string(text):
            Data(text.utf8)
        @unknown default:
            nil
        }
        guard let data,
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              json["type"] as? String == "req",
              json["method"] as? String == "connect",
              let params = json["params"] as? [String: Any],
              let auth = params["auth"] as? [String: Any]
        else {
            return nil
        }
        return auth
    }
}

private final class TrustedDeviceRetryGatewaySession: WebSocketSessioning, GatewayDeviceTokenRetryTrustProviding,
@unchecked Sendable {
    let allowsDeviceTokenRetryAuth: Bool

    private let lock = NSLock()
    private let recorder: ConnectAuthRecorder
    private let canRetryWithDeviceToken: Bool?
    private let recommendedNextStep: String?
    private var makeCount = 0

    init(
        recorder: ConnectAuthRecorder,
        allowsDeviceTokenRetryAuth: Bool,
        canRetryWithDeviceToken: Bool?,
        recommendedNextStep: String?)
    {
        self.recorder = recorder
        self.allowsDeviceTokenRetryAuth = allowsDeviceTokenRetryAuth
        self.canRetryWithDeviceToken = canRetryWithDeviceToken
        self.recommendedNextStep = recommendedNextStep
    }

    func makeWebSocketTask(url: URL) -> WebSocketTaskBox {
        self.makeWebSocketTask(request: URLRequest(url: url))
    }

    func makeWebSocketTask(request: URLRequest) -> WebSocketTaskBox {
        _ = request
        let attemptIndex = self.lock.withDeviceRetryLock { () -> Int in
            let current = self.makeCount
            self.makeCount += 1
            return current
        }
        let recorder = self.recorder
        let canRetryWithDeviceToken = self.canRetryWithDeviceToken
        let recommendedNextStep = self.recommendedNextStep
        let task = GatewayTestWebSocketTask(
            sendHook: { _, message, sendIndex in
                if sendIndex == 0 {
                    recorder.append(from: message)
                }
            },
            receiveHook: { task, receiveIndex in
                if receiveIndex == 0 {
                    return .data(GatewayWebSocketTestSupport.connectChallengeData())
                }
                let id = task.snapshotConnectRequestID() ?? "connect"
                if attemptIndex == 0 {
                    var details: [String: Any] = [
                        "code": GatewayConnectAuthDetailCode.authTokenMismatch.rawValue,
                        "authReason": "token_mismatch",
                    ]
                    if let canRetryWithDeviceToken { details["canRetryWithDeviceToken"] = canRetryWithDeviceToken }
                    if let recommendedNextStep { details["recommendedNextStep"] = recommendedNextStep }
                    return try .data(GatewayWebSocketTestSupport.errorResponseData(
                        id: id,
                        code: "INVALID_REQUEST",
                        message: "gateway auth rejected",
                        details: details))
                }
                return .data(GatewayWebSocketTestSupport.connectOkData(id: id))
            })
        return WebSocketTaskBox(task: task)
    }
}

enum DeviceTokenRetryTransportFailure: CaseIterable, Sendable {
    case connectSend
    case connectResponse
}

/// Rejects the rotated shared token, loses the socket during the first device-token retry,
/// and accepts only connects that present the stored device token.
private final class TransportLossDeviceRetryGatewaySession: WebSocketSessioning, @unchecked Sendable {
    private let lock = NSLock()
    private let recorder: ConnectAuthRecorder
    private let failure: DeviceTokenRetryTransportFailure
    private let storedDeviceToken: String
    let released = AsyncTestGate()
    private var makeCount = 0

    init(recorder: ConnectAuthRecorder, failure: DeviceTokenRetryTransportFailure, storedDeviceToken: String) {
        self.recorder = recorder
        self.failure = failure
        self.storedDeviceToken = storedDeviceToken
    }

    deinit { self.released.open() }

    func makeWebSocketTask(url: URL) -> WebSocketTaskBox {
        self.makeWebSocketTask(request: URLRequest(url: url))
    }

    func makeWebSocketTask(request: URLRequest) -> WebSocketTaskBox {
        _ = request
        let attemptIndex = self.lock.withDeviceRetryLock { () -> Int in
            let current = self.makeCount
            self.makeCount += 1
            return current
        }
        let recorder = self.recorder
        let failure = self.failure
        let storedDeviceToken = self.storedDeviceToken
        let task = GatewayTestWebSocketTask(
            sendHook: { _, message, sendIndex in
                guard sendIndex == 0 else { return }
                recorder.append(from: message)
                if attemptIndex == 1, failure == .connectSend {
                    throw URLError(.networkConnectionLost)
                }
            },
            receiveHook: { task, receiveIndex in
                if receiveIndex == 0 {
                    return .data(GatewayWebSocketTestSupport.connectChallengeData())
                }
                if attemptIndex == 1, failure == .connectResponse {
                    throw URLError(.networkConnectionLost)
                }
                let id = task.snapshotConnectRequestID() ?? "connect"
                if recorder.auth(at: attemptIndex)?["deviceToken"] as? String == storedDeviceToken {
                    return .data(GatewayWebSocketTestSupport.connectOkData(id: id))
                }
                return .data(GatewayWebSocketTestSupport.connectAuthFailureData(
                    id: id,
                    detailCode: GatewayConnectAuthDetailCode.authTokenMismatch.rawValue,
                    canRetryWithDeviceToken: attemptIndex < 3))
            })
        return WebSocketTaskBox(task: task)
    }
}

@Suite(.serialized)
struct GatewayChannelDeviceTokenRetryTests {
    @Test func `only the granting mismatch shortens device-token retry backoff`() throws {
        var backoff = GatewayConnectFailureBackoff()
        func expectDelay(_ delay: Duration, after error: any Error) throws {
            let before = ContinuousClock.now
            backoff.record(error: error, pendingDeviceTokenRetry: true, supportedProtocols: 4...4)
            let after = ContinuousClock.now
            let deadline = try #require(backoff.deadline)
            #expect(((before + delay)...(after + delay)).contains(deadline))
        }

        let mismatch = GatewayConnectAuthError(
            message: "gateway auth rejected",
            detailCode: GatewayConnectAuthDetailCode.authTokenMismatch.rawValue,
            canRetryWithDeviceToken: true)
        try expectDelay(.milliseconds(250), after: mismatch)
        try expectDelay(.milliseconds(1000), after: URLError(.networkConnectionLost))
    }

    @Test(.testWaitLimit, arguments: DeviceTokenRetryTransportFailure.allCases, [false, true])
    func `device-token retry after transport loss recovers with the stored token or pauses without it`(
        failure: DeviceTokenRetryTransportFailure,
        removeStoredToken: Bool) async throws
    {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let recorder = ConnectAuthRecorder()
        let released = try await DeviceIdentityStore.withStateDirectory(tempDir) {
            let deviceID = DeviceIdentityStore.loadOrCreate().deviceId
            let storedDeviceToken = "stored-device-token"
            _ = DeviceAuthStore.storeToken(
                deviceId: deviceID,
                role: "operator",
                token: storedDeviceToken)

            let recoveryFinished = AsyncTestGate()
            let session = TransportLossDeviceRetryGatewaySession(
                recorder: recorder,
                failure: failure,
                storedDeviceToken: storedDeviceToken)
            let channel = try GatewayChannelActor(
                url: #require(URL(string: "ws://127.0.0.1:18789")),
                token: "rotated-shared-token",
                session: WebSocketSessionBox(session: session),
                connectOptions: GatewayConnectOptions(
                    role: "operator",
                    scopes: ["operator.read"],
                    caps: [],
                    commands: [],
                    permissions: [:],
                    clientId: "openclaw-macos-test",
                    clientMode: "ui",
                    clientDisplayName: "macOS Test",
                    includeDeviceIdentity: true),
                disconnectHandler: { _, generation in
                    if removeStoredToken, generation == 2 {
                        DeviceAuthStore.clearToken(
                            deviceId: deviceID,
                            role: "operator",
                            observedToken: storedDeviceToken)
                    }
                },
                networkPathUpdates: nil)
            await channel._test_setConnectFailureBackoffWaitHandler {}
            await channel._test_setConnectRunFinishedHandler {
                if recorder.auth(at: 2) != nil { recoveryFinished.open() }
            }

            do {
                await #expect(throws: GatewayConnectAuthError.self) {
                    try await channel.connect()
                }
                try await recoveryFinished.wait("automatic recovery handshake")
                let connected = await channel.currentConnectionGeneration() != nil
                #expect(connected == !removeStoredToken)
                if connected { await channel.shutdown() }

                #expect(recorder.auth(at: 1)?["deviceToken"] as? String == storedDeviceToken)
                let recoveryAuth = try #require(recorder.auth(at: 2))
                #expect(recoveryAuth["token"] as? String == "rotated-shared-token")
                #expect(recoveryAuth["deviceToken"] as? String == (removeStoredToken ? nil : storedDeviceToken))
            } catch {
                await channel.shutdown()
                throw error
            }
            return session.released
        }
        try await released.wait("automatic reconnect loop to release the socket session")
        #expect(recorder.auth(at: 3) == nil)
    }

    @Test func `device-token-only auth binding changes after token rotation`() async throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        try await DeviceIdentityStore.withStateDirectory(tempDir) {
            let identity = DeviceIdentityStore.loadOrCreate()
            let key = SymmetricKey(size: .bits256)
            let url = try #require(URL(string: "ws://example.invalid"))
            let gatewayID = "device-token-binding-test"

            func connectBinding() async throws -> GatewayAuthBinding {
                let channel = GatewayChannelActor(
                    url: url,
                    token: nil,
                    authBindingKey: key,
                    session: WebSocketSessionBox(session: GatewayTestWebSocketSession(taskFactory: {
                        GatewayTestWebSocketTask()
                    })),
                    connectOptions: GatewayConnectOptions(
                        role: "operator",
                        scopes: GatewayChannelActor.defaultOperatorConnectScopes,
                        caps: [],
                        commands: [],
                        permissions: [:],
                        clientId: "openclaw-macos-test",
                        clientMode: "ui",
                        clientDisplayName: "OpenClaw Test",
                        deviceAuthGatewayID: gatewayID))
                try await channel.connect()
                let generation = try #require(await channel.currentConnectionGeneration())
                let binding = try #require(await channel.authBinding(
                    ifCurrentConnectionGeneration: generation))
                await channel.shutdown()
                return binding
            }

            let firstToken = "first-device-token"
            _ = DeviceAuthStore.storeToken(
                deviceId: identity.deviceId,
                role: "operator",
                token: firstToken,
                gatewayID: gatewayID)
            let first = try await connectBinding()

            let replacementToken = "replacement-device-token"
            _ = DeviceAuthStore.storeToken(
                deviceId: identity.deviceId,
                role: "operator",
                token: replacementToken,
                gatewayID: gatewayID)
            let replacement = try await connectBinding()

            let firstFingerprint = try #require(first.credentialFingerprint)
            let replacementFingerprint = try #require(replacement.credentialFingerprint)
            #expect(first.source == .deviceToken)
            #expect(replacement.source == .deviceToken)
            #expect(firstFingerprint != replacementFingerprint)
            #expect(!firstFingerprint.contains(firstToken))
            #expect(!replacementFingerprint.contains(replacementToken))
        }
    }

    @Test(arguments: [
        (Optional(true), Optional("retry_with_device_token")),
        (false, "update_auth_credentials"),
        (false, "retry_with_device_token"),
        (nil, nil),
        (nil, "retry_with_device_token"),
    ])
    func `remote pinned TLS requires explicit device-token retry permission`(
        canRetryWithDeviceToken: Bool?,
        recommendedNextStep: String?) async throws
    {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        try await DeviceIdentityStore.withStateDirectory(tempDir) {
            let identity = DeviceIdentityStore.loadOrCreate()
            _ = DeviceAuthStore.storeToken(
                deviceId: identity.deviceId,
                role: "operator",
                token: "stored-device-token")

            let recorder = ConnectAuthRecorder()
            let session = TrustedDeviceRetryGatewaySession(
                recorder: recorder,
                allowsDeviceTokenRetryAuth: true,
                canRetryWithDeviceToken: canRetryWithDeviceToken,
                recommendedNextStep: recommendedNextStep)
            let options = GatewayConnectOptions(
                role: "operator",
                scopes: ["operator.read"],
                caps: [],
                commands: [],
                permissions: [:],
                clientId: "openclaw-ios-test",
                clientMode: "ui",
                clientDisplayName: "iOS Test",
                includeDeviceIdentity: true)
            let channel = try GatewayChannelActor(
                url: #require(URL(string: "wss://gateway.example.com")),
                token: "stale-shared-token",
                session: WebSocketSessionBox(session: session),
                connectOptions: options)

            await channel._test_setConnectFailureBackoffWaitHandler {}
            do {
                do {
                    try await channel.connect()
                    Issue.record("expected stale shared-token connect to fail before device-token retry")
                } catch let error as GatewayConnectAuthError {
                    #expect(error.detail == .authTokenMismatch)
                    #expect(error.canRetryWithDeviceToken == (canRetryWithDeviceToken == true))
                    #expect(error.isNonRecoverable == (canRetryWithDeviceToken != true))
                }

                try await channel.connect()

                let firstAuth = try #require(recorder.auth(at: 0))
                #expect(firstAuth["token"] as? String == "stale-shared-token")
                #expect(firstAuth["deviceToken"] == nil)

                let retryAuth = try #require(recorder.auth(at: 1))
                #expect(retryAuth["token"] as? String == "stale-shared-token")
                #expect(retryAuth["deviceToken"] as? String ==
                    (canRetryWithDeviceToken == true ? "stored-device-token" : nil))
            } catch {
                await channel.shutdown()
                throw error
            }
            await channel.shutdown()
        }
    }

    @Test(arguments: [
        (GatewayConnectAuthDetailCode.authTokenMismatch, true),
        (GatewayConnectAuthDetailCode.authTokenMismatch, false),
        (GatewayConnectAuthDetailCode.authDeviceTokenMismatch, false),
    ])
    func `rejected stored device token is cleared when it was the only credential`(
        detailCode: GatewayConnectAuthDetailCode,
        canRetryWithDeviceToken: Bool) async throws
    {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        try await DeviceIdentityStore.withStateDirectory(tempDir) {
            let identity = DeviceIdentityStore.loadOrCreate()
            let gatewayID = "revoked-device-token-test"
            _ = DeviceAuthStore.storeToken(
                deviceId: identity.deviceId,
                role: "operator",
                token: "revoked-device-token",
                gatewayID: gatewayID)

            // A revoked device (or reset gateway state) rejects every connect that presents the old token.
            let recorder = ConnectAuthRecorder()
            let session = GatewayTestWebSocketSession(taskFactory: {
                GatewayTestWebSocketTask(
                    sendHook: { _, message, sendIndex in
                        if sendIndex == 0 { recorder.append(from: message) }
                    },
                    receiveHook: { task, receiveIndex in
                        if receiveIndex == 0 {
                            return .data(GatewayWebSocketTestSupport.connectChallengeData())
                        }
                        return .data(GatewayWebSocketTestSupport.connectAuthFailureData(
                            id: task.snapshotConnectRequestID() ?? "connect",
                            detailCode: detailCode.rawValue,
                            canRetryWithDeviceToken: canRetryWithDeviceToken))
                    })
            })
            let channel = try GatewayChannelActor(
                url: #require(URL(string: "ws://example.invalid")),
                token: nil,
                session: WebSocketSessionBox(session: session),
                connectOptions: GatewayConnectOptions(
                    role: "operator",
                    scopes: ["operator.read"],
                    caps: [],
                    commands: [],
                    permissions: [:],
                    clientId: "openclaw-ios-test",
                    clientMode: "ui",
                    clientDisplayName: "iOS Test",
                    includeDeviceIdentity: true,
                    deviceAuthGatewayID: gatewayID))
            await channel._test_setConnectFailureBackoffWaitHandler {}

            do {
                try await channel.connect()
                Issue.record("expected the revoked stored device token to be rejected")
            } catch let error as GatewayConnectAuthError {
                #expect(error.detail == detailCode)
            }
            #expect(DeviceAuthStore.loadToken(
                deviceId: identity.deviceId,
                role: "operator",
                gatewayID: gatewayID) == nil)

            // The next attempt, also one started by a request, no longer resends the rejected token.
            #expect(await !channel.rejectedCredentialsAreFinal)
            _ = try? await channel.request(method: "health", params: nil, timeoutMs: 1000)
            let firstAuth = try #require(recorder.auth(at: 0))
            #expect(firstAuth["token"] as? String == "revoked-device-token")
            #expect(session.snapshotMakeCount() >= 2)
            #expect(recorder.auth(at: 1)?["token"] == nil)
            await channel.shutdown()
        }
    }

    @Test func `explicit token mismatch without a stored device token pauses reconnect`() async throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        try await DeviceIdentityStore.withStateDirectory(tempDir) {
            // A new route has no device token yet, but the gateway still offers the device-token retry.
            let recorder = ConnectAuthRecorder()
            let session = GatewayTestWebSocketSession(taskFactory: {
                GatewayTestWebSocketTask(
                    sendHook: { _, message, sendIndex in
                        if sendIndex == 0 { recorder.append(from: message) }
                    },
                    receiveHook: { task, receiveIndex in
                        if receiveIndex == 0 {
                            return .data(GatewayWebSocketTestSupport.connectChallengeData())
                        }
                        return .data(GatewayWebSocketTestSupport.connectAuthFailureData(
                            id: task.snapshotConnectRequestID() ?? "connect",
                            detailCode: GatewayConnectAuthDetailCode.authTokenMismatch.rawValue,
                            canRetryWithDeviceToken: true,
                            recommendedNextStep: "retry_with_device_token"))
                    })
            })
            let channel = try GatewayChannelActor(
                url: #require(URL(string: "ws://127.0.0.1:18789")),
                token: "wrong-shared-token",
                session: WebSocketSessionBox(session: session),
                connectOptions: GatewayConnectOptions(
                    role: "operator",
                    scopes: ["operator.read"],
                    caps: [],
                    commands: [],
                    permissions: [:],
                    clientId: "openclaw-macos-test",
                    clientMode: "ui",
                    clientDisplayName: "macOS Test",
                    includeDeviceIdentity: true))
            await channel._test_setConnectFailureBackoffWaitHandler {}

            do {
                try await channel.connect()
                Issue.record("expected the wrong shared token to be rejected")
            } catch let error as GatewayConnectAuthError {
                // No device token can be retried, so the rejection is final for these credentials.
                #expect(error.detail == .authTokenMismatch)
                #expect(!error.canRetryWithDeviceToken)
                #expect(error.isNonRecoverable)
                let problem = GatewayConnectionProblemMapper.map(error: error)
                #expect(problem?.pauseReconnect == true)
                #expect(problem?.actionLabel == "Update gateway token")
            }
            let auth = try #require(recorder.auth(at: 0))
            #expect(auth["token"] as? String == "wrong-shared-token")
            #expect(auth["deviceToken"] == nil)
            await channel.shutdown()
        }
    }

    @Test func `requests do not resend a token rejected after the device-token fallback`() async throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        try await DeviceIdentityStore.withStateDirectory(tempDir) {
            let identity = DeviceIdentityStore.loadOrCreate()
            _ = DeviceAuthStore.storeToken(
                deviceId: identity.deviceId,
                role: "operator",
                token: "stored-device-token")
            // The gateway rejects the shared token and the stored device token alike.
            let recorder = ConnectAuthRecorder()
            let session = GatewayTestWebSocketSession(taskFactory: {
                GatewayTestWebSocketTask(
                    sendHook: { _, message, sendIndex in
                        if sendIndex == 0 { recorder.append(from: message) }
                    },
                    receiveHook: { task, receiveIndex in
                        if receiveIndex == 0 {
                            return .data(GatewayWebSocketTestSupport.connectChallengeData())
                        }
                        return .data(GatewayWebSocketTestSupport.connectAuthFailureData(
                            id: task.snapshotConnectRequestID() ?? "connect",
                            detailCode: GatewayConnectAuthDetailCode.authTokenMismatch.rawValue,
                            canRetryWithDeviceToken: true,
                            recommendedNextStep: "retry_with_device_token"))
                    })
            })
            let channel = try GatewayChannelActor(
                url: #require(URL(string: "ws://127.0.0.1:18789")),
                token: "wrong-shared-token",
                session: WebSocketSessionBox(session: session),
                connectOptions: GatewayConnectOptions(
                    role: "operator",
                    scopes: ["operator.read"],
                    caps: [],
                    commands: [],
                    permissions: [:],
                    clientId: "openclaw-macos-test",
                    clientMode: "ui",
                    clientDisplayName: "macOS Test",
                    includeDeviceIdentity: true))
            await channel._test_setConnectFailureBackoffWaitHandler {}
            let (connectRuns, connectRunFinished) = AsyncStream<Void>.makeStream()
            await channel._test_setConnectRunFinishedHandler { connectRunFinished.yield() }

            // The trusted loopback route keeps its one device-token fallback attempt.
            _ = try? await channel.connect()
            var runs = connectRuns.makeAsyncIterator()
            _ = await runs.next()
            _ = await runs.next()
            #expect(session.snapshotMakeCount() == 2)
            #expect(recorder.auth(at: 0)?["deviceToken"] == nil)
            #expect(recorder.auth(at: 1)?["deviceToken"] as? String == "stored-device-token")
            #expect(await channel.rejectedCredentialsAreFinal)

            // Health checks, config reads and caller retries all arrive as requests.
            for method in ["health", "config.get", "health"] {
                do {
                    _ = try await channel.request(method: method, params: nil, timeoutMs: 1000)
                    Issue.record("expected \(method) to report the rejected token")
                } catch let error as GatewayConnectAuthError {
                    #expect(error.detail == .authTokenMismatch)
                    #expect(error.isNonRecoverable)
                }
            }
            #expect(session.snapshotMakeCount() == 2)
            await channel.shutdown()
        }
    }
}
