import CryptoKit
import Foundation
import Testing
@testable import OpenClawKit

private typealias ChannelJSON = OpenClawIDCanonicalJSON
private typealias ChannelIdentity = OpenClawIDNodeIdentity

struct OpenClawIDV2ChannelTests {
    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test(arguments: [OpenClawIDClientRecoveryContext.Role.member, .node])
    func `member and node channels bind their grant and signing domain`(
        role: OpenClawIDClientRecoveryContext.Role) async throws
    {
        let fixture = try ChannelFixture(role: role)
        let peer = ChannelPeer(fixture, .accept)
        let tunnel = OpenClawIDNodeTunnel(
            endpoint: ChannelEndpoint([peer]), channel: fixture.channel, relayURL: fixture.relay)
        try await tunnel.authenticate()
        #expect(tunnel.isConnected)
        #expect(await peer.finished)
        await tunnel.shutdown()
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `an established tunnel refreshes the signed channel on probe and redial`() async throws {
        let original = try ChannelFixture()
        let moved = try ChannelFixture(serverByte: "ef")
        let first = ChannelPeer(original, .accept)
        let probe = ChannelPeer(moved, .accept)
        let next = ChannelPeer(moved, .accept)
        let endpoint = ChannelEndpoint([first, probe, next])
        let tunnel = OpenClawIDNodeTunnel(
            endpoint: endpoint,
            verifiedChannel: { await endpoint.dials == 0 ? original.channel : moved.channel },
            relayURL: original.relay)
        try await tunnel.authenticate()
        #expect(tunnel.isConnected)
        try await tunnel.checkLiveness()
        #expect(await first.didClose)
        #expect(await probe.finished)
        _ = try await tunnel.openStream()
        #expect(await next.finished)
        #expect(await next.opens == 2)
        #expect(await endpoint.dials == 3)
        await tunnel.shutdown()
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `only a signed receipt admits HTTP and every probe and redial repeats the proof`() async throws {
        let fixture = try ChannelFixture()
        let first = ChannelPeer(fixture, .accept)
        let probe = ChannelPeer(fixture, .wrongReceipt)
        let next = ChannelPeer(fixture, .accept)
        let endpoint = ChannelEndpoint([first, probe, next])
        let tunnel = OpenClawIDNodeTunnel(endpoint: endpoint, channel: fixture.channel, relayURL: fixture.relay)
        #expect(!tunnel.isConnected)
        try await tunnel.authenticate()
        #expect(tunnel.isConnected)
        #expect(await first.opens == 1)
        #expect(await first.finished)
        let http = try await OpenClawIDNodeHTTPStream.open(tunnel: tunnel, method: "GET", path: "/")
        #expect(await first.opens == 2)
        let head = try OpenClawIDNodeTunnelCodec.requestHead(path: "/", method: "GET")
        #expect(await first.httpHead == head)
        await http.cancel()
        await #expect(throws: OpenClawIDNodeTransportError.wrongRoute) { try await tunnel.checkLiveness() }
        #expect(!tunnel.isConnected)
        #expect(await probe.finished)
        #expect(await probe.didClose)
        #expect(await first.didClose)
        _ = try await tunnel.openStream()
        #expect(tunnel.isConnected)
        #expect(await next.opens == 2)
        #expect(await next.finished)
        let previous = await first.hello
        #expect(await next.hello != previous)
        #expect(await endpoint.dials == 3)
        await tunnel.shutdown()
        #expect(!tunnel.isConnected)
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `rejects wrong endpoints and invalid frames before application streams`() async throws {
        let fixture = try ChannelFixture()
        for fault: ChannelPeer.Fault in [
            .local, .remote, .shortExporter, .wrongExporter, .oversized, .shortChallenge,
            .missingReceipt, .wrongReceipt, .trailing,
        ] {
            let peer = ChannelPeer(fixture, fault)
            let endpoint = ChannelEndpoint([peer])
            let tunnel = OpenClawIDNodeTunnel(endpoint: endpoint, channel: fixture.channel, relayURL: fixture.relay)
            await #expect(throws: (any Error).self) {
                try await OpenClawIDNodeHTTPStream.open(tunnel: tunnel, method: "GET", path: "/")
            }
            #expect(!tunnel.isConnected)
            #expect(await endpoint.dials == 1)
            #expect(await peer.didClose)
            #expect(await peer.httpHead == nil)
            switch fault {
            case .local, .remote, .shortExporter:
                #expect(await peer.opens == 0)
            case .wrongExporter, .oversized, .shortChallenge:
                #expect(await peer.writes == 1)
            default:
                #expect(await peer.finished)
            }
            await tunnel.shutdown()
        }
    }

    @available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
    @Test func `caller cancellation and admission deadline close a stalled handshake`() async throws {
        let fixture = try ChannelFixture()
        for cancel in [true, false] {
            let peer = ChannelPeer(fixture, .stall)
            let endpoint = ChannelEndpoint([peer])
            let clock = OpenClawIDNodeClock(sleep: { _ in try await peer.waitForRead() })
            let tunnel = OpenClawIDNodeTunnel(
                endpoint: endpoint,
                channel: fixture.channel,
                relayURL: fixture.relay,
                clock: cancel ? .init() : clock)
            let attempt = Task { try await tunnel.authenticate() }
            if cancel {
                try await openClawIDNodeDeadline(.seconds(5), clock: .init()) { try await peer.waitForRead() }
                attempt.cancel()
                await #expect(throws: CancellationError.self) { try await attempt.value }
            } else {
                await #expect(throws: OpenClawIDNodeTransportError.deadline) { try await attempt.value }
            }
            #expect(await peer.didClose)
            #expect(await peer.writes == 1)
            await tunnel.shutdown()
        }
    }
}

@available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
private struct ChannelFixture: Sendable {
    let relay: URL
    let channel: OpenClawIDV2Channel
    let gateway: MLDSA87.PrivateKey

    init(serverByte: String = "ab", role: OpenClawIDClientRecoveryContext.Role = .owner) throws {
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../../../packages/openclaw-id-protocol/fixtures/v2/grant-publication.json")
        guard case let .object(vector) = try ChannelJSON.parse(Data(contentsOf: url.standardizedFileURL)),
              case let .string(receipt) = vector["receipt"],
              case let .object(setup) = try ChannelJSON.parse(Data(receipt.utf8)),
              case let .object(binding) = setup["binding"], case let .string(pin) = binding["rootPin"],
              case let .object(checkpoint) = vector["checkpoint"],
              case let .string(digest) = checkpoint["bindingDigest"]
        else { throw OpenClawIDNodeEnrollmentError.malformed }
        let context = OpenClawIDClientRecoveryContext(
            role: role,
            clawID: "test-claw",
            generation: "g1",
            rootPin: pin,
            accountID: role == .owner ? "test-owner" : (role == .member ? "test-member" : ""))
        let gateway = try MLDSA87.PrivateKey(seedRepresentation: Data(repeating: 1, count: 32), publicKey: nil)
        var route: [String: ChannelJSON] = [
            "v": .integer(2), "kind": .string("discovery-route"), "profile": .string("ML-DSA-87"),
            "serverKey": .string("iroh:" + String(repeating: serverByte, count: 32)), "bindingDigest": .string(digest),
            "revision": .integer(0), "predecessorDigest": .null,
        ]
        let message = Data("openclaw/discovery-route/v2\0".utf8) + ChannelJSON.object(route).encoded
        route["signature"] = try .string(ChannelIdentity.base64URL(gateway.signature(for: message)))
        let verified = try OpenClawIDV2Route(
            binding: .object(binding),
            bindingDigest: digest,
            context: context,
            hostname: "claw.example.test",
            text: ChannelJSON.object(route).canonical,
            previous: nil)
        self.relay = try #require(URL(string: "https://relay.invalid"))
        self.gateway = gateway
        self.channel = try OpenClawIDV2Channel(
            device: OpenClawIDV2Device(edSeed: Data(repeating: 2, count: 32), mlSeed: Data(repeating: 3, count: 32)),
            context: context,
            route: verified,
            grantID: role.rawValue + "-1",
            scopeDigest: ChannelIdentity.base64URL(Data(repeating: 4, count: 32)),
            clientKey: "iroh:" + String(repeating: "cd", count: 32))
    }
}

@available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
private actor ChannelEndpoint: OpenClawIDNodeEndpoint {
    let peers: [ChannelPeer]
    var dials = 0

    init(_ peers: [ChannelPeer]) {
        self.peers = peers
    }

    func connect(serverKey: String, relayURL: URL, alpn: Data) throws -> any OpenClawIDNodeConnection {
        let index = self.dials
        self.dials += 1
        try #require(self.peers.indices.contains(index))
        let peer = self.peers[index]
        try #require(serverKey == peer.fixture.channel.route.serverKey)
        try #require(relayURL == peer.fixture.relay)
        try #require(alpn == Data("openclaw/tunnel/2".utf8))
        return peer
    }

    func relayStatus() -> [OpenClawIDNodeRelayStatus] {
        []
    }

    func shutdown() {}
}

@available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
private actor ChannelPeer: OpenClawIDNodeChannelConnection, OpenClawIDNodeStream {
    enum Fault: Sendable {
        case accept, local, remote, shortExporter, wrongExporter, oversized, shortChallenge
        case missingReceipt, wrongReceipt, trailing, stall
    }

    let fixture: ChannelFixture
    let fault: Fault
    let exporter = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
    var opens = 0
    var writes = 0
    var hello: Data?
    var finished = false
    var didClose = false
    var httpHead: Data?
    private var body = Data()
    private var input = Data()
    private var reading = false
    private var readSignal: AsyncStream<Void>.Continuation?

    init(_ fixture: ChannelFixture, _ fault: Fault) {
        self.fixture = fixture
        self.fault = fault
    }

    nonisolated func channelBinding() throws -> (clientKey: String, serverKey: String, exporter: Data) {
        let channel = self.fixture.channel
        let other = "iroh:" + String(repeating: "ee", count: 32)
        return (
            self.fault == .local ? other : channel.clientKey,
            self.fault == .remote ? other : channel.route.serverKey,
            self.fault == .shortExporter ? Data() : self.exporter)
    }

    func receivedDatagrams() -> UInt64 {
        DispatchTime.now().uptimeNanoseconds
    }

    func openBi() -> any OpenClawIDNodeStream {
        self.opens += 1
        return self
    }

    func closed() async throws -> OpenClawIDNodeClose {
        try await Task.sleep(for: .seconds(60))
        return .init(code: nil, kind: .timedOut)
    }

    func close(code: Int64) {
        self.didClose = true
    }

    func stop(code: Int64) {}
    func reset(code: Int64) {}
    func finish() {
        self.finished = true
    }

    func waitForRead() async throws {
        if !self.reading {
            let (stream, signal) = AsyncStream<Void>.makeStream()
            self.readSignal = signal
            for await _ in stream {}
        }
        try Task.checkCancellation()
    }

    func read(maxBytes: Int) async throws -> Data? {
        self.reading = true
        self.readSignal?.finish()
        if self.fault == .stall { try await Task.sleep(for: .seconds(60)) }
        if self.writes == 2 {
            let finished = self.finished
            try #require(finished)
        }
        guard !self.input.isEmpty else { return nil }
        let bytes = self.input.prefix(min(maxBytes, 97))
        self.input.removeFirst(bytes.count)
        return Data(bytes)
    }

    func write(_ bytes: Data) throws {
        if self.opens > 1 {
            self.httpHead = bytes
            return
        }
        self.writes += 1
        let payload = Data(bytes.dropFirst(4))
        if self.writes == 1 {
            try #require(bytes.prefix(4) == Data([0, 0, 0, 32]) && payload.count == 32)
            self.hello = payload
            try self.challenge(payload)
        } else {
            try #require(bytes.prefix(4) == Data([0, 0, 18, 83]) && payload.count == 4691)
            try self.receipt(payload)
        }
    }

    private func challenge(_ hello: Data) throws {
        let channel = self.fixture.channel
        let nonce = Data(repeating: 5, count: 32)
        let exporter = self.fault == .wrongExporter ? Data(repeating: 0, count: 32) : self.exporter
        self.body = ChannelJSON.object([
            "v": .integer(2), "alpn": .string("openclaw/tunnel/2"), "profile": .string("Ed25519+ML-DSA-87"),
            "clawId": .string("test-claw"), "generation": .string("g1"),
            "role": .string(self.fixture.channel.context.role.rawValue),
            "bindingDigest": .string(channel.route.bindingDigest), "routeDigest": .string(channel.route.routeDigest),
            "revision": .integer(0), "clientKey": .string(channel.clientKey),
            "serverKey": .string(channel.route.serverKey),
            "grantId": .string(channel.grantID), "scopeDigest": .string(channel.scopeDigest),
            "keys": channel.device.keys,
            "connection": .string(ChannelIdentity.base64URL(exporter)),
            "clientChallenge": .string(ChannelIdentity.base64URL(hello)),
            "gatewayChallenge": .string(ChannelIdentity.base64URL(nonce)),
        ]).encoded
        let signature = try self.fixture.gateway.signature(for: Data("openclaw/gateway-channel/v2\0".utf8) + self.body)
        switch self.fault {
        case .oversized: self.input = Data([255, 255, 255, 255])
        case .shortChallenge: self.input = Data([0, 0, 0, 32]) + nonce
        default: self.input = Data([0, 0, 18, 51]) + nonce + signature
        }
    }

    private func receipt(_ proof: Data) throws {
        let keys = self.fixture.channel.device.keys
        let statement = ChannelJSON.object([
            "v": .integer(2), "profile": .string("Ed25519+ML-DSA-87"), "keys": keys,
            "clawId": .string("test-claw"), "generation": .string("g1"),
            "role": .string(self.fixture.channel.context.role.rawValue),
            "purpose": .string("channel"), "payload": .string(ChannelIdentity.base64URL(self.body)),
        ])
        let domain = self.fixture.channel.context.role == .node ? "openclaw/node-device/v2\0" :
            "openclaw/browser-device/v2\0"
        let message = Data(domain.utf8) + statement.encoded
        let fields = try keys.fields(["ed25519", "mlDsa87"])
        let ed = try Curve25519.Signing.PublicKey(rawRepresentation: ChannelIdentity.decodeBase64URL(
            fields["ed25519"]!.text(), count: 32))
        let ml = try MLDSA87.PublicKey(rawRepresentation: ChannelIdentity.decodeBase64URL(
            fields["mlDsa87"]!.text(), count: 2592))
        try #require(ed.isValidSignature(Data(proof.prefix(64)), for: message))
        try #require(ml.isValidSignature(Data(proof.dropFirst(64)), for: message))
        if self.fault == .missingReceipt { return }
        let digest = Data(SHA256.hash(data: self.fault == .wrongReceipt ? Data() : proof))
        let accepted = Data("openclaw/channel-accepted/v2\0".utf8) + self.body + Data([0]) + digest
        self.input = try Data([0, 0, 18, 19]) + self.fixture.gateway.signature(for: accepted)
        if self.fault == .trailing { self.input.append(0) }
    }
}
