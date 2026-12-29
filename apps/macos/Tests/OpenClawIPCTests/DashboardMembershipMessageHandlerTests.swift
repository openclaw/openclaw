import AppKit
import Foundation
import Testing
import WebKit
@testable import OpenClaw

@Suite(.serialized, .testWaitLimit)
@MainActor
struct DashboardMembershipMessageHandlerTests {
    @Test func `only the live operator dashboard main frame can request a membership proof`() async throws {
        _ = AppKitTestSupport.application
        let server = try await DashboardHTTPFixture.start(
            html: "<!doctype html><script>window.__OPENCLAW_NATIVE_COMMANDS_READY__ = true</script><body>Ready",
            contentSecurityPolicy: "default-src 'none'; frame-src 'self'; script-src 'unsafe-inline'")
        defer { server.stop() }
        let store: WKContentRuleListStore = .default()
        let identifier = "test.membership.\(UUID().uuidString)"
        defer { store.removeContentRuleList(forIdentifier: identifier) { _ in } }
        let rule = try await store.compileContentRuleList(
            forIdentifier: identifier,
            encodedContentRuleList: MacOpenClawIDDashboardProxy.cookieRules(for: server.url()))
        let auth = DashboardWindowAuth.browserIdentity(gatewayUrl: server.websocketURL().absoluteString)
        let controller = DashboardWindowController(
            url: server.url(),
            auth: auth,
            websiteDataStore: .nonPersistent(),
            cookieRule: rule,
            membershipSigner: { statement in
                #expect(statement == Data("fixture".utf8))
                return Data(#"{"ed25519":"ed","mlDsa87":"ml"}"#.utf8)
            },
            windowAutosaveName: "",
            requestBrowserProfileImportOffer: { _ in false })
        defer { controller.closeDashboard() }
        controller.show(url: controller.currentURL, auth: auth)
        try await waitForNativeDashboardDocument(controller)
        try await TestWait.state("dashboard shell") { controller.canDispatchNativeCommands }
        let proof = try await controller.webView.callAsyncJavaScript(
            """
            return await window.webkit.messageHandlers.openclawIdSignMembership.postMessage('fixture');
            """,
            arguments: [:],
            in: nil,
            contentWorld: .page)
        #expect(proof as? [String: String] == ["ed25519": "ed", "mlDsa87": "ml"])
        let denied = try await controller.webView.callAsyncJavaScript(
            """
            return await new Promise(resolve => {
              window.finishMembershipTest = resolve;
              const frame = document.createElement('iframe');
              frame.srcdoc = '<script>window.webkit.messageHandlers.openclawIdSignMembership.postMessage("subframe")' +
                '.then(() => parent.finishMembershipTest(false), () => parent.finishMembershipTest(true));</script>';
              document.body.append(frame);
            });
            """,
            arguments: [:],
            in: nil,
            contentWorld: .page)
        #expect(denied as? Bool == true)
        controller.documentHost.retireDocument()
        let retired = try await controller.webView.callAsyncJavaScript(
            """
            return await window.webkit.messageHandlers.openclawIdSignMembership.postMessage('retired')
              .then(() => false, () => true);
            """,
            arguments: [:],
            in: nil,
            contentWorld: .page)
        #expect(retired as? Bool == true)
    }
}
