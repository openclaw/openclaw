import ConcurrencyExtras
import Foundation
import Testing
@testable import OpenClaw
@testable import OpenClawKit

@Suite(.testWaitLimit)
@MainActor
struct MacOpenClawIDOwnerToolsConnectionTests {
    private func device() throws -> MacOpenClawIDDevice {
        try MacOpenClawIDDevice(
            hostname: "studio.example.test",
            clawID: "studio",
            discoveryOrigin: #require(URL(string: "https://discovery.example.test")),
            deviceEnrollmentID: UUID(),
            nodeEnrollmentID: nil,
            approvedWith: .recoveryV2)
    }

    @Test(arguments: [false, true])
    func `settings uses one operator stream on the admitted tunnel and cannot replay after loss`(
        loseSocket: Bool) async throws
    {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let wire = OwnerToolsWire(loseSocket: loseSocket)
        let tunnel = try OpenClawIDNodeTunnel(
            endpoint: wire,
            relayURL: #require(URL(string: "https://relay.example.test/")),
            clock: .init(),
            requiresProof: true)
        {
            .init(serverKey: "server", admission: { _ in await wire.admit() })
        }
        defer { Task { await tunnel.shutdown() } }
        if !loseSocket { try await tunnel.authenticate() }
        let url = try #require(URL(string: "wss://studio.example.test/"))
        let endpoint = GatewayConnection.EndpointSnapshot(
            config: (url, nil, nil), routeAuthority: 7, revision: 9, openClawIDTransport: .browser(tunnel))
        try await DeviceIdentityStore.withStateDirectory(directory) {
            let identity = DeviceIdentityStore.loadOrCreate(profile: .primary)
            try #require(DeviceAuthStore.storeTokenPersisted(
                deviceId: identity.deviceId, role: "operator", token: "unrelated-fixture-token"))
            let current = LockIsolated(true)
            try await MacOpenClawIDOwnerToolsConnection.withConnection(
                endpoint: endpoint,
                device: self.device(),
                checkRoute: { generation, routeTunnel in
                    #expect(generation == 7)
                    #expect(routeTunnel === tunnel)
                    guard current.value else { throw CancellationError() }
                },
                perform: { connection in
                    let method = "openclawId.membership"
                    await #expect(throws: OpenClawIDNodeEnrollmentError.notAdmitted) {
                        try await connection.request("health", params: [:])
                    }
                    _ = try await connection.request(method, params: ["action": AnyCodable("list")])
                    if loseSocket {
                        await #expect(throws: (any Error).self) {
                            try await connection.request(method, params: ["action": AnyCodable("prepare")])
                        }
                    } else {
                        _ = try await connection.request(method, params: ["action": AnyCodable("prepare")])
                        current.setValue(false)
                    }
                    await #expect(throws: CancellationError.self) {
                        try await connection.request(method, params: ["action": AnyCodable("removeNode")])
                    }
                })
        }
        #expect(await wire.actions == ["list", "prepare"])
        #expect(await wire.streamCount == 1)
        #expect(tunnel.isConnected)
    }

    @Test func `a selected member cannot initiate a Settings owner connection`() async throws {
        var member = try self.device()
        member.memberAccountID = "member"
        member.memberRole = "viewer"
        let name = "OwnerTools.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let store = MacOpenClawIDDeviceStore(
            defaults: defaults, databaseURL: FileManager.default.temporaryDirectory.appendingPathComponent(name))
        store.save(member)
        await #expect(throws: OpenClawIDNodeEnrollmentError.notAdmitted) {
            try await MacOpenClawIDOwnerTools.withConnection(device: member, store: store) { _ in
                Issue.record("Unexpected owner connection")
            }
        }
    }

    @Test func `settings rejects an unbound or wrong claw endpoint before dialing`() async throws {
        let wire = OwnerToolsWire(loseSocket: false)
        let tunnel = try OpenClawIDNodeTunnel(
            endpoint: wire,
            verifiedServerKey: { "server" },
            relayURL: #require(URL(string: "https://relay.example.test/")))
        let url = try #require(URL(string: "wss://studio.example.test/"))
        let other = try #require(URL(string: "wss://elsewhere.example.test/"))
        let native = WebSocketSessionBox(session: OpenClawIDNodeWebSocketSession(
            tunnel: tunnel, logicalOrigin: url, role: .operator))
        let endpoints: [GatewayConnection.EndpointSnapshot] = [
            .init(config: (url, nil, nil), routeAuthority: 7, revision: 9, openClawIDTransport: .native(native)),
            .init(config: (url, nil, nil), routeAuthority: 7, revision: 9),
            .init(config: (other, nil, nil), routeAuthority: 7, revision: 9, openClawIDTransport: .browser(tunnel)),
            .init(config: (url, nil, nil), routeAuthority: nil, revision: 9, openClawIDTransport: .browser(tunnel)),
            .init(config: (url, nil, nil), routeAuthority: 7, openClawIDTransport: .browser(tunnel)),
        ]
        for endpoint in endpoints {
            await #expect(throws: OpenClawIDNodeEnrollmentError.wrongHost) {
                try await MacOpenClawIDOwnerToolsConnection.withConnection(
                    endpoint: endpoint,
                    device: self.device(),
                    checkRoute: { _, _ in Issue.record("Unexpected route") },
                    perform: { _ in
                        Issue.record("Unexpected connection")
                    })
            }
        }
        #expect(await wire.streamCount == 0)
        await tunnel.shutdown()
    }
}

private actor OwnerToolsWire: OpenClawIDNodeEndpoint, OpenClawIDNodeConnection, OpenClawIDNodeStream {
    private typealias Codec = OpenClawIDNodeTunnelCodec
    private let incoming = AsyncStream<Data>.makeStream()
    private let loseSocket: Bool
    private var admitted = false
    private var upgraded = false
    private var buffer = Data()
    private(set) var streamCount = 0
    private(set) var actions: [String] = []

    init(loseSocket: Bool) {
        self.loseSocket = loseSocket
    }

    func connect(serverKey _: String, relayURL _: URL, alpn: Data) -> any OpenClawIDNodeConnection {
        #expect(alpn == Data("openclaw/tunnel/2".utf8))
        return self
    }

    func admit() {
        self.admitted = true
    }

    func relayStatus() -> [OpenClawIDNodeRelayStatus] {
        []
    }

    func shutdown() {
        self.incoming.continuation.finish()
    }

    func close(code _: Int64) {
        self.shutdown()
    }

    func finish() {
        self.shutdown()
    }

    func reset(code _: Int64) {
        self.shutdown()
    }

    func stop(code _: Int64) {
        self.shutdown()
    }

    func closed() async throws -> OpenClawIDNodeClose {
        try await Task.sleep(for: .seconds(3600))
        throw CancellationError()
    }

    func receivedDatagrams() -> UInt64 {
        DispatchTime.now().uptimeNanoseconds
    }

    func openBi() throws -> any OpenClawIDNodeStream {
        self.streamCount += 1
        let channelAdmitted = self.admitted
        #expect(channelAdmitted)
        guard self.streamCount == 1 else { throw OpenClawIDNodeTransportError.closed }
        return self
    }

    func read(maxBytes: Int) async throws -> Data? {
        if self.buffer.isEmpty {
            var iterator = self.incoming.stream.makeAsyncIterator()
            guard let data = await iterator.next() else { return nil }
            self.buffer = data
        }
        let data = Data(self.buffer.prefix(maxBytes))
        self.buffer.removeFirst(data.count)
        return data
    }

    func write(_ bytes: Data) throws {
        let frame = Data(bytes.dropFirst(4))
        if !self.upgraded {
            let expected = try Codec.requestHead(path: "/")
            #expect(bytes == expected)
            self.upgraded = true
            try self.incoming.continuation.yield(Codec.frame(Data(#"{"status":101}"#.utf8)))
            try self.reply(GatewayWebSocketTestSupport.connectChallengeData())
            return
        }
        let message: URLSessionWebSocketTask.Message
        switch try Codec.decodeMessage(frame) {
        case let .text(text): message = .string(text)
        case let .binary(data): message = .data(data)
        case .close: return
        }
        let id = try #require(GatewayWebSocketTestSupport.requestID(from: message))
        if let params = GatewayWebSocketTestSupport.connectRequestParams(from: message) {
            let client = try #require(params["client"] as? [String: Any])
            #expect(client["id"] as? String == "openclaw-macos")
            #expect(client["mode"] as? String == "ui")
            #expect(params["role"] as? String == "operator")
            #expect(params["scopes"] as? [String] == ["operator.admin"])
            #expect(params["device"] != nil)
            #expect(params["auth"] == nil)
            try self.reply(GatewayWebSocketTestSupport.connectOkData(id: id, scopes: ["operator.admin"]))
            return
        }
        #expect(GatewayWebSocketTestSupport.requestMethod(from: message) == "openclawId.membership")
        let object = try #require(try JSONSerialization.jsonObject(with: Data(frame.dropFirst())) as? [String: Any])
        let params = try #require(object["params"] as? [String: Any])
        try self.actions.append(#require(params["action"] as? String))
        if self.loseSocket, self.actions.count == 2 {
            try self.incoming.continuation.yield(Codec.message(.close(1001, "retired")))
        } else {
            try self.reply(GatewayWebSocketTestSupport.okResponseData(id: id))
        }
    }

    private func reply(_ data: Data) throws {
        try self.incoming.continuation.yield(Codec.message(.binary(data)))
    }
}
