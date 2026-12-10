import Foundation
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

private actor SwitchTranscriptCache: OpenClawChatTranscriptCache {
    let read = DispatchSemaphore(value: 0)

    func loadTranscript(sessionKey: String) async -> [OpenClawChatMessage] {
        if sessionKey == "agent:main:next" { self.read.signal() }
        return []
    }

    func loadSessions() async -> [OpenClawChatSessionEntry] {
        []
    }

    func storeSessions(_: [OpenClawChatSessionEntry]) async {}
    func storeCanonicalTranscript(
        sessionKey _: String,
        agentID _: String?,
        messages _: [OpenClawChatMessage],
        canonicalMessageIdempotencyKeys _: Set<String>) async {}
}

@MainActor
final class ChatSessionSwitchCacheTests: XCTestCase {
    func testSwitchStartsTranscriptReadBeforeTheMainActorYields() {
        let cache = SwitchTranscriptCache()
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: LocalFixtureChatTransport(fixture: .appleReviewDemo),
            transcriptCache: cache)
        defer { model.detachTransport() }

        model.switchSession(to: "agent:main:next")
        // Keep this main-actor turn occupied. A read queued on it cannot signal.
        XCTAssertEqual(cache.read.wait(timeout: .now() + 2), .success)
    }
}
