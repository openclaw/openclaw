import Foundation
import Testing
@testable import OpenClaw

/// WebKit navigation waits have no deadline of their own; this limit bounds a lost signal.
@Suite(.timeLimit(.minutes(10)))
@MainActor
struct SettingsHubDashboardErrorTests {
    @Test func `a plain Gateway error hands its status to the Settings host until Reload`() async throws {
        let server = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [])
        server.httpResponse = { _ in
            .init(
                status: 404,
                headers: ["Content-Type": "text/plain", "Cache-Control": "no-store"],
                body: Data("Not Found".utf8))
        }
        defer { server.stop() }
        let url = try #require(URL(string: "http://127.0.0.1:\(server.port)/settings"))
        let fixture = DashboardResponseFixture(url: url)
        _ = try await fixture.load()

        #expect(fixture.compatibility.loadError == .http(404))
        fixture.compatibility.reload()
        #expect(fixture.compatibility.loadError == nil)
        try await TestWait.state("settings error response connection to close") {
            server.activeConnectionCount == 0
        }
    }
}
