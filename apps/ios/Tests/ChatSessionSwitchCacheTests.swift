import Foundation
import GRDB
import OpenClawKit
import os
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

private struct UnansweredChatTransport: OpenClawChatTransport {
    func requestHistory(sessionKey _: String) async throws -> OpenClawChatHistoryPayload {
        try await Task.sleep(for: .seconds(3600))
        throw CancellationError()
    }

    func sendMessage(
        sessionKey _: String,
        message _: String,
        thinking _: String,
        idempotencyKey: String,
        attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        .init(runId: idempotencyKey, status: "started")
    }

    func requestHealth(timeoutMs _: Int) async throws -> Bool {
        true
    }

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        AsyncStream { $0.finish() }
    }
}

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

    func testRecentPageOnlyPaintsTheMatchingUnopenedChat() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let store = databases.store(gatewayID: "fixture")
        let row = OpenClawChatSessionEntry(key: "agent:main:recent", updatedAt: 1, sessionId: "original")
        let page = try XCTUnwrap(OpenClawChatRecentPage(row, agentID: "main", profileID: "reader", binding: "a"))
        let other = try XCTUnwrap(OpenClawChatRecentPage(row, agentID: "main", profileID: "other", binding: "a"))
        let paired = try XCTUnwrap(OpenClawChatRecentPage(row, agentID: "main", profileID: "reader", binding: "b"))
        let history = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(#"""
        {"sessionKey":"agent:main:recent","sessionId":"original","messages":[{"role":"assistant","content":"Saved"}]}
        """#.utf8))
        await store.saveRecentPage(page, history: history)
        var newer = row
        newer.updatedAt = 2
        let refresh = try XCTUnwrap(OpenClawChatRecentPage(newer, agentID: "main", profileID: "reader", binding: "a"))
        let missing = try await store.missingRecentPages([page, other, refresh])
        XCTAssertEqual(missing, [other, refresh])
        try await store.discardRecentPage(other)
        let foreign = await store.loadRecentPage(other)
        XCTAssertNil(foreign)
        let replaced = await store.recentSelection(paired)
        XCTAssertTrue(replaced.isEmpty)
        var rewound = row
        rewound.lifecycleRevision = "replacement"
        let branch = try XCTUnwrap(OpenClawChatRecentPage(rewound, agentID: "main", profileID: "reader", binding: "a"))
        let oldBranch = await store.recentSelection(branch)
        XCTAssertTrue(oldBranch.isEmpty)
        let model = OpenClawChatViewModel(
            sessionKey: "agent:main:from",
            transport: UnansweredChatTransport(),
            transcriptCache: store)
        defer { model.detachTransport() }
        model.recentPageForSelection = { key in key == refresh.key ? refresh : nil }
        model.syncSession(to: row.key)
        await model.pendingCachedSelection?.task.value
        XCTAssertEqual(model.messages.first?.content.first?.text, "Saved")
        XCTAssertTrue(model.isShowingCachedTranscript)
        let canonical = await store.loadTranscript(sessionKey: row.key)
        XCTAssertTrue(canonical.isEmpty)
        let matching = await store.recentSelection(refresh)
        XCTAssertEqual(matching.first?.content.first?.text, "Saved")
        let savedMessages = model.messages
        let hidden = GatewayResponseError(
            method: "chat.history",
            code: "INVALID_REQUEST",
            message: "Session \"agent:main:recent\" was not found.",
            details: nil)
        XCTAssertTrue(hidden.deniesChatHistory)
        XCTAssertFalse(GatewayResponseError(
            method: "chat.history",
            code: "INVALID_REQUEST",
            message: "Invalid limit",
            details: nil).deniesChatHistory)
        await model.discardDeniedRecentPage()
        XCTAssertFalse(model.isShowingCachedTranscript)
        XCTAssertFalse(model.messages.contains { $0.id == savedMessages.first?.id })
        let denied = await store.recentSelection(page)
        XCTAssertTrue(denied.isEmpty)
        let restored = OpenClawChatViewModel(
            sessionKey: row.key,
            transport: UnansweredChatTransport(),
            transcriptCache: store)
        defer { restored.detachTransport() }
        restored.confirmedRecentPage = { [weak restored] key in
            restored?.showRecentTranscript(matching, from: page)
            return key == page.key ? page : nil
        }
        await store.saveRecentPage(page, history: history)
        await restored.discardDeniedRecentPage()
        XCTAssertTrue(restored.messages.isEmpty)
        let deniedBeforeDisplay = await store.loadRecentPage(page)
        XCTAssertNil(deniedBeforeDisplay)
        await store.saveRecentPage(page, history: history)
        let empty = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(#"""
        {"sessionKey":"agent:main:recent","sessionId":"original","messages":[]}
        """#.utf8))
        await store.saveRecentPage(refresh, history: empty)
        let cleared = await store.recentSelection(page)
        XCTAssertTrue(cleared.isEmpty)
        let rechecked = try await store.missingRecentPages([refresh])
        XCTAssertTrue(rechecked.isEmpty)
        let capacity = OpenClawChatSQLiteTranscriptCache.maxCachedTranscripts
        for index in 1..<capacity {
            await store.storeHistoryPage(
                savedMessages, sessionKey: "opened-\(index)", agentID: nil, cursor: "older", depth: 0)
        }
        let higher = OpenClawChatSessionEntry(key: "agent:main:latest", updatedAt: 2, sessionId: "latest")
        let first = try XCTUnwrap(OpenClawChatRecentPage(higher, agentID: "main", profileID: "reader", binding: "a"))
        let latest = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(#"""
        {"sessionKey":"agent:main:latest","sessionId":"latest","messages":[{"role":"assistant","content":"Latest"}]}
        """#.utf8))
        let lower = OpenClawChatSessionEntry(key: "agent:main:older", updatedAt: 1, sessionId: "older")
        let next = try XCTUnwrap(OpenClawChatRecentPage(lower, agentID: "main", profileID: "reader", binding: "a"))
        let pending = try await store.missingRecentPages([first, next])
        XCTAssertEqual(pending, [first])
        await store.saveRecentPage(first, history: latest)
        let unchanged = try await store.missingRecentPages([first, next])
        XCTAssertTrue(unchanged.isEmpty)
        let retained = await store.recentSelection(first)
        XCTAssertEqual(retained.first?.content.first?.text, "Latest")
        await store.storeCanonicalTranscript(
            sessionKey: higher.key,
            agentID: nil,
            messages: savedMessages,
            canonicalMessageIdempotencyKeys: [])
        let superseded = await store.loadRecentPage(first)
        XCTAssertNil(superseded)
        await store.saveRecentPage(first, history: latest)
        await store.storeCanonicalTranscript(
            sessionKey: higher.key,
            agentID: nil,
            messages: [],
            canonicalMessageIdempotencyKeys: [])
        let afterRewind = await store.loadRecentPage(first)
        XCTAssertNil(afterRewind)
        await store.storeHistoryPage(savedMessages, sessionKey: "opened-0", agentID: nil, cursor: "older", depth: 0)
        await store.saveRecentPage(page, history: history)
        let saved = await store.loadHistoryPage(sessionKey: "opened-0", agentID: nil, cursor: "older")
        XCTAssertEqual(saved?.first?.content.first?.text, "Saved")
        let evicted = await store.loadRecentPage(page)
        XCTAssertNil(evicted)
        let full = try await store.missingRecentPages([page])
        XCTAssertTrue(full.isEmpty)
    }

    func testReplyFinishedElsewhereIsThereWhenItsChatOpens() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let store = databases.store(gatewayID: "fixture")
        let key = "agent:main:away"
        func message(_ id: String, _ role: String) -> OpenClawChatMessage {
            OpenClawChatMessage(
                role: role,
                content: [OpenClawChatMessageContent(type: "text", text: id)],
                timestamp: nil,
                transcriptMessageID: id)
        }
        await store.storeCanonicalTranscript(
            sessionKey: key,
            agentID: nil,
            messages: [message("old", "assistant"), message("question", "user"), message("tool", "toolResult")],
            canonicalMessageIdempotencyKeys: [])
        let row = OpenClawChatSessionEntry(key: key, updatedAt: 2, sessionId: "original")
        let page = try XCTUnwrap(OpenClawChatRecentPage(row, agentID: "main", profileID: "reader", binding: "a"))
        let read = try await store.missingRecentPages([page])
        XCTAssertTrue(read.isEmpty)
        let unread = try await store.missingRecentPages([page], unread: [key])
        XCTAssertEqual(unread, [page])

        let pages = [
            (["question", "answer"], ["old", "question", "tool", "answer"]),
            (["unrelated", "answer"], ["old", "question", "tool"]),
        ]
        for (ids, expected) in pages {
            let rows = ids.map { id in
                #"{"role":"\#(id == "question" ? "user" : "assistant")","content":"\#(id)","__openclaw":{"id":"\#(id)"}}"#
            }.joined(separator: ",")
            let history = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(
                #"{"sessionKey":"\#(key)","sessionId":"original","messages":[\#(rows)]}"#.utf8))
            await store.saveRecentPage(page, history: history)
            let again = try await store.missingRecentPages([page], unread: [key])
            XCTAssertTrue(again.isEmpty)
            let model = OpenClawChatViewModel(
                sessionKey: "agent:main:from",
                transport: UnansweredChatTransport(),
                transcriptCache: store)
            defer { model.detachTransport() }
            model.recentPageForSelection = { $0 == key ? page : nil }
            model.syncSession(to: key)
            await model.pendingCachedSelection?.task.value
            XCTAssertEqual(model.messages.map(\.transcriptMessageID), expected)
            guard expected.last == "answer" else { continue }

            await model.discardDeniedRecentPage()
            XCTAssertEqual(model.messages.map(\.transcriptMessageID), ["old", "question", "tool"])
            await store.saveRecentPage(page, history: history)
            var reads = 0
            model.recentPageForSelection = { _ in
                reads += 1
                return reads == 1 ? page : nil
            }
            model.syncSession(to: "agent:main:from")
            await model.pendingCachedSelection?.task.value
            reads = 0
            model.syncSession(to: key)
            await model.pendingCachedSelection?.task.value
            XCTAssertEqual(model.messages.map(\.transcriptMessageID), ["old", "question", "tool"])
        }
        let saved = await store.loadTranscript(sessionKey: key)
        XCTAssertEqual(saved.map(\.transcriptMessageID), ["old", "question", "tool"])

        try await store.discardRecentPage(page)
        for depth in 0..<8 {
            await store.storeHistoryPage(
                [message("page-\(depth)", "user")], sessionKey: key, agentID: nil, cursor: "\(depth)", depth: depth)
        }
        let paged = try await store.missingRecentPages([page], unread: [key])
        XCTAssertTrue(paged.isEmpty)

        func recent(_ key: String) throws -> OpenClawChatRecentPage {
            let row = OpenClawChatSessionEntry(key: key, updatedAt: 2, sessionId: key)
            return try XCTUnwrap(OpenClawChatRecentPage(row, agentID: "main", profileID: "reader", binding: "a"))
        }
        let long = try recent("agent:main:long")
        await store.storeHistoryPage(
            (0..<590).map { message("older-\($0)", "user") },
            sessionKey: long.key, agentID: nil, cursor: "older", depth: 0)
        for index in 0..<47 {
            await store.storeHistoryPage(
                [message("\(index)", "user")], sessionKey: "agent:main:\(index)", agentID: nil, cursor: "0", depth: 0)
        }
        let room = try await store.missingRecentPages(
            [page, long, recent("agent:main:0"), recent("agent:main:new"), recent("agent:main:newer")], unread: [key])
        XCTAssertEqual(room.map(\.key), ["agent:main:0", "agent:main:new"])
    }

    func testResetChatIsReadAheadOnlyOnce() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let store = databases.store(gatewayID: "fixture")
        let row = OpenClawChatSessionEntry(key: "agent:main:reset", updatedAt: 1, sessionId: "original")
        let page = try XCTUnwrap(OpenClawChatRecentPage(row, agentID: "main", profileID: "reader", binding: "a"))
        for hasMore in [true, false] {
            let history = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(#"""
            {"sessionKey":"agent:main:reset","sessionId":"original","hasMore":\#(hasMore),
            "messages":[{"role":"system","content":"Reset"}]}
            """#.utf8))
            await store.saveRecentPage(page, history: history)
            let missing = try await store.missingRecentPages([page])
            XCTAssertEqual(missing, hasMore ? [page] : [])
        }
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
