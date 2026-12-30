import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw

@Suite(.serialized, .testWaitLimit) struct GatewayStatusBuilderTests {
    @Test @MainActor func `connected node does not report disconnected operator chat as connected`() {
        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        appModel.apply(.connected(GatewaySessionInfo(serverName: "gateway.example.com")), to: .node, route: nil)

        #expect(GatewayStatusBuilder.build(appModel: appModel) == .connected)
        #expect(GatewayStatusBuilder.buildChat(appModel: appModel) == .disconnected)
        let stableID = "bonjour|connected"
        appModel.connectedGatewayID = stableID
        let generation = appModel.beginGatewayConnectAttempt(userInitiated: true)
        appModel.failGatewayLookup(stableID: stableID, expectedGeneration: generation)
        let status = GatewayStatusBuilder.reconnectSource(appModel: appModel, stableID: stableID)
        #expect(status.displayState == .connected)
        #expect(status.offersReconnect(operatorConnected: appModel.isOperatorGatewayConnected))
    }

    @Test @MainActor func `a dropped node socket reconnects, and chat follows it without an operator`() async throws {
        try await GatewaySessionPauseTests.withFixtureGateway { server, appModel in
            try await TestWait.observed("node connected") { appModel.gatewayConnected }
            // The fixture issues no operator credential, so no operator loop runs, as in bootstrap pairing.
            #expect(appModel.connection.operator == .idle)
            let stableID = try #require(appModel.connectedGatewayID)
            #expect(GatewayStatusBuilder.reconnectSource(appModel: appModel, stableID: stableID)
                .displayState == .connected)
            #expect(GatewayStatusBuilder.buildChat(appModel: appModel) == .disconnected)

            server.closeConnection(at: 0)
            try await TestWait.observed("node dropped") { !appModel.gatewayConnected }

            // GatewayChannel reconnects the socket; no surface may flash Offline meanwhile.
            #expect(appModel.connection.node == .connecting(reconnect: true))
            #expect(GatewayStatusBuilder.build(appModel: appModel) == .connecting)
            #expect(GatewayStatusBuilder.buildChat(appModel: appModel) == .connecting)
        }
    }

    @Test @MainActor func `an operator pause shows on the operator row while the node stays up`() throws {
        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        appModel.apply(.connected(GatewaySessionInfo(serverName: "gateway.example.com")), to: .node, route: nil)
        let problem = try #require(GatewayConnectionProblemMapper.map(error: GatewayConnectAuthError(
            message: "too many failed authentication attempts",
            detailCode: "AUTH_RATE_LIMITED",
            canRetryWithDeviceToken: false)))

        appModel.applyOperatorGatewayConnectionProblem(problem, route: nil)

        #expect(appModel.operatorStatusText == problem.localizedStatusText)
    }

    @Test @MainActor func `an unmapped node connect error shows its cause without pausing`() {
        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }

        let stableID = "manual|gateway.example.com|443"
        appModel.connectedGatewayID = stableID
        let problem = appModel._test_applyNodeGatewayConnectionError(URLError(.badServerResponse))
        let status = GatewayStatusBuilder.reconnectSource(appModel: appModel, stableID: stableID)
        #expect(status.statusText == "Invalid Gateway response")
        #expect(problem.localizedMessage == "Check the saved Gateway address and try again.")

        #expect(GatewayStatusBuilder.build(appModel: appModel) == .error)
        #expect(GatewayConnectionIssue.detect(problem: appModel.lastGatewayProblem) != .none)
        #expect(!problem.pauseReconnect)
        #expect(appModel.connection.node == .connecting(reconnect: true))
    }

    @Test @MainActor func `a reconnecting operator leaves the gateway online and chat connecting`() {
        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        appModel.apply(.connected(GatewaySessionInfo(serverName: "gateway.example.com")), to: .node, route: nil)
        appModel.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)

        appModel.apply(.dropped, to: .operator, route: nil)

        #expect(GatewayStatusBuilder.build(appModel: appModel) == .connected)
        #expect(GatewayStatusBuilder.buildChat(appModel: appModel) == .connecting)
        #expect(appModel.connection.operator == .connecting(reconnect: true))
        let stableID = "manual|gateway.example.com|443"
        appModel.connectedGatewayID = stableID
        func status() -> GatewayStatusSource {
            GatewayStatusBuilder.reconnectSource(appModel: appModel, stableID: stableID)
        }
        #expect(status().displayState == .connecting)
        let problem = GatewayConnectionProblem.handshakeFailure(NSError(domain: "Gateway", code: 1))
        appModel.apply(.failed(problem), to: .operator, route: nil)
        appModel.apply(.attemptStarted, to: .operator, route: nil)
        #expect(status().statusText == "Invalid Gateway response")
        #expect(problem.localizedMessage == "Check the saved Gateway address and try again.")
        #expect(GatewayStatusBuilder.buildChat(appModel: appModel) == .connecting)
        appModel.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        #expect(status().displayState == .connected)
        #expect(!status().offersReconnect(operatorConnected: appModel.isOperatorGatewayConnected))
    }

    @Test func `an action notice stays readable while the node is connected`() {
        let connection = GatewayConnection(
            node: .connected(GatewaySessionInfo(serverName: "gateway.example.com")),
            operator: .connected(GatewaySessionInfo()))
        let notice = "Could not remove offline data for this gateway"

        let source = GatewayStatusBuilder.source(
            for: connection.node,
            connection: connection,
            lastGatewayProblem: nil,
            progress: nil,
            notice: notice)

        #expect(source.statusText == notice)
        #expect(source.displayState == .connected)
    }

    @Test(arguments: [nil, "gateway.example.com"] as [String?])
    func `paused problem keeps error status`(_ gatewayServerName: String?) {
        let problem = GatewayConnectionProblem(
            kind: .pairingRequired,
            owner: .gateway,
            title: "Pairing required",
            message: "Approve this device before reconnecting.",
            requestId: "req-123",
            retryable: false,
            pauseReconnect: true)
        let state = GatewayStatusBuilder.build(
            connection: GatewayConnection(
                node: gatewayServerName.map { .connected(GatewaySessionInfo(serverName: $0)) } ?? .paused(problem),
                operator: .paused(problem)),
            lastGatewayProblem: nil,
            progress: nil)

        #expect(state == .error)
    }

    @Test(arguments: [nil, "gateway.example.com"] as [String?])
    func `transient problem keeps error status while reconnecting`(_ gatewayServerName: String?) {
        let state = GatewayStatusBuilder.build(
            connection: GatewayConnection(
                node: gatewayServerName.map { .connected(GatewaySessionInfo(serverName: $0)) }
                    ?? .connecting(reconnect: true)),
            lastGatewayProblem: GatewayConnectionProblem(
                kind: .timeout,
                owner: .network,
                title: "Connection timed out",
                message: "The gateway did not respond before the connection timed out.",
                retryable: true,
                pauseReconnect: false),
            progress: nil)

        #expect(state == .error)
    }

    @Test func `chat agent badge rejects placeholder question mark`() {
        #expect(AgentIdentityPresentation.badge(avatarText: " 🦞 ", displayName: "Agent Smith") == "🦞")
        #expect(AgentIdentityPresentation.badge(avatarText: "?", displayName: "Agent Smith") == "AS")
        #expect(AgentIdentityPresentation.badge(avatarText: "   ", displayName: "Agent Smith") == "AS")
        #expect(AgentIdentityPresentation.badge(avatarText: nil, displayName: "Agent Smith") == "AS")
    }

    @Test func `pinned attachment displays its captured gateway owner`() {
        #expect(ChatProTab.presentationGatewayState(
            current: .connected,
            isAttachmentOwnerPinned: true,
            capturedOwnerID: "gateway-a",
            currentOwnerID: "gateway-b") == .disconnected)
        #expect(ChatProTab.presentationGatewayState(
            current: .connected,
            isAttachmentOwnerPinned: true,
            capturedOwnerID: "gateway-a",
            currentOwnerID: "gateway-a") == .connected)
        #expect(ChatProTab.presentationGatewayState(
            current: .connected,
            isAttachmentOwnerPinned: false,
            capturedOwnerID: "gateway-a",
            currentOwnerID: "gateway-b") == .connected)
    }
}
