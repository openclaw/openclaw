import AppKit
import Foundation
import Testing
import WebKit
@testable import OpenClaw

@Suite(.serialized, .testWaitLimit)
@MainActor
struct DashboardCloseShortcutTests {
    @Test func `command T requests one new tab while the native browser has focus`() async throws {
        let server = try await DashboardHTTPFixture.start()
        defer { server.stop() }
        let controller = self.makeController(server: server)
        defer { controller.closeDashboard() }
        try await controller.waitForDocumentLoad()
        let window = try #require(controller.window)
        try await controller.webView.evaluateJavaScript("""
        window.tabRequests = 0;
        window.addEventListener('openclaw:native-new-browser-tab', () => window.tabRequests++);
        """)
        try controller.nativeBrowser.open(tabId: "first", url: #require(URL(string: "about:blank")), sessionKey: "")
        try controller.nativeBrowser.present(
            scope: "panel", tabId: "first", rect: DashboardBrowserRect(x: 0, y: 0, width: 300, height: 200),
            visible: true)
        #expect(window.makeFirstResponder(try #require(controller.nativeBrowser.webView(for: "first"))))
        for held in [false, true] {
            let event = try #require(NSEvent.keyEvent(
                with: .keyDown, location: .zero, modifierFlags: .command,
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                context: nil, characters: "t", charactersIgnoringModifiers: "t", isARepeat: held, keyCode: 17))
            #expect(window.performKeyEquivalent(with: event))
        }
        try await TestWait.state("new browser tab command") {
            try await controller.webView.evaluateJavaScript("window.tabRequests") as? Int == 1
        }
    }

    @Test func `command W routes native browser focus to the visible presenting panel`() async throws {
        let previousMenu = self.installCloseMenu()
        defer { NSApp.mainMenu = previousMenu }
        let server = try await DashboardHTTPFixture.start()
        defer { server.stop() }
        let controller = self.makeController(server: server)
        defer { controller.closeDashboard() }
        try await controller.waitForDocumentLoad()
        let window = try #require(controller.window)
        try await controller.webView.evaluateJavaScript("""
        window.closeScope = null;
        window.addEventListener('openclaw:native-close-focused-panel', event => {
          window.closeScope = event.detail?.browserScope;
          event.preventDefault();
        });
        """)
        try controller.nativeBrowser.open(tabId: "focused", url: #require(URL(string: "about:blank")), sessionKey: "")
        let browser = try #require(controller.nativeBrowser.webView(for: "focused"))
        let rect = DashboardBrowserRect(x: 100, y: 100, width: 300, height: 200)
        try controller.nativeBrowser.present(scope: "older-panel", tabId: "focused", rect: rect, visible: true)
        try controller.nativeBrowser.present(scope: "visible-panel", tabId: "focused", rect: rect, visible: true)
        #expect(window.makeFirstResponder(browser))

        try self.pressCommandW(in: window)
        try await TestWait.state("visible panel close scope") {
            try await controller.webView.evaluateJavaScript("window.closeScope") as? String == "visible-panel"
        }
        #expect(window.isVisible)
        controller.nativeBrowser.releaseScope("visible-panel")
        try self.pressCommandW(in: window)
        try await TestWait.state("older panel close scope") {
            try await controller.webView.evaluateJavaScript("window.closeScope") as? String == "older-panel"
        }
        #expect(window.isVisible)
    }

    @Test(arguments: ["w", "ц", ","])
    func `command W lets the focused panel close before the native window`(_ baseCharacter: String) async throws {
        let previousMenu = self.installCloseMenu()
        defer { NSApp.mainMenu = previousMenu }
        let server = try await DashboardHTTPFixture.start()
        defer { server.stop() }
        let controller = self.makeController(server: server)
        defer { controller.closeDashboard() }
        try await controller.waitForDocumentLoad()
        let window = try #require(controller.window)
        try await controller.webView.evaluateJavaScript("""
        window.panelOpen = true;
        window.addEventListener('openclaw:native-close-focused-panel', event => {
          if (!window.panelOpen) return;
          window.panelOpen = false;
          event.preventDefault();
        });
        """)

        try self.pressCommandW(in: window, baseCharacter: baseCharacter)
        try await TestWait.state("focused panel close") {
            if !window.isVisible {
                return true
            }
            return try await controller.webView.evaluateJavaScript("window.panelOpen") as? Bool == false
        }
        #expect(window.isVisible)
        #expect(try await controller.webView.evaluateJavaScript("window.panelOpen") as? Bool == false)

        // With no panel claiming the next command, ordinary window closing remains available.
        try self.pressCommandW(in: window, baseCharacter: baseCharacter)
        try await TestWait.state("unclaimed shortcut window close") { !window.isVisible }
    }

    @Test func `traffic light closes the window without asking the focused panel`() async throws {
        let previousMenu = self.installCloseMenu()
        defer { NSApp.mainMenu = previousMenu }
        let server = try await DashboardHTTPFixture.start()
        defer { server.stop() }
        let controller = self.makeController(server: server)
        defer { controller.closeDashboard() }
        try await controller.waitForDocumentLoad()
        try await controller.webView.evaluateJavaScript("""
        window.addEventListener('openclaw:native-close-focused-panel', event => event.preventDefault());
        """)
        let window = try #require(controller.window)
        try #require(window.isVisible)
        try #require(window.standardWindowButton(.closeButton)).performClick(nil)
        #expect(!window.isVisible)
    }

    @Test func `command W on an unavailable dashboard still closes the window`() async throws {
        let previousMenu = self.installCloseMenu()
        defer { NSApp.mainMenu = previousMenu }
        let controller = try DashboardWindowController(
            url: #require(URL(string: "about:blank")),
            auth: DashboardWindowAuth.unauthenticated,
            websiteDataStore: .nonPersistent(),
            windowAutosaveName: "",
            requestBrowserProfileImportOffer: { _ in false })
        defer { controller.closeDashboard() }
        controller.showFailure(title: "Unavailable", message: "Offline")
        let window = try #require(controller.window)
        try #require(window.isVisible)
        try self.pressCommandW(in: window)
        try await TestWait.state("unavailable dashboard window close") { !window.isVisible }
        #expect(!window.isVisible)
    }

    @Test func `close window command closes the window without asking the focused panel`() async throws {
        let server = try await DashboardHTTPFixture.start()
        defer { server.stop() }
        let controller = self.makeController(server: server)
        defer { controller.closeDashboard() }
        try await controller.waitForDocumentLoad()
        let window = try #require(controller.window)
        try await controller.webView.evaluateJavaScript("""
        window.addEventListener('openclaw:native-close-focused-panel', event => event.preventDefault());
        """)
        AppNavigationActions.closeWindow(keyWindow: window, mainWindow: nil)
        try await TestWait.state("close window command") { !window.isVisible }
        #expect(!window.isVisible)
    }

    @Test func `close window command closes the focused window rather than the main window`() async throws {
        let server = try await DashboardHTTPFixture.start()
        defer { server.stop() }
        let controller = self.makeController(server: server)
        defer { controller.closeDashboard() }
        try await controller.waitForDocumentLoad()
        let dashboard = try #require(controller.window)
        let panel = NSWindow(
            contentRect: NSRect(x: 100, y: 100, width: 240, height: 120),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false)
        panel.isReleasedWhenClosed = false
        panel.orderFront(nil)
        defer { panel.close() }
        AppNavigationActions.closeWindow(keyWindow: panel, mainWindow: dashboard)
        try await TestWait.state("focused window close") { !panel.isVisible }
        #expect(!panel.isVisible)
        #expect(dashboard.isVisible)
    }

    private func installCloseMenu() -> NSMenu? {
        _ = AppKitTestSupport.application
        let previous = NSApp.mainMenu
        let menu = NSMenu()
        let file = menu.addItem(withTitle: "File", action: nil, keyEquivalent: "")
        file.submenu = NSMenu(title: "File")
        file.submenu?.addItem(
            withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        NSApp.mainMenu = menu
        return previous
    }

    private func makeController(server: DashboardHTTPFixture) -> DashboardWindowController {
        _ = AppKitTestSupport.application
        let controller = DashboardWindowController(
            url: server.url(),
            auth: DashboardWindowAuth.unauthenticated,
            websiteDataStore: .nonPersistent(),
            windowAutosaveName: "",
            requestBrowserProfileImportOffer: { _ in false })
        controller.update(
            url: server.url(), auth: DashboardWindowAuth.unauthenticated)
        controller.show()
        return controller
    }

    private func pressCommandW(in window: NSWindow, baseCharacter: String = "w") throws {
        // The accessory test runner has no app event loop to establish a key window.
        // Give its Close menu the same target AppKit resolves in the running app.
        let close = try #require(NSApp.mainMenu?.item(withTitle: "File")?.submenu?.item(withTitle: "Close Window"))
        close.target = window
        let event = try #require(NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: .command,
            timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: window.windowNumber,
            context: nil,
            characters: "w",
            charactersIgnoringModifiers: baseCharacter,
            isARepeat: false,
            keyCode: 13))
        // Command-remapped layouts translate characters but retain their base glyph
        // in charactersIgnoringModifiers. AppKit tries the window before the menu.
        if !window.performKeyEquivalent(with: event) {
            #expect(NSApp.sendAction(#selector(NSWindow.performClose(_:)), to: window, from: nil))
        }
    }
}
