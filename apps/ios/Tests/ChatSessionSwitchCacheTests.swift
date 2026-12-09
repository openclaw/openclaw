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
    func testPersistTranscriptUsesLatestNonemptyLeafEntryID() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        let store = databases.store(gatewayID: "fixture-gateway")
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: LocalFixtureChatTransport(fixture: .appleReviewDemo),
            transcriptCache: SwitchTranscriptCache(),
            outbox: store)
        defer { model.detachTransport() }
        let session = model.currentSessionSnapshot()
        let scope = try XCTUnwrap(model.outboxBranchScope(for: session))

        func persist(_ entryIDs: [String?]) async -> String? {
            model.persistTranscriptToCache(
                session: session,
                messages: entryIDs.map {
                    OpenClawChatMessage(role: "assistant", content: [], timestamp: nil, transcriptMessageID: $0)
                },
                canonicalMessageIdempotencyKeys: [])
            await model.pendingCacheWriteTask?.value
            return await store.branchState(for: scope)?.lastActiveLeafEntryID
        }

        let fullHistory = (0..<199).map { Optional("old-\($0)") }
        let lastLeaf = await persist(fullHistory + [" leaf-last "])
        XCTAssertEqual(lastLeaf, "leaf-last")
        let precedingLeaf = await persist(Array(fullHistory.dropLast(2)) + [" leaf-before-empty ", " ", nil])
        XCTAssertEqual(precedingLeaf, "leaf-before-empty")
        let missingLeaf = await persist(Array(repeating: nil, count: 200))
        XCTAssertEqual(missingLeaf, "leaf-before-empty")
    }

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
