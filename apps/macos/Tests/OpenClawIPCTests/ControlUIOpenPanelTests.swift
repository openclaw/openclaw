import AppKit
import Testing
import UniformTypeIdentifiers
import WebKit
@testable import OpenClaw

@MainActor
private final class OpenPanelRecorder: NSObject, WKUIDelegate {
    private var continuation: CheckedContinuation<NSOpenPanel, Error>?

    func panel(accept: String, in webView: WKWebView) async throws -> NSOpenPanel {
        try await withCheckedThrowingContinuation { continuation in
            self.continuation = continuation
            webView.evaluateJavaScript("""
            const input = document.createElement("input");
            input.type = "file";
            input.accept = "\(accept)";
            input.click();
            true;
            """) { _, error in
                guard let error else { return }
                self.continuation?.resume(throwing: error)
                self.continuation = nil
            }
        }
    }

    func webView(
        _: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame _: WKFrameInfo,
        completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void)
    {
        completionHandler(nil)
        self.continuation?.resume(returning: ControlUIDocumentHost.makeOpenPanel(parameters: parameters))
        self.continuation = nil
    }
}

@MainActor
struct ControlUIOpenPanelTests {
    private func allowedTypes(accept: String) async throws -> [UTType] {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let webView = WKWebView(frame: .zero, configuration: configuration)
        let recorder = OpenPanelRecorder()
        webView.uiDelegate = recorder
        return try await recorder.panel(accept: accept, in: webView).allowedContentTypes
    }

    @Test func `media input limits the native picker to images and videos`() async throws {
        let types = try await self.allowedTypes(accept: "image/*,video/*")

        for expected in [UTType.png, .jpeg, .heic, .mpeg4Movie, .quickTimeMovie] {
            #expect(types.contains(expected))
        }
        #expect(!types.contains(.pdf))
        #expect(!types.contains(.plainText))
    }

    @Test func `file input without accept leaves the native picker unrestricted`() async throws {
        #expect(try await self.allowedTypes(accept: "").isEmpty)
    }
}
