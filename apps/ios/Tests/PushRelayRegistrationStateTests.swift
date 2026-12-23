import Foundation
import OpenClawProtocol
import Testing
@testable import OpenClaw

struct PushRelayRegistrationStateTests {
    @Test @MainActor func `only a matching rejection authorizes one additional publication`() async throws {
        func reply(_ reason: String, handled: Bool = false, event: String = "push.apns.register") throws -> NodeEventResult {
            let json = #"{"ok":true,"event":"\#(event)","handled":\#(handled),"reason":"\#(reason)"}"#
            return try JSONDecoder().decode(NodeEventResult.self, from: Data(json.utf8))
        }
        let offer = try reply("relay_renew_once")
        let applied = try reply("registered", handled: true)
        for final in [applied, offer, try reply("relay_registration_stale"), nil] {
            var sent: [String] = []
            var renewals: [String] = []
            do {
                let result = try await RelayRegistrationPublication.publish("old", usesRelay: true) { payload in
                    sent.append(payload)
                    return sent.count == 1 ? offer : final
                } renew: { payload in
                    renewals.append(payload)
                    return "replacement"
                } onStale: {}
                #expect(result?.handled == true && final?.handled == true)
            } catch {
                #expect(final?.handled != true)
            }
            #expect(sent == ["old", "replacement"])
            #expect(renewals == ["old"])
        }
        let controls: [(Bool, NodeEventResult?)] = [
            (true, nil), (false, offer), (true, try reply("registration_failed")),
            (true, try reply("relay_renew_once", event: "other")), (true, applied),
        ]
        for (relay, first) in controls {
            var sends = 0
            _ = try await RelayRegistrationPublication.publish("old", usesRelay: relay) { _ in
                sends += 1
                return first
            } renew: { _ in
                Issue.record("Unexpected relay enrollment")
                throw CancellationError()
            } onStale: { Issue.record("Unexpected rejection") }
            #expect(sends == 1)
        }
    }

    @Test func `a fresh publisher may replace only the rejected cached destination`() throws {
        let build = PushBuildConfig(infoDictionary: ["OpenClawPushMode": "appStore"])
        let origin = "https://relay.example.test"
        let cached = RelayEnrollmentAttempt.State(
            relayHandle: "old", sendGrant: "grant", relayOrigin: origin, gatewayDeviceId: "gateway",
            relayHandleExpiresAtMs: Int64.max, tokenDebugSuffix: nil, lastAPNsTokenHashHex: "hash",
            installationId: "phone", lastTransport: "relay", apnsEnvironment: "production",
            relayProfile: "production", proofPolicy: "appleStrict")
        let payload = #"{"transport":"relay","topic":"ios","relayHandle":"old","sendGrant":"grant","gatewayDeviceId":"gateway","installationId":"phone","relayOrigin":"https://relay.example.test","environment":"production","agentFinished":false,"distribution":"official"}"#
        func attempt(_ rejected: String?, gateway: String = "gateway") throws -> RelayEnrollmentAttempt {
            try RelayEnrollmentAttempt(snapshot: cached, replacing: rejected, gatewayID: gateway, installationID: "phone",
                                      topic: "ios", tokenHash: "hash", relayOrigin: origin, build: build)
        }
        #expect(try attempt(nil).cached == cached)
        let renewal = try attempt(payload)
        #expect(renewal.cached == nil)
        #expect(throws: CancellationError.self) { try attempt(payload, gateway: "other") }
        var response = PushRelayRegisterResponse(
            relayHandle: "old", sendGrant: "rotated-grant", expiresAtMs: Int64.max, tokenSuffix: nil, status: "registered")
        #expect(throws: PushRelayError.self) { try renewal.validate(response, current: cached) }
        response.relayHandle = "new"
        try renewal.validate(response, current: cached)
        for expiry in [nil, Int64(0)] {
            var unusable = response
            unusable.expiresAtMs = expiry
            #expect(throws: PushRelayError.self) { try renewal.validate(unusable, current: cached) }
        }
        var newer = cached
        newer.relayHandle = "newer"
        #expect(throws: CancellationError.self) { try renewal.validate(response, current: newer) }
    }

    @Test func `July relay registration preserves its push scope`() throws {
        // v2026.7.1-beta.1 persisted every scope field; nullable diagnostics remain optional.
        let data = Data(#"""
        {
          "relayHandle": "july-relay-handle",
          "sendGrant": "july-send-grant",
          "gatewayDeviceId": "july-gateway",
          "lastAPNsTokenHashHex": "0123456789abcdef",
          "installationId": "july-installation",
          "lastTransport": "relay",
          "apnsEnvironment": "sandbox",
          "relayProfile": "simulatorSandbox",
          "proofPolicy": "internalSimulator"
        }
        """#.utf8)

        let state = try JSONDecoder().decode(PushRelayRegistrationStore.RegistrationState.self, from: data)

        #expect(state.gatewayDeviceId == "july-gateway")
        #expect(state.relayHandle == "july-relay-handle")
        #expect(state.sendGrant == "july-send-grant")
        #expect(state.apnsEnvironment == "sandbox")
        #expect(state.relayProfile == "simulatorSandbox")
        #expect(state.proofPolicy == "internalSimulator")
        #expect(state.relayOrigin == nil)
        #expect(state.relayHandleExpiresAtMs == nil)
        #expect(state.tokenDebugSuffix == nil)
    }
}
