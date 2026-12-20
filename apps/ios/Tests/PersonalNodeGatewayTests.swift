import Foundation
import OpenClawKit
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
        let source = try XCTUnwrap(environment["OPENCLAW_PERSONAL_PROOF_SOURCE"])
        let simulator = try XCTUnwrap(environment["SIMULATOR_UDID"])
        try self.require(simulator == environment["OPENCLAW_PERSONAL_PROOF_DEVICE"])
        try self.require(UIDevice.current.userInterfaceIdiom == .phone)
        let session = try XCTUnwrap(environment["OPENCLAW_PERSONAL_PROOF_SESSION"])
        let deniedSession = try XCTUnwrap(environment["OPENCLAW_PERSONAL_PROOF_DENIED_SESSION"])
        try self.require(!session.isEmpty && !deniedSession.isEmpty && session != deniedSession)
        let config = try self.proofConfig(environment: environment, nonce: nonce)
        let urlTypes = try XCTUnwrap(Bundle.main.object(forInfoDictionaryKey: "CFBundleURLTypes") as? [[String: Any]])
        let appType = try XCTUnwrap(urlTypes.first { $0["CFBundleURLName"] as? String == "ai.openclawfoundation.app" })
        let schemes = try XCTUnwrap(appType["CFBundleURLSchemes"] as? [String])
        try self.require(schemes == ["openclaw-debug"])
        let scheme = schemes[0]

        try await self.wait { self.foregroundWindow() != nil }
        let window = try XCTUnwrap(self.foregroundWindow())
        let root = try XCTUnwrap(window.rootViewController)
        let model = try XCTUnwrap(OpenClawAppModelRegistry.appModel)
        func idleHost() -> Bool {
            model.activeGatewayConnectConfig == nil && model.connectedGatewayID == nil &&
                !model.isLocalGatewayFixtureEnabled && !model.hasSavedActiveGateway &&
                !model.gatewayConnected && !model.isOperatorGatewayConnected &&
                !model.hasGatewaySessionResetInFlight && model.pendingAgentDeepLinkPrompt == nil &&
                self.foregroundWindow() === window && window.rootViewController === root &&
                root.presentedViewController == nil && OpenClawAppModelRegistry.appModel === model
        }
        let defaults = UserDefaults.standard
        let launch = defaults.volatileDomain(forName: UserDefaults.argumentDomain)
        try self.require(environment["XCTestConfigurationFilePath"] != nil &&
            launch["gateway.preferredStableID"] as? String == config.stableID &&
            !defaults.bool(forKey: "gateway.autoconnect"))
        try self.require(idleHost() && GatewaySettingsStore.loadGatewayRegistry().entries.isEmpty &&
            ShareGatewayRelaySettings.loadConfig() == nil)
        let preferenceKeys = [
            "gateway.autoconnect", "gateway.onboardingComplete", "gateway.hasConnectedOnce",
            "onboarding.completed", "onboarding.last_success_time",
        ]
        let bundleID = try XCTUnwrap(Bundle.main.bundleIdentifier)
        let saved = defaults.persistentDomain(forName: bundleID)?.filter { preferenceKeys.contains($0.key) } ?? [:]
        let savedFocus = GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: config.stableID)
        defer {
            for key in preferenceKeys {
                if let value = saved[key] {
                    defaults.set(value, forKey: key)
                } else {
                    defaults.removeObject(forKey: key)
                }
            }
            GatewaySettingsStore.saveGatewayFocusedChatSessionKey(stableID: config.stableID, sessionKey: savedFocus)
        }
        let isolation = await GatewayRegistryTestIsolation()
        defer { isolation.restore() }
        try self.require(idleHost())
        let state = try TemporaryOpenClawState(instanceID: nonce)
        defer { state.restore() }
        let statePath = try XCTUnwrap(ProcessInfo.processInfo.environment["OPENCLAW_STATE_DIR"])
        try self.require(DeviceIdentityStore.stateDirectoryURL.standardizedFileURL ==
            URL(fileURLWithPath: statePath, isDirectory: true).standardizedFileURL)
        try self.require(DeviceIdentityStore.loadOrCreatePersisted(profile: .primary) != nil)
        for role in ["operator", "node"] {
            try self.require(GatewayAccessDeviceAuthBindingStore.shared.storedDeviceAuth(
                role: role, gatewayID: config.stableID, profile: .primary) == nil)
        }

        model.applyGatewayConnectConfig(config)
        @MainActor func joinedReset() async {
            if model.activeGatewayConnectConfig?.hasSameConnectionInputs(as: config) == true {
                model.disconnectGateway()
            }
            await model.waitForGatewaySessionResetIfNeeded()
        }
        do {
            try await self.wait { model.gatewayConnected && model.isOperatorGatewayConnected }
            try self.require(model.activeGatewayConnectConfig?.hasSameConnectionInputs(as: config) == true)
            model.openChat(sessionKey: session)
            try await self.wait {
                model.chatSessionKey == session && model.chatPresentation.viewModel?.sessionKey == session &&
                    root.presentedViewController == nil &&
                    self.visibleComposer(in: root.view, window: window)
            }
            try await self.confirmLinks(
                model: model, window: window, root: root, config: config, scheme: scheme,
                session: session, deniedSession: deniedSession, nonce: nonce)
        } catch {
            await joinedReset()
            throw error
        }
        await joinedReset()
        try self.require(model.activeGatewayConnectConfig == nil && !model.hasGatewaySessionResetInFlight)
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

    private func proofConfig(environment: [String: String], nonce: String) throws -> GatewayConnectConfig {
        let url = try XCTUnwrap(URL(string: XCTUnwrap(environment["OPENCLAW_PERSONAL_PROOF_URL"])))
        let port = try XCTUnwrap(url.port)
        try self.require(url.absoluteString == "wss://127.0.0.1:\(port)" && (1...65535).contains(port))
        let stableID = "manual|127.0.0.1|\(port)"
        let fingerprint = try XCTUnwrap(environment["OPENCLAW_PERSONAL_PROOF_FINGERPRINT"])
        try self.require(fingerprint.utf8.count == 64 && fingerprint.utf8.allSatisfy {
            (48...57).contains($0) || (97...102).contains($0)
        })
        let application = try CloudflareAccessApplication(
            origin: CloudflareAccessOrigin(url),
            issuer: CloudflareAccessJWT.issuer(authDomain: "example.cloudflareaccess.com"),
            audience: nonce)
        guard let token = environment["OPENCLAW_PERSONAL_PROOF_TOKEN"],
              let jwks = environment["OPENCLAW_PERSONAL_PROOF_JWKS"] else { throw ProofFailure() }
        let session: CloudflareAccessSession
        do {
            try CloudflareAccessJWT.verify(token, jwks: Data(jwks.utf8))
            let claims = try CloudflareAccessJWT.appClaims(token, application: application)
            guard claims.sub == "personal-proof" else { throw ProofFailure() }
            session = CloudflareAccessSession(
                application: application, subject: claims.sub, token: token,
                expiresAt: Date(timeIntervalSince1970: claims.exp))
        } catch {
            throw ProofFailure()
        }
        let authorization = try GatewayIngressAuthorization(
            origin: application.origin, principal: CloudflareAccessPrincipal.verified(from: session),
            revision: 1, registrationID: UUID(),
            headers: { target in
                guard let value = session.authorizationHeader(for: target) else {
                    throw CloudflareAccessError.invalidSession
                }
                return ["Cf-Access-Token": value]
            },
            isCurrent: { session.authorizationHeader(for: url) != nil }, dashboardCookie: { _ in nil },
            checkResponse: { _ in }, load: { request, operation in try await operation(request) })
        return GatewayConnectConfig(
            url: url,
            stableID: stableID,
            tls: GatewayTLSParams(required: true, expectedFingerprint: fingerprint, allowTOFU: false, storeKey: nil),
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
            ingressAuthorization: authorization)
    }

    private func confirmLinks(
        model: NodeAppModel, window: UIWindow, root: UIViewController, config: GatewayConnectConfig,
        scheme: String, session: String, deniedSession: String, nonce: String) async throws
    {
        let generation = model.gatewayConnectGeneration
        func sameHostAndRoute() -> Bool {
            OpenClawAppModelRegistry.appModel === model && self.foregroundWindow() === window &&
                window.rootViewController === root && root.viewIfLoaded?.window === window &&
                model.activeGatewayConnectConfig?.hasSameConnectionInputs(as: config) == true &&
                model.gatewayConnectGeneration == generation && model.connectedGatewayID == config.stableID &&
                model.gatewayConnected && model.isOperatorGatewayConnected && model.chatSessionKey == session
        }
        var nodeRoute: GatewayNodeSessionRoute?
        var promptIDs = Set<String>()
        for (message, destination, accepted, captureName) in [
            ("native-personal-ios", Optional<String>.none, true, "keyless-confirmation"),
            ("native-personal-ios-explicit", Optional(session), true, "explicit-confirmation"),
            ("native-personal-denied", Optional(deniedSession), false, "denied-confirmation"),
        ] {
            try await self.wait { root.presentedViewController == nil }
            try self.require(sameHostAndRoute() && model.pendingAgentDeepLinkPrompt == nil)
            var link = URLComponents()
            link.scheme = scheme
            link.host = "agent"
            link.queryItems = [URLQueryItem(name: "message", value: message)]
                + (destination.map { [URLQueryItem(name: "sessionKey", value: $0)] } ?? [])
            let linkURL = try XCTUnwrap(link.url)
            let before = model.openChatRequestID
            try self.require(await UIApplication.shared.open(linkURL))
            try await self.wait { model.pendingAgentDeepLinkPrompt?.urlPreview == linkURL.absoluteString }
            let prompt = try XCTUnwrap(model.pendingAgentDeepLinkPrompt)
            let route = try XCTUnwrap(prompt.nodeRoute)
            if let nodeRoute { try self.require(route == nodeRoute) }
            nodeRoute = route
            let sessionKey = destination ?? session
            try self.require(promptIDs.insert(prompt.id).inserted && prompt.messagePreview == message &&
                prompt.request.message == message && prompt.request.sessionKey == sessionKey)
            try await self.wait {
                guard let alert = root.presentedViewController else { return false }
                return self.alertIsVisible(alert, window: window)
            }
            let alert = try XCTUnwrap(root.presentedViewController)
            let elements = self.accessibilityElements(in: alert.view)
            let labels = elements.compactMap(\.accessibilityLabel)
            let expectedBody = String(
                format: String(localized: """
                Message:
                %1$@

                Session:
                %2$@

                URL:
                %3$@
                """),
                message, sessionKey, linkURL.absoluteString)
            try self.require(labels.contains(expectedBody) && labels.contains(String(localized: "Run OpenClaw agent?")))
            let run = try self.alertButton(named: String(localized: "Run"), in: elements, alert: alert, window: window)
            _ = try self.alertButton(named: String(localized: "Cancel"), in: elements, alert: alert, window: window)
            let denial = "[INVALID_REQUEST] Session \"\(deniedSession)\" was not found."
            try self.require(ShareGatewayRelaySettings.loadLastEvent()?.contains(denial) != true)
            try self.require(sameHostAndRoute() && model.pendingAgentDeepLinkPrompt?.id == prompt.id &&
                model.openChatRequestID == before)
            try self.capture(window, nonce: nonce, name: captureName)
            try self.require(self.alertIsVisible(alert, window: window) && root.presentedViewController === alert &&
                run.accessibilityActivate())
            if accepted {
                try await self.wait { model.openChatRequestID == before + 1 }
            } else {
                try await self.wait { ShareGatewayRelaySettings.loadLastEvent()?.contains(denial) == true }
            }
            try self.require(model.openChatRequestID == before + (accepted ? 1 : 0) &&
                model.pendingAgentDeepLinkPrompt == nil && sameHostAndRoute())
        }
    }

    private func foregroundWindow() -> UIWindow? {
        guard UIApplication.shared.applicationState == .active else { return nil }
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .filter { $0.activationState == .foregroundActive }
            .flatMap(\.windows)
            .filter { $0.isKeyWindow && !$0.isHidden && $0.alpha > 0 && $0.windowLevel == .normal }
        return windows.count == 1 ? windows[0] : nil
    }

    private func visibleComposer(in view: UIView, window: UIWindow) -> Bool {
        guard !view.isHidden, view.alpha > 0, view.window === window else { return false }
        if view.accessibilityIdentifier == "chat-message-input", !view.bounds.isEmpty,
           window.bounds.intersects(view.convert(view.bounds, to: window)) { return true }
        return view.subviews.contains { self.visibleComposer(in: $0, window: window) }
    }

    private func alertIsVisible(_ alert: UIViewController, window: UIWindow) -> Bool {
        self.foregroundWindow() === window && alert.viewIfLoaded?.window === window &&
            alert.presentedViewController == nil && !alert.isBeingPresented && !alert.isBeingDismissed &&
            alert.transitionCoordinator == nil && !alert.view.isHidden && alert.view.alpha > 0
    }

    private func alertButton(
        named name: String, in elements: [NSObject], alert: UIViewController, window: UIWindow) throws -> NSObject
    {
        let screen = try XCTUnwrap(window.windowScene?.screen)
        let buttons = elements.filter {
            guard $0.accessibilityLabel == name, $0.accessibilityTraits.contains(.button),
                  !$0.accessibilityTraits.contains(.notEnabled) else { return false }
            let point = window.convert($0.accessibilityActivationPoint, from: screen.coordinateSpace)
            guard window.bounds.contains(point), let hit = window.hitTest(point, with: nil) else { return false }
            return hit.isDescendant(of: alert.view)
        }
        try self.require(buttons.count == 1)
        return buttons[0]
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

    private func wait(
        file: StaticString = #filePath, line: UInt = #line,
        _ condition: @MainActor () -> Bool) async throws
    {
        let deadline = Date().addingTimeInterval(30)
        while Date() < deadline {
            if condition() { return }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        try self.require(false, file: file, line: line)
    }
}
