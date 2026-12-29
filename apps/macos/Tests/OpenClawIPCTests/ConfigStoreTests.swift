import Foundation
import OpenClawChatUI
import OpenClawKit
import Synchronization
import Testing
@testable import OpenClaw

@Suite(.serialized)
@MainActor
struct ConfigStoreTests {
    @Test func `load uses remote in remote mode`() async {
        var localHit = false
        var remoteHit = false
        let result = await self.withOverrides(mode: .remote, .init(
            loadLocal: { localHit = true
                return ["local": true]
            },
            loadRemote: { remoteHit = true
                return ["remote": true]
            })) {
                await ConfigStore.load()
            }
        #expect(remoteHit)
        #expect(!localHit)
        #expect(result.root["remote"] as? Bool == true)
    }

    @Test func `load uses local in local mode`() async {
        var localHit = false
        var remoteHit = false
        let result = await self.withOverrides(mode: .local, .init(
            loadLocal: { localHit = true
                return ["local": true]
            },
            loadRemote: { remoteHit = true
                return ["remote": true]
            })) {
                await ConfigStore.load()
            }
        #expect(localHit)
        #expect(!remoteHit)
        #expect(result.root["local"] as? Bool == true)
    }

    @Test func `save routes to remote in remote mode`() async throws {
        var localHit = false
        var remoteHit = false
        let notificationCenter = NotificationCenter()
        let changeCount = NotificationCount()
        let observer = notificationCenter.addObserver(
            forName: .openclawConfigDidChange,
            object: nil,
            queue: nil)
        { note in changeCount.record(note) }
        defer { notificationCenter.removeObserver(observer) }

        try await self.withOverrides(mode: .remote, .init(
            saveLocal: { _ in localHit = true },
            loadRemote: { [:] },
            saveRemote: { _ in
                remoteHit = true
                // Reproduce a concurrent AppState-style publisher overlapping this save.
                await Task.detached {
                    NotificationCenter.default.post(name: .openclawConfigDidChange, object: nil)
                }.value
            },
            notificationCenter: notificationCenter))
        {
            try await self.saveLoadedDocument(["remote": true])
        }

        #expect(remoteHit)
        #expect(!localHit)
        #expect(changeCount.value == 1)
        #expect(changeCount.allSendersWereNil)
    }

    @Test func `save routes to local in local mode`() async throws {
        var localHit = false
        var remoteHit = false
        try await self.withOverrides(mode: .local, .init(
            loadLocal: { [:] },
            saveLocal: { _ in localHit = true },
            saveRemote: { _ in remoteHit = true }))
        {
            try await self.saveLoadedDocument(["local": true])
        }
        #expect(localHit)
        #expect(!remoteHit)
    }

    @Test func `failed save does not announce config change`() async {
        let failure = NSError(domain: "ConfigStoreTests", code: 1)
        let notificationCenter = NotificationCenter()
        let changeCount = NotificationCount()
        let observer = notificationCenter.addObserver(
            forName: .openclawConfigDidChange,
            object: nil,
            queue: nil)
        { note in changeCount.record(note) }
        defer { notificationCenter.removeObserver(observer) }

        await self.withOverrides(mode: .remote, .init(
            loadRemote: { [:] },
            saveRemote: { _ in
                // Concurrent same-name traffic must not look like a ConfigStore announcement.
                await Task.detached {
                    NotificationCenter.default.post(name: .openclawConfigDidChange, object: nil)
                }.value
                throw failure
            },
            notificationCenter: notificationCenter))
        {
            do {
                try await self.saveLoadedDocument(["remote": true])
                Issue.record("Expected save to fail")
            } catch {
                #expect(error as NSError == failure)
            }
        }

        #expect(changeCount.value == 0)
    }

    @Test func `local save does not fall back to direct write after stale gateway rejection`() async throws {
        let stateDir = FileManager().temporaryDirectory
            .appendingPathComponent("openclaw-state-\(UUID().uuidString)", isDirectory: true)
        let configPath = stateDir.appendingPathComponent("openclaw.json")
        defer { try? FileManager().removeItem(at: stateDir) }

        let failure = NSError(domain: "Gateway", code: 0, userInfo: [
            NSLocalizedDescriptionKey: "config changed since last load; re-run config.get and retry",
        ])
        try await self.withOverrides(mode: .local, .init(
            loadLocal: { OpenClawConfigFile.loadDict() },
            saveGateway: { _ in throw failure }), env: [
            "OPENCLAW_STATE_DIR": stateDir.path,
            "OPENCLAW_CONFIG_PATH": configPath.path,
        ]) {
            OpenClawConfigFile.saveDict([
                "gateway": [
                    "mode": "local",
                    "auth": [
                        "mode": "token",
                        "token": "test-token", // pragma: allowlist secret
                    ],
                ],
            ])
            let before = try String(contentsOf: configPath, encoding: .utf8)
            var didThrow = false
            do {
                try await self.saveLoadedDocument(["browser": ["enabled": false]])
            } catch {
                didThrow = true
                #expect(error as NSError == failure)
            }

            #expect(didThrow)
            let after = try String(contentsOf: configPath, encoding: .utf8)
            #expect(after == before)
        }
    }

    @Test func `gateway save timeout does not write redacted secrets to the config file`() async throws {
        let stateDir = FileManager().temporaryDirectory
            .appendingPathComponent("openclaw-state-\(UUID().uuidString)", isDirectory: true)
        let configPath = stateDir.appendingPathComponent("openclaw.json")
        defer { try? FileManager().removeItem(at: stateDir) }

        let redacted = "__OPENCLAW_REDACTED__"
        let timeout = NSError(domain: "Gateway", code: 5, userInfo: [
            NSLocalizedDescriptionKey: "gateway request timed out after 10000ms",
        ])
        try await self.withOverrides(mode: .local, .init(
            // The shape config.get returns: secrets replaced by the redaction sentinel.
            loadLocal: { [
                "gateway": ["mode": "local", "auth": ["mode": "token", "token": redacted]],
                "channels": ["telegram": ["botToken": redacted]],
                "browser": ["enabled": true],
            ] },
            saveGateway: { _ in throw timeout }), env: [
            "OPENCLAW_STATE_DIR": stateDir.path,
            "OPENCLAW_CONFIG_PATH": configPath.path,
        ]) {
            OpenClawConfigFile.saveDict([
                "gateway": [
                    "mode": "local",
                    "auth": ["mode": "token", "token": "test-gateway-token"], // pragma: allowlist secret
                ],
                "channels": ["telegram": ["botToken": "test-bot-token"]], // pragma: allowlist secret
                "browser": ["enabled": true],
            ])
            let before = try String(contentsOf: configPath, encoding: .utf8)
            var document = await ConfigStore.load()
            document.root["browser"] = ["enabled": false]
            var didThrow = false
            do {
                // Tailscale saves allow Gateway auth mutation; the file must stay intact either way.
                try await ConfigStore.save(document, allowGatewayAuthMutation: true)
            } catch {
                didThrow = true
                #expect(error as NSError == timeout)
            }

            #expect(didThrow)
            let after = try String(contentsOf: configPath, encoding: .utf8)
            #expect(after == before)
        }
    }

    @Test(arguments: ["INVALID_REQUEST", "FORBIDDEN", "UNAVAILABLE"])
    func `gateway load refusal never becomes a local edit`(code: String) async throws {
        let failure = GatewayResponseError(
            method: "config.get", code: code, message: "Request declined", details: nil)
        let gateway = GatewayConnection(testEndpointProvider: { throw failure })
        try await self.withOverrides(mode: .local, .init()) {
            let document = await ConfigStore.load(gateway: gateway)
            #expect(document.root.isEmpty)
            do {
                try await ConfigStore.save(document)
                Issue.record("Expected load refusal to prevent saving")
            } catch {
                #expect((error as? GatewayResponseError)?.code == code)
            }
        }
    }

    @Test(arguments: [
        ("ConfigStoreTests", 1), ("ConfigStoreTests", 8), ("GatewayEndpoint", 1),
        (NSPOSIXErrorDomain, Int(POSIXErrorCode.EACCES.rawValue)),
    ])
    func `unknown load failure cannot authorize local editing`(domain: String, code: Int) async throws {
        let failure = NSError(domain: domain, code: code, userInfo: [
            NSLocalizedDescriptionKey: "Request declined",
        ])
        let gateway = GatewayConnection(testEndpointProvider: { throw failure })
        try await self.withOverrides(mode: .local, .init()) {
            let document = await ConfigStore.load(gateway: gateway)
            do {
                try await ConfigStore.save(document)
                Issue.record("Expected unknown failure to prevent saving")
            } catch {
                #expect(error as NSError == failure)
            }
        }
    }

    @Test func `offline transport still loads the local document regardless of wording`() async {
        let gateway = GatewayConnection(testEndpointProvider: {
            throw NSError(domain: NSURLErrorDomain, code: URLError.cannotConnectToHost.rawValue, userInfo: [
                NSLocalizedDescriptionKey: "auth service offline",
            ])
        })
        await self.withOverrides(mode: .local, .init()) {
            OpenClawConfigFile.saveDict(["browser": ["enabled": false]])
            let document = await ConfigStore.load(gateway: gateway)
            #expect((document.root["browser"] as? [String: Any])?["enabled"] as? Bool == false)
        }
    }

    @Test(arguments: [AppState.ConnectionMode.local, .remote], [false, true])
    func `socket loss after health preserves only same route local editing`(
        mode: AppState.ConnectionMode, replaceRoute: Bool) async throws
    {
        let healthAnswered = Mutex(false)
        let methods = Mutex<[String]>([])
        let disconnectReceipt = Mutex<Task<Void, Never>?>(nil)
        let session = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { socket, message, _ in
                guard let method = GatewayWebSocketTestSupport.requestMethod(from: message),
                      method == "health" || method == "config.get" else { return }
                methods.withLock { $0.append(method) }
                guard method == "health",
                      let id = GatewayWebSocketTestSupport.requestID(from: message) else { return }
                healthAnswered.withLock { $0 = true }
                socket.emitReceiveSuccess(.data(Data(
                    #"{"type":"res","id":"\#(id)","ok":true,"payload":{}}"#.utf8)))
                socket.emitReceiveFailure(NSError(
                    domain: NSPOSIXErrorDomain,
                    code: Int(POSIXErrorCode.ECONNRESET.rawValue)))
            }, receiveHook: { socket, index in
                if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                return .data(GatewayWebSocketTestSupport
                    .connectOkData(id: socket.snapshotConnectRequestID() ?? "connect"))
            })
        })
        let gateway = GatewayConnection(configProvider: {
            let answered = healthAnswered.withLock { $0 }
            if answered, let receipt = disconnectReceipt.withLock({ $0 }) { await receipt.value }
            return (
                url: URL(string: "ws://127.0.0.1:1")!,
                token: answered && replaceRoute ? "replacement-route" : nil,
                password: nil)
        }, sessionBox: WebSocketSessionBox(session: session))
        let receipt = Task {
            for await delivery in await gateway.subscribe() {
                if case .disconnected = delivery.event { return }
            }
        }
        disconnectReceipt.withLock { $0 = receipt }
        await gateway._test_waitForSubscriber()
        do {
            try await self.withOverrides(mode: mode, .init()) {
                OpenClawConfigFile.saveDict(["browser": ["enabled": false]])
                var document = await ConfigStore.load(gateway: gateway)
                #expect(methods.withLock { $0 } == ["health"])
                if mode == .local, !replaceRoute {
                    #expect((document.root["browser"] as? [String: Any])?["enabled"] as? Bool == false)
                    document.root["browser"] = ["enabled": true]
                    try await ConfigStore.save(document)
                    #expect((OpenClawConfigFile.loadDict()["browser"] as? [String: Any])?["enabled"] as? Bool == true)
                } else {
                    do {
                        try await ConfigStore.save(document)
                        Issue.record("Expected remote or changed-route load failure to prevent saving")
                    } catch {
                        if replaceRoute {
                            #expect(error is OpenClawChatTransportSendError)
                        } else {
                            #expect((error as NSError).domain == NSPOSIXErrorDomain)
                            #expect((error as NSError).code == Int(POSIXErrorCode.ECONNRESET.rawValue))
                        }
                    }
                    #expect((OpenClawConfigFile.loadDict()["browser"] as? [String: Any])?["enabled"] as? Bool == false)
                }
            }
            receipt.cancel()
            await gateway.shutdown()
        } catch {
            receipt.cancel()
            await gateway.shutdown()
            throw error
        }
    }

    @Test(arguments: [AppState.ConnectionMode.local, .remote])
    func `event gap interrupts the load owned read after health succeeds`(mode: AppState.ConnectionMode) async throws {
        let methods = Mutex<[String]>([])
        let session = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { socket, message, _ in
                guard let method = GatewayWebSocketTestSupport.requestMethod(from: message),
                      method == "health" || method == "config.get" else { return }
                methods.withLock { $0.append(method) }
                if method == "health" {
                    guard let id = GatewayWebSocketTestSupport.requestID(from: message) else {
                        Issue.record("Expected health request ID")
                        return
                    }
                    socket.emitReceiveSuccess(.data(Data(
                        #"{"type":"res","id":"\#(id)","ok":true,"payload":{}}"#.utf8)))
                    return
                }
                socket.emitReceiveSuccess(.data(Data(#"{"type":"event","event":"tick","seq":1,"payload":{}}"#.utf8)))
                socket.emitReceiveSuccess(.data(Data(#"{"type":"event","event":"tick","seq":3,"payload":{}}"#.utf8)))
            }, receiveHook: { socket, index in
                if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                return .data(GatewayWebSocketTestSupport
                    .connectOkData(id: socket.snapshotConnectRequestID() ?? "connect"))
            })
        })
        let gateway = GatewayConnection(
            configProvider: { (url: URL(string: "ws://127.0.0.1:1")!, token: nil, password: nil) },
            sessionBox: WebSocketSessionBox(session: session))
        do {
            try await self.withOverrides(mode: mode, .init()) {
                OpenClawConfigFile.saveDict(["browser": ["enabled": false]])
                let route = try await gateway.captureRequiredRoute()
                var document = await ConfigStore.load(gateway: gateway)
                #expect(methods.withLock { $0 } == ["health", "config.get"])
                #expect(await gateway.isCurrentRoute(route))
                if mode == .remote {
                    do {
                        try await ConfigStore.save(document)
                        Issue.record("Expected the load-owned event gap to prevent remote saving")
                    } catch {
                        #expect((error as NSError).domain == "Gateway")
                        #expect((error as NSError).code == 8)
                    }
                } else {
                    #expect((document.root["browser"] as? [String: Any])?["enabled"] as? Bool == false)
                    document.root["browser"] = ["enabled": true]
                    try await ConfigStore.save(document)
                    #expect((OpenClawConfigFile.loadDict()["browser"] as? [String: Any])?["enabled"] as? Bool == true)
                }
                #expect(methods.withLock { $0 } == ["health", "config.get"])
            }
            await gateway.shutdown()
        } catch {
            await gateway.shutdown()
            throw error
        }
    }

    @Test(arguments: [POSIXErrorCode.ECONNRESET, POSIXErrorCode.ENOTCONN])
    func `POSIX socket loss permits offline editing`(code: POSIXErrorCode) async throws {
        let gateway = GatewayConnection(testEndpointProvider: {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(code.rawValue))
        })
        try await self.withOverrides(mode: .local, .init()) {
            OpenClawConfigFile.saveDict(["browser": ["enabled": false]])
            var document = await ConfigStore.load(gateway: gateway)
            #expect((document.root["browser"] as? [String: Any])?["enabled"] as? Bool == false)
            document.root["browser"] = ["enabled": true]
            try await ConfigStore.save(document)
            #expect((OpenClawConfigFile.loadDict()["browser"] as? [String: Any])?["enabled"] as? Bool == true)
        }
    }

    @Test func `unresolved local endpoint permits offline editing`() async throws {
        let gateway = GatewayConnection(testEndpointProvider: {
            try GatewayEndpointStore.localEndpoint(hostingBesideRemotePrimary: false, root: [
                "gateway": ["bind": "custom", "customBindHost": "not-an-ip"],
            ])
        })
        try await self.withOverrides(mode: .local, .init()) {
            OpenClawConfigFile.saveDict(["browser": ["enabled": false]])
            var document = await ConfigStore.load(gateway: gateway)
            #expect((document.root["browser"] as? [String: Any])?["enabled"] as? Bool == false)
            document.root["browser"] = ["enabled": true]
            try await ConfigStore.save(document)
            #expect((OpenClawConfigFile.loadDict()["browser"] as? [String: Any])?["enabled"] as? Bool == true)
        }
    }

    private func saveLoadedDocument(_ root: [String: Any]) async throws {
        var document = await ConfigStore.load()
        document.root = root
        try await ConfigStore.save(document)
    }

    private func withOverrides<T>(
        mode: AppState.ConnectionMode,
        _ overrides: ConfigStore.Overrides,
        env: [String: String?] = [:],
        _ body: () async throws -> T) async rethrows -> T
    {
        // Document origins still use the process-wide connection mode and config path.
        try await TestIsolation.withIsolatedState(env: env) {
            let state = AppStateStore.shared
            let previousMode = state.connectionMode
            state.connectionMode = mode
            defer { state.connectionMode = previousMode }
            return try await ConfigStore.$scopedOverrides.withValue(overrides) { try await body() }
        }
    }
}

private final class NotificationCount: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    private var sawNonNilSender = false

    var value: Int {
        self.lock.withLock { self.count }
    }

    var allSendersWereNil: Bool {
        self.lock.withLock { !self.sawNonNilSender }
    }

    func record(_ notification: Notification) {
        self.lock.withLock {
            self.count += 1
            self.sawNonNilSender = self.sawNonNilSender || notification.object != nil
        }
    }
}
