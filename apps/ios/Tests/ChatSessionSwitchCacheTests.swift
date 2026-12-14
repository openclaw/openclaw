import Foundation
import GRDB
import os
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

private actor SwitchTranscriptCache: OpenClawChatTranscriptCache {
    let read = DispatchSemaphore(value: 0)
    let finished = DispatchSemaphore(value: 0)
    private let store: OpenClawChatSQLiteTranscriptCache?

    init(store: OpenClawChatSQLiteTranscriptCache? = nil) {
        self.store = store
    }

    func loadTranscript(sessionKey: String) async -> [OpenClawChatMessage] {
        self.read.signal()
        defer { self.finished.signal() }
        return await self.store?.loadTranscript(sessionKey: sessionKey) ?? []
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

    func testRapidSwitchOnlyQueriesTheFinalTranscript() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let cache = SwitchTranscriptCache(store: databases.store(gatewayID: "switch-test"))
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: LocalFixtureChatTransport(fixture: .appleReviewDemo),
            transcriptCache: cache)
        defer { model.detachTransport() }

        let releaseQueue = DispatchSemaphore(value: 0)
        defer { releaseQueue.signal() }
        let reads = OSAllocatedUnfairLock(initialState: [String]())
        databases.cacheQueue.asyncWriteWithoutTransaction { db in
            db.trace { @Sendable event in
                if case let .statement(statement) = event, statement.sql.contains("FROM cached_messages") {
                    let sql = statement.expandedSQL
                    reads.withLock { $0.append(sql) }
                }
            }
            _ = releaseQueue.wait(timeout: .now() + 10)
        }

        for key in ["agent:main:a", "agent:main:b", "agent:main:a"] {
            model.switchSession(to: key)
            XCTAssertEqual(cache.read.wait(timeout: .now() + 2), .success)
        }
        releaseQueue.signal()
        for _ in 0..<3 {
            XCTAssertEqual(cache.finished.wait(timeout: .now() + 2), .success)
        }
        let executed = reads.withLock { $0 }
        XCTAssertEqual(executed.count, 1, "Only the latest selection should reach SQLite")
        XCTAssertTrue(executed.last?.contains("'agent:main:a'") == true)
    }

    func testCachedSelectionKeepsSourcePresentationUntilDestinationRowsAreReady() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let store = databases.store(gatewayID: "switch-test")
        let from = "agent:main:from"
        let to = "agent:main:to"
        let destination = OpenClawChatMessage(
            role: "assistant",
            content: [OpenClawChatMessageContent(type: "text", text: "Destination row")],
            timestamp: nil,
            transcriptMessageID: "to-row")
        await store.storeCanonicalTranscript(
            sessionKey: to, agentID: nil, messages: [destination], canonicalMessageIdempotencyKeys: [])
        let cache = SwitchTranscriptCache(store: store)
        let model = OpenClawChatViewModel(
            sessionKey: from,
            transport: LocalFixtureChatTransport(fixture: .appleReviewDemo),
            transcriptCache: cache)
        defer { model.detachTransport() }
        model.replaceMessages([OpenClawChatMessage(
            role: "user",
            content: [OpenClawChatMessageContent(type: "text", text: "Source row")],
            timestamp: nil,
            transcriptMessageID: "from-row")])
        model.input = "source draft"

        model.syncSession(to: to)
        XCTAssertEqual(cache.read.wait(timeout: .now() + 2), .success)
        XCTAssertEqual(model.sessionKey, from)
        XCTAssertEqual(model.messages.map(\.transcriptMessageID), ["from-row"])
        XCTAssertEqual(model.input, "source draft")
        await model.pendingCachedSelection?.task.value
        XCTAssertEqual(model.sessionKey, to)
        XCTAssertEqual(model.messages.map(\.transcriptMessageID), ["to-row"])
        XCTAssertEqual(model.input, "")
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
