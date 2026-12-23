import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw

@MainActor
struct TalkRealtimeOfferClientTests {
    @Test func `broker SDP exchange uses the paired Gateway certificate without sharing its bearer`() async throws {
        let server = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [], tls: true)
        defer { server.stop() }
        server.httpResponse = { request in
            #expect(request.method == "POST")
            #expect(request.target == "/realtime/offer")
            #expect(request.headers["authorization"] == "Bearer synthetic-voice-secret")
            #expect(request.headers["content-type"] == "application/sdp")
            return .init(headers: ["Content-Type": "application/sdp"], body: Data("v=0\r\n".utf8))
        }
        let gateway = GatewayNodeSession()
        do {
            let route = try await Self.connect(gateway, server: server)
            let answer = try await TalkRealtimeOfferClient.exchange(
                "v=0\r\n", session: Self.session(offerURL: "/realtime/offer"), gateway: gateway, route: route)
            #expect(answer == "v=0\r\n")
            #expect(server.requests.contains { !$0.isWebSocket })
            await gateway.disconnect()
        } catch {
            await gateway.disconnect()
            throw error
        }
    }

    @Test func `Gateway pin is not accepted for another offer authority`() async throws {
        let paired = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [], tls: true)
        defer { paired.stop() }
        let foreign = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [], tls: true)
        defer { foreign.stop() }
        foreign.httpResponse = { _ in .init(body: Data("v=0\r\n".utf8)) }
        let foreignURL = "https://127.0.0.1:\(foreign.port)/realtime/offer"
        let gateway = GatewayNodeSession()
        do {
            let route = try await Self.connect(gateway, server: paired)
            await #expect(throws: (any Error).self) {
                try await TalkRealtimeOfferClient.exchange(
                    "v=0\r\n", session: Self.session(offerURL: foreignURL), gateway: gateway, route: route)
            }
            #expect(foreign.requests.isEmpty)
            await gateway.disconnect()
        } catch {
            await gateway.disconnect()
            throw error
        }
    }

    @Test func `a disconnected Gateway cannot dispatch a broker offer from its old route`() async throws {
        let server = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [], tls: true)
        defer { server.stop() }
        let gateway = GatewayNodeSession()
        let route = try await Self.connect(gateway, server: server)
        await gateway.disconnect()
        await #expect(throws: CancellationError.self) {
            try await TalkRealtimeOfferClient.exchange(
                "v=0\r\n", session: Self.session(offerURL: "/realtime/offer"), gateway: gateway, route: route)
        }
        let onlyWebSocketRequests = server.requests.allSatisfy(\.isWebSocket)
        #expect(onlyWebSocketRequests)
    }

    private static func connect(
        _ gateway: GatewayNodeSession,
        server: NativeGatewayWebSocketFixture) async throws -> GatewayNodeSessionRoute
    {
        server.acceptedOperatorScopes = GatewayChannelActor.defaultOperatorConnectScopes
        try await gateway.connect(
            url: server.url(),
            credentials: .init(token: "synthetic-gateway-pairing-token"),
            connectOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions,
            sessionBox: WebSocketSessionBox(session: GatewayTLSPinningSession(params: GatewayTLSParams(
                required: true,
                expectedFingerprint: server.fingerprint,
                allowTOFU: false,
                storeKey: nil))),
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { .init(id: $0.id, ok: true) })
        return try #require(await gateway.currentRoute())
    }

    private static func session(offerURL: String) -> TalkRealtimeClientSession {
        TalkRealtimeClientSession(
            provider: "openai",
            transport: "webrtc",
            voiceSessionId: "synthetic-voice-session",
            clientSecret: "synthetic-voice-secret",
            offerUrl: offerURL,
            offerHeaders: nil,
            model: "gpt-live-1.2",
            voice: "marin",
            expiresAt: nil,
            clientControl: nil)
    }
}
