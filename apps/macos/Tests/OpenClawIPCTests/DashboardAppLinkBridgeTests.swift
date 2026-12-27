import AppKit
import Foundation
import Testing
import WebKit
@testable import OpenClaw

@MainActor
private final class DashboardAppLinkRecorder: NSObject, WKScriptMessageHandler {
    var urls: [String] = []
    var lastMessage: WKScriptMessage?
    let received = AsyncTestGate()
    var childMessage: WKScriptMessage?

    func userContentController(_: WKUserContentController, didReceive message: WKScriptMessage) {
        #expect(message.world === DashboardAppLinkMessageHandler.world)
        guard message.frameInfo.isMainFrame else {
            self.childMessage = message
            return
        }
        if let url = message.body as? String { self.urls.append(url) }
        self.lastMessage = message
        self.received.open()
    }
}

@Suite(.serialized, .testWaitLimit)
@MainActor
struct DashboardAppLinkBridgeTests {
    @Test(arguments: ["_self", "_blank"], ["openclaw://dashboard", "onepassword://example-approval"])
    func `native app-link activation is isolated from page scripts`(_ target: String, _ link: String) async throws {
        let server = try await DashboardHTTPFixture.start(
            html: "<html><body><a id='launch' href='\(link)' target='\(target)'>Open</a></body></html>",
            contentSecurityPolicy: "default-src 'none'; frame-src 'self'")
        defer { server.stop() }
        let auth = DashboardWindowAuth.unauthenticated
        let store = DashboardBrowserSessionStore(dataStore: .nonPersistent())
        let controller = DashboardWindowController(
            url: server.url(), auth: auth, websiteDataStore: store.dataStore,
            browserSessionLease: store.lease(for: nil),
            windowAutosaveName: "", requestBrowserProfileImportOffer: { _ in false })
        defer { controller.closeDashboard() }
        // Observe the production listener at its native sink without launching
        // app-wide navigation. The page handler and user-script setup stay real.
        let messages = controller.webView.configuration.userContentController
        let recorder = DashboardAppLinkRecorder()
        messages.removeScriptMessageHandler(
            forName: DashboardAppLinkMessageHandler.name,
            contentWorld: DashboardAppLinkMessageHandler.world)
        messages.add(
            recorder,
            contentWorld: DashboardAppLinkMessageHandler.world,
            name: DashboardAppLinkMessageHandler.name)
        controller.show(url: server.url(), auth: auth)
        try await DashboardTestWait.document(controller, "app-link document")
        #expect(controller.canDeliverNativeCommands)
        let pageHasHandler = try await controller.webView.callAsyncJavaScript(
            "return typeof window.webkit.messageHandlers.openclawAppLink !== 'undefined';",
            in: nil, contentWorld: .page) as? Bool
        #expect(pageHasHandler == false)
        let isolatedHasHandler = try await controller.webView.callAsyncJavaScript(
            "return typeof window.webkit.messageHandlers.openclawAppLink !== 'undefined';",
            in: nil, contentWorld: DashboardAppLinkMessageHandler.world) as? Bool
        #expect(isolatedHasHandler == true)

        try await controller.webView.evaluateJavaScript("document.getElementById('launch').click()")
        #expect(recorder.urls.isEmpty)
        try await controller.webView.evaluateJavaScript("document.getElementById('launch').focus()")
        let window = try #require(controller.window)
        window.makeFirstResponder(controller.webView)
        let enter = try #require(NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: window.windowNumber,
            context: nil,
            characters: "\r",
            charactersIgnoringModifiers: "\r",
            isARepeat: false,
            keyCode: 36))
        controller.webView.keyDown(with: enter)
        await recorder.received.wait()
        try Task.checkCancellation()
        #expect(recorder.urls == [link])
        guard link.hasPrefix("onepassword:") else { return }
        let message = try #require(recorder.lastMessage)
        var launched: [URL] = []
        controller.openApprovalLink = { launched.append($0) }
        controller.receiveAppLinkMessage(message)
        #expect(launched.map(\.absoluteString) == [link])
        if target == "_self" {
            // A same-origin child passes the URL check, but cannot own a dashboard action.
            messages.addUserScript(WKUserScript(
                source: "if (window !== top) window.webkit.messageHandlers.openclawAppLink.postMessage('\(link)');",
                injectionTime: .atDocumentEnd,
                forMainFrameOnly: false,
                in: DashboardAppLinkMessageHandler.world))
            try await controller.webView.evaluateJavaScript("""
                const child = document.createElement('iframe');
                child.src = '/child';
                document.body.append(child);
                """)
            try await TestWait.state("same-origin child message") { recorder.childMessage != nil }
            let child = try #require(recorder.childMessage)
            #expect(ControlUIDocumentHost.isTrustedLinkSource(child.frameInfo.request.url, dashboardURL: server.url()))
            #expect(child.body as? String == link)
            controller.receiveAppLinkMessage(child)
            #expect(launched.count == 1)
            controller.receiveAppLinkMessage(message)
            #expect(launched.count == 2)
            let cleanup = store.invalidate()
            #expect(controller.isWindowOpen)
            #expect(!controller.documentHost.hasCurrentBrowserSession)
            controller.receiveAppLinkMessage(message)
            #expect(launched.count == 2)
            try await cleanup.value
        } else {
            _ = controller.detachWindowForReplacement()
            controller.receiveAppLinkMessage(message)
            #expect(launched.count == 1)
        }
    }
}
