import ConcurrencyExtras
import Foundation
import OpenClawChatUI
import OpenClawProtocol
import Testing
@testable import OpenClaw

private struct ProgressCardGatewayFixture {
    struct Request: Sendable {
        let method: String
        let params: [String: AnyCodable]
    }

    let server: NativeGatewayWebSocketFixture
    private let requests: LockIsolated<[Request]>

    static func start() async throws -> ProgressCardGatewayFixture {
        let requests = LockIsolated<[Request]>([])
        let server = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [])
        server.acceptedOperatorScopes = []
        server.helloCapabilities = ["progress-card-agent-scope-v1"]
        server.requestHandler = { _, method, params in
            if method.hasPrefix("progressCard.") {
                let request = Request(method: method, params: params.mapValues(AnyCodable.init))
                requests.withValue { $0.append(request) }
            }
            return method == "progressCard.refresh"
                ? ["runId": "fixture-refresh", "status": "accepted", "revision": 3]
                : ["ok": true]
        }
        return ProgressCardGatewayFixture(server: server, requests: requests)
    }

    var cardRequests: [Request] {
        self.requests.value
    }
}

@Suite(.serialized, .testWaitLimit)
struct MacProgressCardTransportTests {
    @Test @MainActor
    func `allowed clear and refresh reach pinned gateway`() async throws {
        try await self.withGateways { a, b, connection, pin, _, _, _ in
            var transport = MacGatewayChatTransport(connection: connection, outboxGatewayID: pin)
            transport._testUsesPrimaryAppRuntime = true
            try await transport.clearProgressCard(sessionKey: "global", agentID: "research", expectedRevision: 3)
            let receipt = try await transport.refreshProgressCard(
                sessionKey: "global", agentID: "research", idempotencyKey: "refresh-1")
            #expect(receipt.runId == "fixture-refresh")
            #expect(receipt.revision == 3)
            #expect(a.cardRequests.map(\.method) == ["progressCard.put", "progressCard.refresh"])
            let clear = try #require(a.cardRequests.first).params
            #expect(clear == [
                "sessionKey": AnyCodable("global"),
                "agentId": AnyCodable("research"),
                "expectedRevision": AnyCodable(3),
            ])
            #expect(a.cardRequests.last?.params == [
                "sessionKey": AnyCodable("global"),
                "agentId": AnyCodable("research"),
                "idempotencyKey": AnyCodable("refresh-1"),
            ])
            await connection.shutdown()
            try await TestWait.state("original loopback sockets closed") {
                a.server.activeConnectionCount == 0 && b.server.activeConnectionCount == 0
            }
            #expect(b.cardRequests.isEmpty)
            print(
                "CARD_TRACE allowed A progressCard.put sessionKey=global agentId=research " +
                    "expectedRevision=3; B frames=0")
            print(
                "CARD_TRACE allowed A progressCard.refresh sessionKey=global agentId=research " +
                    "idempotencyKey=refresh-1; B frames=0")
        }
    }

    @Test(arguments: ["clear", "refresh"], ["before-capture", "after-capture", "after-pin-check"])
    @MainActor
    func `replaced gateway rejects card before network IO`(action: String, boundary: String) async throws {
        try await self.withGateways { a, b, connection, pin, source, gate, calls in
            var transport = MacGatewayChatTransport(connection: connection, outboxGatewayID: pin)
            transport._testUsesPrimaryAppRuntime = true
            let replacement = GatewayConnection.EndpointSnapshot(
                config: (url: b.server.url(), token: nil, password: nil), routeAuthority: 2)
            let configPath = try #require(ProcessInfo.processInfo.environment["OPENCLAW_CONFIG_PATH"])
            let replace = {
                try Self.writeConfig(url: b.server.url(), path: configPath)
                source.setEndpoint(replacement)
            }
            if boundary == "before-capture" {
                try replace()
                _ = try await connection.request(method: "health", params: nil)
            }
            calls.withValue { $0 = (0, boundary == "after-capture" ? 3 : boundary == "after-pin-check" ? 4 : nil) }
            let request = Task { @MainActor in
                if action == "clear" {
                    try await transport.clearProgressCard(
                        sessionKey: "global",
                        agentID: "research",
                        expectedRevision: 3)
                } else {
                    _ = try await transport.refreshProgressCard(
                        sessionKey: "global", agentID: "research", idempotencyKey: "refresh-stale")
                }
            }
            var rejectedBeforeDispatch = false
            do {
                if boundary != "before-capture" {
                    // captureRoute + capture's lease validation are calls 1/2. Capability validation is 3;
                    // request's lease validation is 4: real production suspension points, not timing sleeps.
                    await gate.waitUntilStarted()
                    try Task.checkCancellation()
                    #expect(calls.value.0 == (boundary == "after-capture" ? 3 : 4))
                    try replace()
                    await gate.open()
                }
                do {
                    try await TestWait.value(of: request, "card action completion")
                } catch OpenClawChatTransportSendError.notDispatched {
                    rejectedBeforeDispatch = true
                }
                #expect(rejectedBeforeDispatch)
            } catch {
                request.cancel()
                await gate.open()
                _ = await request.result
                throw error
            }
            // Observe termination of the ORIGINAL sockets, not health on a newly configured connection.
            await connection.shutdown()
            try await TestWait.state("original loopback sockets closed") {
                a.server.activeConnectionCount == 0 && b.server.activeConnectionCount == 0
            }
            #expect(a.cardRequests.isEmpty)
            #expect(b.cardRequests.isEmpty)
            print(
                "CARD_TRACE \(action) \(boundary) rejectedBeforeDispatch=\(rejectedBeforeDispatch); " +
                    "A card frames=\(a.cardRequests.count); B card frames=\(b.cardRequests.count); " +
                    "original sockets closed")
        }
    }

    @MainActor
    private static func writeConfig(url: URL, path: String) throws {
        let root: [String: Any] = ["gateway": [
            "mode": "remote",
            "remote": ["transport": "direct", "url": url.absoluteString],
        ]]
        try JSONSerialization.data(withJSONObject: root).write(to: URL(fileURLWithPath: path), options: .atomic)
    }

    @MainActor
    private func withGateways(
        _ body: @MainActor (
            ProgressCardGatewayFixture, ProgressCardGatewayFixture, GatewayConnection, String,
            GatewayConnectionEndpointSource, GatewayConnectionSuspensionGate,
            LockIsolated<(Int, Int?)>) async throws -> Void) async throws
    {
        let configPath = TestIsolation.tempConfigPath()
        defer { try? FileManager.default.removeItem(atPath: configPath) }
        try await TestIsolation.withEnvValues(["OPENCLAW_CONFIG_PATH": configPath]) {
            let a = try await ProgressCardGatewayFixture.start()
            defer { a.server.stop() }
            let b = try await ProgressCardGatewayFixture.start()
            defer { b.server.stop() }
            try Self.writeConfig(url: a.server.url(), path: configPath)
            let pin = try #require(MacChatTranscriptCache.currentGatewayID())
            let source = GatewayConnectionEndpointSource(endpoint: .init(
                config: (url: a.server.url(), token: nil, password: nil), routeAuthority: 1))
            let gate = GatewayConnectionSuspensionGate()
            let calls = LockIsolated<(Int, Int?)>((0, nil))
            let connection = GatewayConnection(testEndpointProvider: {
                let shouldGate = calls.withValue { value in
                    value.0 += 1
                    return value.0 == value.1
                }
                // Model an in-flight endpoint lookup at capability validation; the final request reads
                // the newly published endpoint instead. The identity is always read from the temp config.
                let captured = source.snapshot()
                if shouldGate { await gate.suspend() }
                return shouldGate && calls.value.1 == 4 ? source.snapshot() : captured
            })
            do {
                _ = try await connection.request(method: "health", params: nil)
                try await body(a, b, connection, pin, source, gate, calls)
                await connection.shutdown()
            } catch {
                await gate.open()
                await connection.shutdown()
                throw error
            }
        }
    }
}
