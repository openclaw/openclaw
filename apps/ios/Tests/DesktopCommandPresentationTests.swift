import OpenClawProtocol
import Testing
import UIKit
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
struct DesktopCommandPresentationTests {
    @Test
    func `desktop events match the canonical main owner without accepting another session`() async throws {
        let registryIsolation = await GatewayRegistryTestIsolation()
        defer { registryIsolation.restore() }
        let appModel = NodeAppModel()
        appModel.chatPresentation.sync(appModel: appModel)
        let model = try #require(appModel.chatPresentation.viewModel)
        model.syncSession(to: "main")
        model.sessionDefaults = OpenClawChatSessionsDefaults(
            model: nil, contextTokens: nil, mainSessionKey: "agent:main:main")
        #expect(model.activeAgentId == nil)
        #expect(UIApplication.shared.applicationState == .active)

        func event(session: String, open: Bool, agentID: String = "main") -> EventFrame {
            EventFrame(type: "event", event: "ui.command", payload: AnyCodable([
                "sessionKey": session,
                "agentId": agentID,
                "command": [
                    "kind": "panel", "panel": "desktop", "open": open,
                    "environmentId": "node:exact-node",
                ],
            ]))
        }

        for session in ["agent:other:main", "agent:main:another-session"] {
            await appModel.handleOperatorGatewayServerEvent(event(session: session, open: true))
            #expect(appModel.pendingDesktopCommand == nil)
        }
        await appModel.handleOperatorGatewayServerEvent(event(session: "agent:main:main", open: true))
        let opening = try #require(appModel.pendingDesktopCommand)
        #expect(opening.open)
        #expect(opening.sourceID == "node:exact-node")
        #expect(opening.sessionKey == "agent:main:main")
        appModel.pendingDesktopCommand = nil
        await appModel.handleOperatorGatewayServerEvent(event(session: "agent:main:main", open: false))
        #expect(appModel.pendingDesktopCommand?.open == false)

        model.syncActiveAgentId("research")
        model.syncSession(to: "global")
        for open in [true, false] {
            appModel.pendingDesktopCommand = nil
            await appModel.handleOperatorGatewayServerEvent(event(session: "global", open: open, agentID: "other"))
            #expect(appModel.pendingDesktopCommand == nil)
            await appModel.handleOperatorGatewayServerEvent(event(session: "global", open: open, agentID: "research"))
            #expect(appModel.pendingDesktopCommand?.open == open)
        }
    }
}
