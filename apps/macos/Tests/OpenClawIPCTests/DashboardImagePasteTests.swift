import AppKit
import Foundation
import Testing
import UniformTypeIdentifiers
import WebKit
@testable import OpenClaw

@Suite(.serialized, .testWaitLimit)
@MainActor
struct DashboardImagePasteTests {
    @Test func `an HEIC screenshot reaches the focused composer as JPEG`() async throws {
        try await self.withComposer { webView in
            self.copy([(.heic, Self.heic)], for: webView)
            try #require(NSApplication.shared.sendAction(#selector(NSText.paste(_:)), to: webView, from: nil))
            #expect(try await self.nextPaste(in: webView, count: 1) == "composer image/jpeg 8x6 synthetic")

            let menu = NSMenu()
            let paste = NSMenuItem(title: "Paste", action: nil, keyEquivalent: "")
            paste.identifier = NSUserInterfaceItemIdentifier("WKMenuItemIdentifierPaste")
            menu.addItem(paste)
            webView.willOpenMenu(menu, with: NSEvent())
            menu.performActionForItem(at: 0)
            #expect(try await self.nextPaste(in: webView, count: 2) == "composer image/jpeg 8x6 synthetic")
        }
    }

    @Test(arguments: [UTType.png, .utf8PlainText])
    func `other clipboard content stays with WebKit`(_ type: UTType) async throws {
        try await self.withComposer { webView in
            self.copy([(.heic, Self.heic), (type, Data("fixture".utf8))], for: webView)
            try #require(NSApplication.shared.sendAction(#selector(NSText.paste(_:)), to: webView, from: nil))
            #expect(try await self.nextPaste(in: webView, count: 1) == "webkit")
        }
    }

    private func withComposer(_ body: (DashboardWebView) async throws -> Void) async throws {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let webView = DashboardWebView(frame: .zero, configuration: configuration)
        webView.pasteboard = .withUniqueName()
        defer { webView.pasteboard.releaseGlobally() }
        webView.loadHTMLString(Self.composerHTML, baseURL: nil)
        try await TestWait.state("composer") {
            await (try? webView.evaluateJavaScript("window.ready")) as? Bool == true
        }
        try await body(webView)
    }

    private func copy(_ representations: [(UTType, Data)], for webView: DashboardWebView) {
        let item = NSPasteboardItem()
        for (type, data) in representations {
            item.setData(data, forType: NSPasteboard.PasteboardType(type.identifier))
        }
        webView.pasteboard.clearContents()
        webView.pasteboard.writeObjects([item])
    }

    private func nextPaste(in webView: DashboardWebView, count: Int) async throws -> String? {
        try await TestWait.state("paste \(count)") {
            try await webView.evaluateJavaScript("window.pastes.length") as? Int == count
        }
        return try await webView.evaluateJavaScript("window.pastes.at(-1)") as? String
    }

    /// WebKit's own paste reads the general pasteboard, so the page only records that it happened.
    private static let composerHTML = """
    <!doctype html><body><composer-fixture></composer-fixture><script>
    window.pastes = [];
    const root = document.querySelector("composer-fixture").attachShadow({ mode: "open" });
    root.innerHTML = '<textarea id="composer"></textarea>';
    root.addEventListener("paste", async (event) => {
      event.preventDefault();
      if (event.isTrusted) return window.pastes.push("webkit");
      const target = event.composedPath()[0].id;
      const file = event.clipboardData.items[0].getAsFile();
      const image = await createImageBitmap(file);
      window.pastes.push(`${target} ${file.type} ${image.width}x${image.height} synthetic`);
    });
    root.getElementById("composer").focus();
    window.ready = true;
    </script></body>
    """

    private static let heic = Data(base64Encoded: """
    AAAAJGZ0eXBoZWljAAAAAG1pZjFNaVBybWlhZk1pSEJoZWljAAABhm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAA\
    AAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAADnBpdG0AAAAAAAEAAAAjaWluZgAAAAAAAQAAABVp\
    bmZlAgAAAAABAABodmMxAAAAAOZpcHJwAAAAxWlwY28AAAATY29scm5jbHgAAgACAAaAAAAADGNsbGkAywBAAAAAFGlzcGUAAAAA\
    AAAACAAAAAYAAAAJaXJvdAAAAAAQcGl4aQAAAAADCAgIAAAAcWh2Y0MBA3AAAACwAAAAAAAe8AD8/fj4AAALA6AAAQAXQAEMAf//\
    A3AAAAMAsAAAAwAAAwAecCShAAEAI0IBAQNwAAADALAAAAMAAAMAHqAUIEHAmw9iHuRZVNwICBgCogABAAlEAcBhcshEU2QAAAAZ\
    aXBtYQAAAAAAAAABAAEGgQIDBYaEAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAAboAAAA+AAAAAW1kYXQAAAAAAAAATgAAADooAa+i\
    +kaBfP/8ZIf/+I77L8d3vVf/gIfI+t/i/5ZI90yyZ/og+cI5xu1DrAW/1T0IvYV+CtwhJsiu
    """)!
}
