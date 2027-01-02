import Foundation
import Testing
@testable import OpenClaw

/// WebKit navigation waits have no deadline of their own; this limit bounds a lost signal.
@Suite(.timeLimit(.minutes(10)))
@MainActor
struct AuthenticatedControlUIDocumentTests {
    @Test func `hub HTTP failures expose recovery instead of a blank document`() async throws {
        let server = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [])
        server.httpResponse = { _ in
            .init(status: 503, headers: ["Content-Type": "text/plain"], body: Data("Unavailable".utf8))
        }
        defer { server.stop() }
        let state = AuthenticatedControlUIDocumentState()
        let url = try #require(URL(string: "http://127.0.0.1:\(server.port)/focus/desktop"))
        let fixture = DashboardResponseFixture(url: url, documentState: state, usesEmbedCompatibility: false)
        defer { fixture.stop() }

        let text = try await fixture.load()
        #expect(text == nil)
        #expect(state.phase == .failed)
        #expect(state.failureMessage?.contains("503") == true)
    }

    @Test func `hub recovery leaves an HTML proxy sign-in response visible`() async throws {
        let server = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [])
        server.httpResponse = { _ in
            .init(
                status: 403,
                headers: ["Content-Type": "text/html"],
                body: Data("<!doctype html><html><body>Test sign-in page</body></html>".utf8))
        }
        defer { server.stop() }
        let state = AuthenticatedControlUIDocumentState()
        let url = try #require(URL(string: "http://127.0.0.1:\(server.port)/focus/desktop"))
        let fixture = DashboardResponseFixture(url: url, documentState: state, usesEmbedCompatibility: false)
        defer { fixture.stop() }

        let text = try await fixture.load()
        #expect(try #require(text).contains("Test sign-in page"))
        try await TestWait.state("proxy sign-in page") { state.phase == .ready }
    }

    @Test func `explicit reload recovers a terminated hub on the same web view`() async throws {
        let server = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [])
        server.httpResponse = { _ in
            .init(
                headers: ["Content-Type": "text/html", "Cache-Control": "no-store"],
                body: Data("""
                <!doctype html><openclaw-app><main class="connect-splash--skeleton"></main></openclaw-app>
                <script>window.openclawControlUi = {snapshot: () => ({ready: true})}</script>
                """.utf8))
        }
        defer { server.stop() }
        let state = AuthenticatedControlUIDocumentState()
        let url = try #require(URL(string: "http://127.0.0.1:\(server.port)/focus/desktop"))
        let fixture = DashboardResponseFixture(url: url, documentState: state, usesEmbedCompatibility: false)
        defer { fixture.stop() }
        _ = try await fixture.load()
        #expect(state.phase == .loading)
        try await fixture.showPendingBoard()
        try await TestWait.state("board checked") { fixture.boardWasChecked }
        #expect(state.phase == .loading)
        try await fixture.showDesktop()
        try await TestWait.state("Desktop opens") { state.phase == .ready }

        // Inject only the WebKit process-termination callback, then use the production reload path.
        fixture.terminateDocument()
        #expect(state.phase == .failed)
        #expect(server.requests.filter { $0.target == "/focus/desktop" }.count == 1)
        try await fixture.reload()
        #expect(state.phase == .loading)
        try await fixture.showLegacyConnectionPage()
        try await TestWait.state("legacy connection page opens") { state.phase == .ready }
        #expect(server.requests.filter { $0.target == "/focus/desktop" }.count == 2)

        for alert in [
            #"<section id="openclaw-mount-fallback" role="alert"><button id="openclaw-mount-retry">Try again</button></section>"#,
            #"<div id="openclaw-style-error" role="alert"><button>Reload</button></div>"#,
        ] {
            try await fixture.reload()
            #expect(state.phase == .loading)
            try await fixture.showDocumentRecovery(alert)
            try await TestWait.state("document recovery is accessible") { state.phase == .ready }
        }
    }
}
