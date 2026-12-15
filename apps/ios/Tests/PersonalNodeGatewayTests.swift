import Foundation
import OpenClawKit
import XCTest
@testable import OpenClaw

@MainActor
final class PersonalNodeGatewayTests: XCTestCase {
    private struct ProofFailure: Error {}

    func testPersonalEnrollmentAndDeepLinksAgainstGateway() async throws {
        let environment = ProcessInfo.processInfo.environment
        try XCTSkipIf(environment["OPENCLAW_PERSONAL_PROOF_NONCE"] == nil)
        let nonce = try XCTUnwrap(environment["OPENCLAW_PERSONAL_PROOF_NONCE"])
        _ = try XCTUnwrap(UUID(uuidString: nonce))
        let source = try XCTUnwrap(environment["OPENCLAW_PERSONAL_PROOF_SOURCE"])
        let simulator = try XCTUnwrap(environment["SIMULATOR_UDID"])
        try self.require(simulator == environment["OPENCLAW_PERSONAL_PROOF_DEVICE"])
        let url = try XCTUnwrap(URL(string: XCTUnwrap(environment["OPENCLAW_PERSONAL_PROOF_URL"])))
        try self.require(url.scheme == "ws" && url.host == "127.0.0.1")
        let session = try XCTUnwrap(environment["OPENCLAW_PERSONAL_PROOF_SESSION"])
        let deniedSession = try XCTUnwrap(environment["OPENCLAW_PERSONAL_PROOF_DENIED_SESSION"])
        try self.require(session != deniedSession)

        let isolation = await GatewayRegistryTestIsolation()
        defer { isolation.restore() }
        let state = try TemporaryOpenClawState(instanceID: nonce)
        defer { state.restore() }
        let model = NodeAppModel()
        defer { model.disconnectGateway() }
        let stableID = "manual|127.0.0.1|\(try XCTUnwrap(url.port))"
        let tokens = try CloudflareAccessTestTokens()
        let application = try CloudflareAccessTestTokens.application()
        let principal = try CloudflareAccessPrincipal.verified(from: tokens.session(
            subject: "personal-proof", application: application))
        let binding = GatewayAccessDeviceAuthBindingStore.shared
        try self.require(!binding.allowsStoredDeviceAuth(
            entry: binding.storedDeviceAuth(role: "node", gatewayID: stableID, profile: .primary),
            principal: principal, gatewayID: stableID, role: "node", profile: .primary,
            fallbackAllowed: true))
        let authorization = GatewayIngressAuthorization(
            origin: application.origin, principal: principal, revision: 1, registrationID: UUID(),
            headers: { _ in [:] }, isCurrent: { true }, dashboardCookie: { _ in nil },
            checkResponse: { _ in }, load: { request, operation in try await operation(request) })
        model.applyGatewayConnectConfig(GatewayConnectConfig(
            url: url,
            stableID: stableID,
            tls: GatewayTLSParams(required: false, expectedFingerprint: nil, allowTOFU: false, storeKey: nil),
            token: nil,
            bootstrapToken: nil,
            password: nil,
            nodeOptions: GatewayConnectOptions(
                role: "node",
                scopes: [],
                caps: ["camera"],
                commands: ["camera.snap"],
                permissions: ["camera": false],
                clientId: "openclaw-ios",
                clientMode: "node",
                clientDisplayName: "Personal iPhone proof",
                deviceAuthGatewayID: stableID),
            ingressAuthorization: authorization))
        try await self.wait { model.gatewayConnected && model.isOperatorGatewayConnected }
        model.openChat(sessionKey: session)

        // The real app owner resolves and sends each link; no request-handler override is installed.
        for (message, destination, accepted) in [
            ("native-personal-ios", Optional<String>.none, true),
            ("native-personal-ios-explicit", Optional(session), true),
            ("native-personal-denied", Optional(deniedSession), false),
        ] {
            var link = URLComponents()
            link.scheme = "openclaw"
            link.host = "agent"
            link.queryItems = [URLQueryItem(name: "message", value: message)]
                + (destination.map { [URLQueryItem(name: "sessionKey", value: $0)] } ?? [])
            await model.handleDeepLink(url: try XCTUnwrap(link.url))
            try await self.wait { model.pendingAgentDeepLinkPrompt != nil }
            let prompt = try XCTUnwrap(model.pendingAgentDeepLinkPrompt)
            try self.require(prompt.request.sessionKey == (destination ?? session))
            let before = model.openChatRequestID
            await model.approvePendingAgentDeepLinkPrompt()
            try self.require(model.openChatRequestID == before + (accepted ? 1 : 0))
            try self.require(model.pendingAgentDeepLinkPrompt == nil)
            try self.require(model.gatewayConnected && model.isOperatorGatewayConnected)
            if !accepted {
                try self.require(ShareGatewayRelaySettings.loadLastEvent()?.contains(
                    "[INVALID_REQUEST] Session \"\(deniedSession)\" was not found.") == true)
            }
        }

        let directory = try XCTUnwrap(FileManager.default.urls(
            for: .applicationSupportDirectory, in: .userDomainMask).first)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let receipt: [String: String] = [
            "nonce": nonce, "source": source, "simulator": simulator,
            "outcome": "personal-enrollment", "platform": "ios",
        ]
        try JSONSerialization.data(withJSONObject: receipt).write(
            to: directory.appendingPathComponent("personal-node-\(nonce).json"), options: .atomic)
    }

    private func require(
        _ condition: Bool,
        file: StaticString = #filePath,
        line: UInt = #line) throws
    {
        guard condition else {
            XCTFail("Personal-node proof invariant failed", file: file, line: line)
            throw ProofFailure()
        }
    }

    private func wait(_ condition: @escaping @MainActor () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(30)
        while Date() < deadline {
            if condition() { return }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        try self.require(false)
    }
}
