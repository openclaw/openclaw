import Foundation
import Testing
@testable import OpenClaw

@Suite
@MainActor
struct AppNavigationWindowCommandsTests {
    @Test func `new window target follows the frontmost gateway and falls back to catalog order`() {
        let entries = [
            self.entry("primary", isPrimary: true),
            self.entry("profile:studio"),
        ]
        #expect(
            AppNavigationActions.newWindowTarget(entries: entries, preferred: .profile("studio")) ==
                .profile("studio"))
        #expect(AppNavigationActions.newWindowTarget(entries: entries, preferred: .local) == .primary)
        #expect(AppNavigationActions.newWindowTarget(entries: [], preferred: .primary) == nil)
    }

    private func entry(_ id: String, isPrimary: Bool = false) -> DashboardGatewayEntry {
        DashboardGatewayEntry(
            id: id,
            name: id,
            kind: "remote",
            isPrimary: isPrimary,
            canPromote: false,
            health: .unknown)
    }
}
