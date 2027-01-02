import AppKit
import Foundation
import Testing
import WebKit
@testable import OpenClaw

@Suite(.serialized, .testWaitLimit)
@MainActor
struct DashboardSessionShortcutDeliveryTests {
    @Test func `first tab reaches skip link after showing preloaded dashboard`() async throws {
        _ = AppKitTestSupport.application
        let server = try await DashboardHTTPFixture.start(html: """
        <!doctype html><a id="skip" href="#main">Skip to main content</a>
        <main id="main" tabindex="-1"><button>Next</button></main>
        """)
        defer { server.stop() }
        let controller = DashboardWindowController(
            url: server.url(), auth: .unauthenticated, websiteDataStore: .nonPersistent(),
            windowAutosaveName: "", requestBrowserProfileImportOffer: { _ in false })
        defer { controller.closeDashboard() }
        controller.update(url: server.url(), auth: .unauthenticated)
        try await DashboardTestWait.document(controller)
        controller.show()
        let window = try #require(controller.window)
        #expect(try await controller.webView.evaluateJavaScript(
            "document.activeElement === document.body") as? Bool == true)
        let tab = try #require(NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: window.windowNumber, context: nil, characters: "\t", charactersIgnoringModifiers: "\t",
            isARepeat: false, keyCode: 48))
        window.sendEvent(tab)
        try await TestWait.state("first Tab leaves the document body") {
            try await controller.webView.evaluateJavaScript("document.activeElement !== document.body") as? Bool == true
        }
        #expect(try await controller.webView.evaluateJavaScript("document.activeElement.id") as? String == "skip")
    }

    @Test(arguments: [("o", UInt16(31)), ("a", UInt16(0))], ["body", "composer"])
    func `session chords reach the focused body and composer through the dashboard window`(
        chord: (key: String, keyCode: UInt16), target: String) async throws
    {
        _ = AppKitTestSupport.application
        let server = try await DashboardHTTPFixture.start(
            html: """
            <!doctype html><html><body id="body" tabindex="-1">
            <textarea id="composer">Unchanged draft</textarea>
            <script>
            window.keyEvents = [];
            document.addEventListener('keydown', event => {
              window.keyEvents.push({
                key: event.key, code: event.code, target: event.target.id,
                meta: event.metaKey, shift: event.shiftKey, control: event.ctrlKey,
                alt: event.altKey, repeated: event.repeat, trusted: event.isTrusted
              });
              event.preventDefault();
            });
            </script></body></html>
            """,
            contentSecurityPolicy: "default-src 'none'; script-src 'unsafe-inline'")
        defer { server.stop() }
        let auth = DashboardWindowAuth.unauthenticated
        let controller = DashboardWindowController(
            url: server.url(), auth: auth, websiteDataStore: .nonPersistent(),
            windowAutosaveName: "", requestBrowserProfileImportOffer: { _ in false })
        defer { controller.closeDashboard() }
        controller.show(url: server.url(), auth: auth)
        try await DashboardTestWait.document(controller, "session shortcut document")
        let window = try #require(controller.window)
        try #require(window.makeFirstResponder(controller.webView))
        // JavaScript only selects and observes focus; it never constructs or dispatches a key event.
        let focused = try await controller.webView.evaluateJavaScript("""
        document.getElementById('\(target)').focus();
        document.activeElement.id;
        """) as? String
        try #require(focused == target)
        let responder = try #require(window.firstResponder as? NSView)
        try #require(responder === controller.webView || responder.isDescendant(of: controller.webView))
        #expect(try await self.keyEvents(in: controller.webView).isEmpty)

        let event = try #require(NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: [.command, .shift],
            timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: window.windowNumber,
            context: nil,
            characters: chord.key.uppercased(),
            charactersIgnoringModifiers: chord.key.uppercased(),
            isARepeat: false,
            keyCode: chord.keyCode))
        // The accessory test runner has no app event loop or stable global key window.
        // Keep key-equivalent and responder dispatch on this owned window, as the close-shortcut
        // tests do. This covers neither NSApplication/menu dispatch nor physical keyboard input.
        if !window.performKeyEquivalent(with: event) {
            window.sendEvent(event)
        }
        try await TestWait.state("\(chord.key) delivery to \(target)") {
            try await !self.keyEvents(in: controller.webView).isEmpty
        }
        let observed = try await self.keyEvents(in: controller.webView)
        #expect(observed == [KeyObservation(
            key: chord.key.uppercased(), code: "Key\(chord.key.uppercased())", target: target,
            meta: true, shift: true, control: false, alt: false, repeated: false, trusted: true)])
        #expect(try await controller.webView.evaluateJavaScript(
            "document.getElementById('composer').value") as? String == "Unchanged draft")
    }

    private struct KeyObservation: Decodable, Equatable {
        let key: String
        let code: String
        let target: String
        let meta: Bool
        let shift: Bool
        let control: Bool
        let alt: Bool
        let repeated: Bool
        let trusted: Bool
    }

    private func keyEvents(in webView: WKWebView) async throws -> [KeyObservation] {
        let json = try #require(try await webView.evaluateJavaScript("JSON.stringify(window.keyEvents)") as? String)
        return try JSONDecoder().decode([KeyObservation].self, from: Data(json.utf8))
    }

    @Test(arguments: ["previous", "next"])
    func `native session menu commands reach the loaded dashboard`(direction: String) async throws {
        _ = AppKitTestSupport.application
        let server = try await DashboardHTTPFixture.start(
            html: """
            <!doctype html><body><script>
            window.observed = [];
            for (const direction of ['previous', 'next']) {
              window.addEventListener('openclaw:native-' + direction + '-session', () => {
                window.observed.push(direction);
              });
            }
            window.__OPENCLAW_NATIVE_COMMANDS_READY__ = true;
            </script></body>
            """,
            contentSecurityPolicy: "default-src 'none'; script-src 'unsafe-inline'")
        defer { server.stop() }
        let auth = DashboardWindowAuth.unauthenticated
        let controller = DashboardWindowController(
            url: server.url(),
            auth: auth,
            websiteDataStore: .nonPersistent(),
            windowAutosaveName: "",
            requestBrowserProfileImportOffer: { _ in false })
        defer { controller.closeDashboard() }
        controller.show(url: server.url(), auth: auth)
        try await DashboardTestWait.document(controller, "session menu command document")
        controller.dispatchNativeCommand(direction == "previous" ? .previousSession : .nextSession)
        try await TestWait.state("session menu command delivery") {
            try await controller.webView.evaluateJavaScript("window.observed.join(',')") as? String == direction
        }
    }
}
