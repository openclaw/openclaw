import Foundation
import OpenClawProtocol
import Testing
@testable import OpenClawKit

struct GatewayConnectChallengeSupportTests {
    @Test func `parses gateway issued timestamp`() {
        let challenge = GatewayConnectChallenge(payload: [
            "nonce": AnyCodable(" nonce-1 "),
            "ts": AnyCodable(1_700_000_000_123),
        ])

        #expect(challenge == GatewayConnectChallenge(
            nonce: "nonce-1",
            issuedAtMs: 1_700_000_000_123))
    }

    @Test(arguments: [false, true])
    func `advertises window steps only to compatible gateways`(supported: Bool) throws {
        let challenge = try #require(GatewayConnectChallenge(payload: [
            "nonce": AnyCodable("node"),
            "ts": AnyCodable(1234),
            "capabilities": AnyCodable(supported ? ["computer-run-steps"] : []),
        ]))
        let descriptor = try JSONDecoder().decode(
            AnyCodable.self,
            from: Data(#"{"actions":["type","run_steps"]}"#.utf8))
        let actions = challenge.computerUse(descriptor).dictionaryValue?["actions"]?.arrayValue
        #expect(actions?.compactMap(\.stringValue) == (supported ? ["type", "run_steps"] : ["type"]))
    }

    @Test func `rejects malformed challenge`() {
        let payloads: [[String: AnyCodable]] = [
            ["nonce": AnyCodable("nonce-1"), "ts": AnyCodable("1700000000123")],
            ["nonce": AnyCodable("nonce-1"), "ts": AnyCodable(-1)],
            ["nonce": AnyCodable(" "), "ts": AnyCodable(1_700_000_000_123)],
        ]
        for payload in payloads {
            #expect(GatewayConnectChallenge(payload: payload) == nil)
        }
    }

    @Test func `rejects challenge without timestamp`() {
        #expect(GatewayConnectChallenge(payload: [
            "nonce": AnyCodable("nonce-1"),
        ]) == nil)
    }
}
