import Foundation
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

struct AgentFinishedNotificationTests {
    @Test @MainActor func `retained chat stops suppressing alerts when its presentation closes`() {
        let model = OpenClawChatViewModel(
            sessionKey: "agent:main:release",
            transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        model.sessionId = "release"
        model.healthOK = true
        model.setComposerPresentationActive(true)
        #expect(model.viewedSessionID == "release")
        model.setComposerPresentationActive(false)
        #expect(model.sessionId == "release")
        #expect(model.viewedSessionID == nil)
    }

    @Test func `registration carries explicit preference`() async throws {
        let manager = PushRegistrationManager(buildConfig: PushBuildConfig(infoDictionary: [:]))
        for enabled in [false, true] {
            let json = try await manager.makeGatewayRegistrationPayload(
                apnsTokenHex: "synthetic",
                topic: "test.app",
                gatewayIdentity: nil,
                agentFinished: enabled)
            let fields = try #require(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
            #expect(fields["agentFinished"] as? Bool == enabled)
        }
    }

    @Test func `resolves only an existing chat from an opaque session ID`() throws {
        let id = UUID().uuidString
        var payload = ["kind": "agent.finished", "gatewayDeviceId": "gateway", "sessionId": id]
        let push = try #require(AgentFinishedNotification(userInfo: ["openclaw": payload]))
        #expect(push.gatewayDeviceID == "gateway")
        #expect(push.lookupJSON == #"{"sessionId":"\#(id)","allowMissing":true}"#)
        #expect(AgentFinishedNotification.resolvedKey(Data(#"{"ok":true,"key":"agent:main:target"}"#.utf8)) ==
            "agent:main:target")
        #expect(AgentFinishedNotification.resolvedKey(Data(#"{"ok":false,"candidates":[]}"#.utf8)) == nil)
        payload["sessionId"] = "agent:main:target"
        #expect(AgentFinishedNotification(userInfo: ["openclaw": payload]) == nil)
        payload["sessionId"] = id
        payload["kind"] = "push.test"
        #expect(AgentFinishedNotification(userInfo: ["openclaw": payload]) == nil)
    }
}
