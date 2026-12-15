import Foundation
import OpenClawKit
import SwiftUI
import UIKit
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
        let isolation = await GatewayRegistryTestIsolation()
        defer { isolation.restore() }
        let state = try TemporaryOpenClawState(instanceID: nonce)
        defer { state.restore() }
        let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        do {
            try await self.exercisePersonalNode(model, environment: environment, nonce: nonce)
        } catch {
            model.disconnectGateway()
            await model.waitForGatewaySessionResetIfNeeded()
            throw error
        }
        model.disconnectGateway()
        await model.waitForGatewaySessionResetIfNeeded()
    }

    private func exercisePersonalNode(
        _ model: NodeAppModel, environment: [String: String], nonce: String) async throws
    {
        let source = try XCTUnwrap(environment["OPENCLAW_PERSONAL_PROOF_SOURCE"])
        let simulator = try XCTUnwrap(environment["SIMULATOR_UDID"])
        try self.require(simulator == environment["OPENCLAW_PERSONAL_PROOF_DEVICE"])
        let url = try XCTUnwrap(URL(string: XCTUnwrap(environment["OPENCLAW_PERSONAL_PROOF_URL"])))
        try self.require(url.scheme == "ws" && url.host == "127.0.0.1")
        let session = try XCTUnwrap(environment["OPENCLAW_PERSONAL_PROOF_SESSION"])
        let deniedSession = try XCTUnwrap(environment["OPENCLAW_PERSONAL_PROOF_DENIED_SESSION"])
        try self.require(session != deniedSession)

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
        try self.require(UIDevice.current.userInterfaceIdiom == .phone)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previousKeyWindow = scene.windows.first(where: \.isKeyWindow)
        let controller = UIHostingController(rootView: Color(.systemBackground)
            .deepLinkAgentPromptAlert()
            .environment(model)
            .preferredColorScheme(.light))
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        defer {
            window.rootViewController = nil
            window.isHidden = true
            previousKeyWindow?.makeKeyAndVisible()
        }
        controller.view.setNeedsLayout()
        controller.view.layoutIfNeeded()

        for (message, destination, accepted, captureName) in [
            ("native-personal-ios", Optional<String>.none, true, "keyless-confirmation"),
            ("native-personal-ios-explicit", Optional(session), true, "explicit-confirmation"),
            ("native-personal-denied", Optional(deniedSession), false, "denied-confirmation"),
        ] {
            try await self.wait { controller.presentedViewController == nil }
            var link = URLComponents()
            link.scheme = "openclaw"
            link.host = "agent"
            link.queryItems = [URLQueryItem(name: "message", value: message)]
                + (destination.map { [URLQueryItem(name: "sessionKey", value: $0)] } ?? [])
            let linkURL = try XCTUnwrap(link.url)
            await model.handleDeepLink(url: linkURL)
            try await self.wait { model.pendingAgentDeepLinkPrompt != nil }
            let prompt = try XCTUnwrap(model.pendingAgentDeepLinkPrompt)
            try self.require(prompt.request.sessionKey == (destination ?? session))
            try await self.wait {
                guard let presented = controller.presentedViewController else { return false }
                return presented.view.window != nil && !presented.isBeingPresented && presented.transitionCoordinator == nil
            }
            let presented = try XCTUnwrap(controller.presentedViewController)
            let elements = self.accessibilityElements(in: presented.view)
            let labels = elements.compactMap(\.accessibilityLabel).joined(separator: "\n")
            let expectedBody = String(
                format: String(localized: """
                Message:
                %1$@

                Session:
                %2$@

                URL:
                %3$@
                """),
                message,
                destination ?? session,
                linkURL.absoluteString)
            try self.require(labels.contains(expectedBody))
            try self.capture(window, nonce: nonce, name: captureName)
            let runTitle = String(localized: "Run")
            let buttons = elements.filter {
                $0.accessibilityLabel == runTitle && $0.accessibilityTraits.contains(.button) &&
                    !$0.accessibilityTraits.contains(.notEnabled)
            }
            try self.require(buttons.count == 1)
            let before = model.openChatRequestID
            try self.require(buttons[0].accessibilityActivate())
            if accepted {
                try await self.wait { model.openChatRequestID == before + 1 }
            } else {
                try await self.wait {
                    ShareGatewayRelaySettings.loadLastEvent()?.contains(
                        "[INVALID_REQUEST] Session \"\(deniedSession)\" was not found.") == true
                }
            }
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

    private func accessibilityElements(in root: NSObject) -> [NSObject] {
        var seen = Set<ObjectIdentifier>()
        var result: [NSObject] = []
        func visit(_ object: NSObject) {
            guard seen.insert(ObjectIdentifier(object)).inserted else { return }
            if object.isAccessibilityElement { result.append(object) }
            if let view = object as? UIView { view.subviews.forEach(visit) }
            let count = object.accessibilityElementCount()
            if count > 0, count != NSNotFound {
                for index in 0..<count {
                    if let child = object.accessibilityElement(at: index) as? NSObject { visit(child) }
                }
            }
        }
        visit(root)
        return result
    }

    private func capture(_ window: UIWindow, nonce: String, name: String) throws {
        window.layoutIfNeeded()
        var drawn = false
        let image = UIGraphicsImageRenderer(size: window.bounds.size).image { _ in
            drawn = window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        try self.require(drawn)
        let attachment = XCTAttachment(image: image)
        attachment.name = name
        attachment.lifetime = .keepAlways
        self.add(attachment)
        let directory = try XCTUnwrap(FileManager.default.urls(
            for: .applicationSupportDirectory, in: .userDomainMask).first)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try XCTUnwrap(image.pngData()).write(
            to: directory.appendingPathComponent("personal-node-\(nonce)-\(name).png"), options: .atomic)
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
