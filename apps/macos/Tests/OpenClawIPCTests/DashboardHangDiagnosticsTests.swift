import ConcurrencyExtras
import Foundation
import Testing
import WebKit
@testable import OpenClaw

@Suite(.serialized)
@MainActor
struct DashboardHangDiagnosticsTests {
    @Test func `unresponsive dashboard content captures once per cooldown and keeps the page`() async throws {
        let server = try await DashboardHTTPFixture.start()
        defer { server.stop() }
        let reports = LockIsolated<[DashboardHangReport]>([])
        let clock = LockIsolated(Date(timeIntervalSince1970: 1_000_000))
        let controller = DashboardWindowController(
            url: server.url(),
            auth: .unauthenticated,
            websiteDataStore: .nonPersistent(),
            windowAutosaveName: "",
            requestBrowserProfileImportOffer: { _ in false })
        defer { controller.closeDashboard() }
        controller.hangDiagnostics = DashboardHangDiagnostics(
            collect: { report in
                reports.withValue { $0.append(report) }
                return nil
            },
            now: { clock.value })
        let tokenURL = server.url("/?session=abc#token=secret")
        controller.show(url: tokenURL, auth: .unauthenticated)
        try await waitForNativeDashboardDocument(controller)
        let pid = try #require(DashboardHangDiagnostics.webContentPID(of: controller.webView))

        // WebKit dispatches the private selector; call it the same way.
        let selector = NSSelectorFromString("_webViewWebProcessDidBecomeUnresponsive:")
        #expect(controller.responds(to: selector))
        controller.perform(selector, with: controller.webView)
        try await TestWait.state("hang capture collected") { reports.value.count == 1 }
        let report = try #require(reports.value.first)
        #expect(report.pid == pid)
        #expect(!report.pageURL.contains("secret"))
        #expect(!report.pageURL.contains("session"))
        #expect(report.pageURL.hasPrefix(server.url().absoluteString))

        // Repeated reports within the cooldown, and from another WebView, do not capture.
        controller.perform(selector, with: controller.webView)
        controller.perform(selector, with: WKWebView())
        controller.perform(NSSelectorFromString("_webViewWebProcessDidBecomeResponsive:"), with: controller.webView)
        clock.withValue { $0 += DashboardHangDiagnostics.cooldown - 1 }
        controller.perform(selector, with: controller.webView)
        clock.withValue { $0 += 2 }
        controller.perform(selector, with: controller.webView)
        try await TestWait.state("capture after cooldown") { reports.value.count == 2 }
        #expect(reports.value.count == 2)

        // Diagnostics only: the same content process still serves the page.
        #expect(DashboardHangDiagnostics.webContentPID(of: controller.webView) == pid)
        #expect(!controller.isShowingFailurePage)
    }

    @Test func `redacted page URL drops credentials query and fragment`() {
        let url = URL(string: "https://user:pass@gw.example:8443/control/chat?token=abc#token=def")
        #expect(DashboardHangDiagnostics.redactedURLString(url) == "https://gw.example:8443/control/chat")
        #expect(DashboardHangDiagnostics.redactedURLString(nil) == "unknown")
    }
}
