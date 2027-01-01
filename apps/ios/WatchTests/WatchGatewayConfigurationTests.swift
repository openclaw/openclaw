import Foundation
import OpenClawKit
import Testing
@testable import OpenClawWatchApp

struct WatchGatewayConfigurationTests {
    @Test(arguments: [
        ("watch.example.invalid", "watch.example.invalid"),
        ("127.0.0.1", "127.0.0.1"),
        ("::1", "[::1]"),
        ("[::1]", "[::1]"),
        ("fd00::1", "[fd00::1]"),
        ("[fd00::1]", "[fd00::1]"),
        ("fe80::1%en0", "[fe80::1%25en0]"),
        ("[fe80::1%en0]", "[fe80::1%25en0]"),
    ])
    func `direct Watch setup retains the endpoint prefix across credential handoff`(
        host: String,
        authority: String) throws
    {
        let link = GatewayConnectDeepLink(
            host: host,
            port: 443,
            tls: true,
            contextPath: "/gateways/team%2Fwatch",
            bootstrapToken: "one-time-setup",
            token: nil,
            password: nil)
        let configuration = try #require(WatchGatewayConfiguration(setupLink: link, sentAtMs: 1))
        let paired = configuration.withoutBootstrapToken()

        #expect(configuration.link.host == host)
        #expect(configuration.link.contextPath == "/gateways/team%2Fwatch")
        #expect(configuration.gatewayID == "watch-direct:https://" + host.lowercased() + ":443/gateways/team%2Fwatch")
        #expect(WatchGatewayConfiguration.httpBaseURL(for: paired.link)?.absoluteString
            == "https://" + authority + "/gateways/team%2Fwatch")
        #expect(paired.voiceConnection.websocketURLs.first?.absoluteString
            == "wss://" + authority + "/gateways/team%2Fwatch")
        #expect(paired.link.bootstrapToken == nil)

        let restored = try JSONDecoder().decode(
            WatchGatewayConfiguration.self,
            from: JSONEncoder().encode(paired))
        #expect(restored.voiceConnection == paired.voiceConnection)
    }

    @Test func `direct Watch setup selects a secure endpoint without changing its namespace`() throws {
        let link = try #require(GatewayConnectDeepLink.fromSetupCode(
            #"{"url":"ws://192.168.1.2:18789","urls":["wss://watch.example.invalid:8443/team-a","wss://backup.example.invalid/team-b"],"bootstrapToken":"one-time-setup"}"#))
        #expect(WatchGatewayConfiguration.httpBaseURL(for: link) == nil)
        let configuration = try #require(WatchGatewayConfiguration(setupLink: link, sentAtMs: 2))
        #expect(configuration.link.contextPath == "/team-a")
        #expect(configuration.gatewayID == "watch-direct:https://watch.example.invalid:8443/team-a")
        #expect(WatchGatewayConfiguration.httpBaseURL(for: configuration.link)?.absoluteString
            == "https://watch.example.invalid:8443/team-a")
        #expect(configuration.voiceConnection.websocketURLs.map(\.absoluteString)
            == ["wss://watch.example.invalid:8443/team-a", "wss://backup.example.invalid/team-b"])
    }

    @Test func `gateway audio is opt-in for one pairing, not for a host`() throws {
        let link = try #require(GatewayConnectDeepLink.fromSetupCode(
            #"{"url":"wss://watch.example.invalid","bootstrapToken":"one-time-setup"}"#))
        let setup = try #require(WatchGatewayConfiguration(setupLink: link, sentAtMs: 1))
        let legacy = try JSONEncoder().encode(setup.withoutBootstrapToken())
        let legacyJSON = try #require(String(bytes: legacy, encoding: .utf8))
        #expect(!legacyJSON.contains("useGatewayAudio"))
        var paired = try JSONDecoder().decode(WatchGatewayConfiguration.self, from: legacy)
        let direct = paired.voiceConnection
        #expect(!direct.useGatewayAudio)
        paired.useGatewayAudio = true
        let restored = try JSONDecoder().decode(WatchGatewayConfiguration.self, from: JSONEncoder().encode(paired))
        #expect(restored.voiceConnection.useGatewayAudio)
        #expect(restored.voiceConnection != direct)
        #expect(restored.link.bootstrapToken == nil)
        #expect(restored.voiceConnection.websocketURLs == direct.websocketURLs)
        let replacement = try #require(WatchGatewayConfiguration(setupLink: link, sentAtMs: 2))
        #expect(!replacement.withoutBootstrapToken().voiceConnection.useGatewayAudio)
        paired.useGatewayAudio = false
        #expect(paired.voiceConnection == direct)
    }

    @Test func `voice presentation preferences survive credential handoff but not new setup`() throws {
        let link = try #require(GatewayConnectDeepLink.fromSetupCode(
            #"{"url":"wss://watch.example.invalid","bootstrapToken":"one-time-setup"}"#))
        var setup = try #require(WatchGatewayConfiguration(setupLink: link, sentAtMs: 1))
        let legacy = try JSONEncoder().encode(setup.withoutBootstrapToken())
        let legacyJSON = try #require(String(bytes: legacy, encoding: .utf8))
        #expect(!legacyJSON.contains("preferredVoiceAgentID"))
        #expect(!legacyJSON.contains("useVoiceAvatar"))
        let defaults = try JSONDecoder().decode(WatchGatewayConfiguration.self, from: legacy)
        #expect(defaults.preferredVoiceAgentID == nil)
        #expect(defaults.useVoiceAvatar == nil)

        setup.preferredVoiceAgentID = "support-e\u{301}"
        setup.useVoiceAvatar = true
        let paired = setup.withoutBootstrapToken()
        let restored = try JSONDecoder().decode(WatchGatewayConfiguration.self, from: JSONEncoder().encode(paired))
        let restoredID = try #require(restored.preferredVoiceAgentID)
        #expect(restoredID.utf8.elementsEqual("support-e\u{301}".utf8))
        #expect(restored.useVoiceAvatar == true)
        #expect(restored.link.bootstrapToken == nil)
        #expect(restored.voiceConnection == defaults.voiceConnection)

        let replacement = try #require(WatchGatewayConfiguration(setupLink: link, sentAtMs: 2))
        #expect(replacement.preferredVoiceAgentID == nil)
        #expect(replacement.useVoiceAvatar == nil)
    }

    @Test func `initial agent uses the exact favorite when listed`() throws {
        let decomposed = "support-e\u{301}"
        let composed = "support-\u{E9}"
        let selected = try #require(WatchRealtimeCallController.initialAgentID(
            in: [composed, decomposed],
            preferredAgentID: decomposed))
        #expect(selected.utf8.elementsEqual(decomposed.utf8))
    }

    @Test func `missing favorite never falls back to another agent`() {
        #expect(WatchRealtimeCallController.initialAgentID(
            in: ["support-\u{E9}"],
            preferredAgentID: "support-e\u{301}") == nil)
        #expect(WatchRealtimeCallController.initialAgentID(
            in: ["main", "support"],
            preferredAgentID: "removed") == nil)
    }

    @Test func `without a favorite only a single agent is selected automatically`() {
        #expect(WatchRealtimeCallController.initialAgentID(in: ["main"], preferredAgentID: nil) == "main")
        #expect(WatchRealtimeCallController.initialAgentID(in: ["main", "support"], preferredAgentID: nil) == nil)
        #expect(WatchRealtimeCallController.initialAgentID(in: [], preferredAgentID: nil) == nil)
    }

    @Test func `voice connection ownership keeps exact gateway bytes and pairing generation`() {
        let owner = WatchVoiceConnection(gatewayID: "gateway-e\u{301}", websocketURLs: [], setupSentAtMs: 1)
        #expect(owner != WatchVoiceConnection(gatewayID: "gateway-\u{E9}", websocketURLs: [], setupSentAtMs: 1))
        #expect(owner != WatchVoiceConnection(gatewayID: owner.gatewayID, websocketURLs: [], setupSentAtMs: 2))
    }

    @Test func `voice setup accepts only the separate read and talk credential`() throws {
        let voice = try JSONDecoder().decode(WatchNodeConnectResponse.self, from: Data(
            #"""
            {"sessionToken":"http-session","deviceToken":"node-only","deviceTokens":[
              {"role":"operator","deviceToken":"voice-only",
               "scopes":["operator.talk","operator.read"],"issuedAtMs":1}
            ]}
            """#.utf8))
        #expect(voice.deviceToken == "node-only")
        #expect(voice.voiceCredential?.deviceToken == "voice-only")
        let node = try JSONDecoder().decode(WatchNodeConnectResponse.self, from: Data(
            #"{"sessionToken":"http-session","deviceToken":"node-only"}"#.utf8))
        #expect(node.voiceCredential == nil)
    }

    @Test(arguments: [
        ["operator.read"],
        ["operator.read", "operator.talk", "operator.write"],
        ["operator.admin"],
        ["operator.read", "operator.talk", "operator.talk.secrets"],
        ["operator.read", "operator.talk", "operator.talk"],
    ])
    func `voice setup rejects incomplete or broader grants`(scopes: [String]) throws {
        let data = try JSONSerialization.data(withJSONObject: [
            "sessionToken": "http-session",
            "deviceToken": "node-only",
            "deviceTokens": [["role": "operator", "deviceToken": "voice", "scopes": scopes]],
        ])
        #expect(throws: DecodingError.self) {
            try JSONDecoder().decode(WatchNodeConnectResponse.self, from: data)
        }
    }
}
