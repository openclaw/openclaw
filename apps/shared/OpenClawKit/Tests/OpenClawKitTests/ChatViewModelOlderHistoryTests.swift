import Foundation
import OpenClawKit
import os
import Testing
@testable import OpenClawChatUI

private actor OlderHistoryCursorLog {
    private(set) var cursors: [String] = []
    private var newestReads = 0

    func append(_ cursor: String) {
        self.cursors.append(cursor)
    }

    func nextNewestRead() -> Int {
        defer { self.newestReads += 1 }
        return self.newestReads
    }
}

/// Holds older-page reads in flight until the test releases them.
private actor OlderHistoryGate {
    private var isOpen = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func wait() async {
        guard !self.isOpen else { return }
        await withCheckedContinuation { self.waiters.append($0) }
    }

    func open() {
        self.isOpen = true
        self.waiters.forEach { $0.resume() }
        self.waiters = []
    }
}

private func historyRow(_ text: String, id: String? = nil, seq: Int, timestamp: Double? = nil) -> AnyCodable {
    var metadata: [String: Any] = ["seq": seq]
    if let id { metadata["id"] = id }
    return AnyCodable([
        "role": "assistant",
        "content": [["type": "text", "text": text]],
        "timestamp": timestamp ?? Double(seq * 1000),
        "__openclaw": metadata,
    ])
}

private func historyQuestion(_ text: String, seq: Int) -> AnyCodable {
    AnyCodable([
        "role": "user", "content": [["type": "text", "text": text]],
        "timestamp": seq * 1000, "__openclaw": ["id": "m\(seq)", "seq": seq],
    ])
}

private func historyPage(
    _ messages: [AnyCodable],
    olderCursor: String? = nil,
    hasMore: Bool? = nil) -> OpenClawChatHistoryPayload
{
    OpenClawChatHistoryPayload(
        sessionKey: "main",
        sessionId: "sess-main",
        messages: messages,
        thinkingLevel: "off",
        olderCursor: olderCursor,
        hasMore: hasMore ?? (olderCursor != nil))
}

struct ChatViewModelOlderHistoryTests {
    /// `newest` answers newest-page reads in order (the last one repeats); `older` answers cursor reads.
    @MainActor
    private func fixture(
        newest: [OpenClawChatHistoryPayload],
        older: [String: OpenClawChatHistoryPayload],
        gate: OlderHistoryGate? = nil,
        cache: OpenClawChatSQLiteTranscriptCache? = nil) -> (OlderHistoryCursorLog, OpenClawChatViewModel)
    {
        let log = OlderHistoryCursorLog()
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { _, cursor in
            guard let cursor else {
                let read = await log.nextNewestRead()
                return newest[min(read, newest.count - 1)]
            }
            await log.append(cursor)
            await gate?.wait()
            guard let page = older[cursor] else { throw URLError(.badServerResponse) }
            return page
        })
        return (log, OpenClawChatViewModel(sessionKey: "main", transport: transport, transcriptCache: cache))
    }

    @MainActor
    private static func texts(_ model: OpenClawChatViewModel) -> [String] {
        model.messages.flatMap { $0.content.compactMap(\.text) }
    }

    enum PageChange: CaseIterable {
        case removeB, removeC, insertAnotherB, evictB
    }

    @Test(arguments: PageChange.allCases) @MainActor
    func `recalling a provisional prompt tracks its occurrence through revalidation`(change: PageChange) async throws {
        try await self.checkProvisionalRecall(change: change, latestIsQuestion: true)
    }

    @Test @MainActor
    func `confirming older prompts keeps the selection below an assistant-only page`() async throws {
        try await self.checkProvisionalRecall(change: .removeC, latestIsQuestion: false)
    }

    @MainActor
    private func checkProvisionalRecall(change: PageChange, latestIsQuestion: Bool) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let cache = databases.store(gatewayID: "gateway")
        let older = [historyQuestion("A", seq: 1), historyQuestion("B", seq: 2), historyQuestion("C", seq: 3)]
        let latest = latestIsQuestion
            ? historyQuestion("latest", seq: 105)
            : historyRow("latest", id: "m105", seq: 105)
        var confirmed = older
        switch change {
        case .removeB: confirmed.remove(at: 1)
        case .removeC: confirmed.remove(at: 2)
        case .insertAnotherB: confirmed.append(historyQuestion("B", seq: 4))
        case .evictB: confirmed += (4...103).map { historyQuestion("extra \($0)", seq: $0) }
        }
        await cache.storeHistoryPage(
            OpenClawChatViewModel.decodeMessages(older),
            sessionKey: "main",
            agentID: nil,
            cursor: "page",
            depth: 0)
        let gate = OlderHistoryGate()
        let (_, reader) = self.fixture(
            newest: [historyPage([latest], olderCursor: "page")],
            older: ["page": historyPage(confirmed)],
            gate: gate,
            cache: cache)
        defer { reader.detachTransport() }
        try #require(await reader.refreshHistoryAfterRun().applied)
        let load = Task { await reader.loadOlderHistory() }
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(3)
        while reader.messages.count == 1, clock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(Self.texts(reader) == ["A", "B", "C", "latest"])
        reader.input = "draft"
        for expected in latestIsQuestion ? ["latest", "C", "B"] : ["C", "B"] {
            let recalled = reader.recallPreviousInput(caretOnFirstLine: true)
            #expect(recalled)
            #expect(reader.input == expected)
        }
        let selected = reader.messages.first { $0.content.first?.text == "B" }?.id
        await gate.open()
        #expect(await load.value)
        if change == .removeC || change == .insertAnotherB {
            #expect(reader.input == "B")
            #expect(reader.messages.contains { $0.id == selected && $0.content.first?.text == "B" })
            if change == .removeC, latestIsQuestion {
                #expect(reader.recallNextInput())
                #expect(reader.input == "latest")
                #expect(reader.recallPreviousInput(caretOnFirstLine: true))
                #expect(reader.input == "B")
            }
            #expect(reader.recallPreviousInput(caretOnFirstLine: true))
            #expect(reader.input == "A")
            var path = change == .insertAnotherB ? ["B", "C", "B"] : ["B"]
            if latestIsQuestion { path.append("latest") }
            path.append("draft")
            for expected in path {
                let moved = reader.recallNextInput()
                #expect(moved)
                #expect(reader.input == expected)
            }
        }
        #expect(reader.input == "draft")
        await reader.pendingCacheWriteTask?.value
    }

    @Test(arguments: [1, 200]) @MainActor
    func `revalidating an earlier page keeps prompt order and a clean second open`(repetitions: Int) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        let cache = databases.store(gatewayID: "gateway")
        let links = String(repeating: "https://example.org/apps/chat/old/page/01/part/2 ", count: repetitions)
        let prefix = (1...49).map { historyRow(links, id: "m\($0)", seq: $0) }
        let older = prefix + [historyQuestion("old?", seq: 50), historyQuestion("deleted?", seq: 51)]
        let newest = [historyPage([historyQuestion("latest?", seq: 52)], olderCursor: "page")]
        await cache.storeHistoryPage(
            OpenClawChatViewModel.decodeMessages(older),
            sessionKey: "main",
            agentID: nil,
            cursor: "page",
            depth: 0)
        let gate = OlderHistoryGate()
        let (_, reader) = self.fixture(
            newest: newest,
            older: ["page": historyPage(prefix + [historyQuestion("corrected?", seq: 50)])],
            gate: gate,
            cache: cache)
        try #require(await reader.refreshHistoryAfterRun().applied)
        let load = Task { await reader.loadOlderHistory() }
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(3)
        while reader.messages.count == 1, clock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(reader.messages.count == 52)
        #expect(await reader.refreshHistoryAfterRun().applied)
        await reader.pendingCacheWriteTask?.value
        await gate.open()
        #expect(await load.value)
        #expect(reader.messages.count == 51)
        #expect(Array(Self.texts(reader).suffix(2)) == ["corrected?", "latest?"])
        #expect(reader.recallPreviousInput(caretOnFirstLine: true))
        #expect(reader.input == "latest?")
        #expect(reader.recallPreviousInput(caretOnFirstLine: true))
        #expect(reader.input == "corrected?")
        #expect(!reader.recallPreviousInput(caretOnFirstLine: true))
        reader.detachTransport()
        try databases.close()

        let reopened = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? reopened.close() }
        let (_, returning) = self.fixture(newest: newest, older: [:], cache: reopened.store(gatewayID: "gateway"))
        defer { returning.detachTransport() }
        returning.paintFromCacheIfNeeded(session: returning.currentSessionSnapshot())
        await returning.transcriptCacheReadTask?.value
        #expect(Self.texts(returning) == ["latest?"])
        try #require(await returning.refreshHistoryAfterRun().applied)
        #expect(await returning.loadOlderHistory())
        #expect(returning.olderHistoryLoadFailed)
        #expect(returning.messages.count == 51)
        #expect(Array(Self.texts(returning).suffix(2)) == ["corrected?", "latest?"])
        #expect(returning.recallPreviousInput(caretOnFirstLine: true))
        #expect(returning.input == "latest?")
        #expect(returning.recallPreviousInput(caretOnFirstLine: true))
        #expect(returning.input == "corrected?")
        await returning.pendingCacheWriteTask?.value
    }

    @Test @MainActor
    func `reopened earlier page paints before Gateway and reconciles edits and deletions`() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let newest = [historyPage([historyRow("latest", id: "m3", seq: 3)], olderCursor: "before-m3")]
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        let (_, warm) = self.fixture(newest: newest, older: ["before-m3": historyPage([
            historyRow("before edit", id: "m1", seq: 1),
            historyRow("remove me", id: "m2", seq: 2),
        ])], cache: databases.store(gatewayID: "gateway"))
        #expect(await warm.refreshHistoryAfterRun().applied)
        #expect(await warm.loadOlderHistory())
        warm.detachTransport()
        try databases.close()

        let reopened = try OpenClawClientDatabases(directoryURL: directory)
        let cache = reopened.store(gatewayID: "gateway")
        let gate = OlderHistoryGate()
        let (log, reader) = self.fixture(newest: newest, older: ["before-m3": historyPage([
            historyRow("after edit", id: "m1", seq: 1),
        ])], gate: gate, cache: cache)
        defer { reader.detachTransport() }
        #expect(await reader.refreshHistoryAfterRun().applied)
        let load = Task { await reader.loadOlderHistory() }
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(2)
        while Self.texts(reader).count != 3, clock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(Self.texts(reader) == ["before edit", "remove me", "latest"])
        let retainedID = reader.messages.first?.id
        await gate.open()
        #expect(await load.value)
        #expect(await log.cursors == ["before-m3"])
        #expect(Self.texts(reader) == ["after edit", "latest"])
        #expect(reader.messages.first?.id == retainedID)
        let saved = await cache.loadHistoryPage(sessionKey: "main", agentID: nil, cursor: "before-m3")
        #expect(saved?.flatMap { $0.content.compactMap(\.text) } == ["after edit"])
    }

    @Test @MainActor
    func `confirming an unchanged cached page publishes its provenance`() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let embed = #"[embed url="https://youtu.be/AbCdEfGhI_1" /]"#
        let newest = [historyPage([historyRow("latest", id: "m3", seq: 3)], olderCursor: "before-m3")]
        let older = ["before-m3": historyPage([historyRow(embed, id: "m1", seq: 1)])]
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        let (_, warm) = self.fixture(newest: newest, older: older, cache: databases.store(gatewayID: "gateway"))
        #expect(await warm.refreshHistoryAfterRun().applied)
        #expect(await warm.loadOlderHistory())
        warm.detachTransport()
        try databases.close()

        let reopened = try OpenClawClientDatabases(directoryURL: directory)
        let gate = OlderHistoryGate()
        let (_, reader) = self.fixture(
            newest: newest,
            older: older,
            gate: gate,
            cache: reopened.store(gatewayID: "gateway"))
        defer { reader.detachTransport() }
        #expect(await reader.refreshHistoryAfterRun().applied)
        let load = Task { await reader.loadOlderHistory() }
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(2)
        while Self.texts(reader).count != 2, clock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        let row = try #require(reader.messages.first)
        #expect(reader.isProvisionalHistoryRow(row.id))
        let changed = OSAllocatedUnfairLock(initialState: false)
        withObservationTracking { _ = reader.isProvisionalHistoryRow(row.id) } onChange: {
            changed.withLock { $0 = true }
        }
        await gate.open()
        #expect(await load.value)
        #expect(changed.withLock { $0 })
        let confirmed = try #require(reader.messages.first)
        #expect(confirmed.id == row.id)
        #expect(!reader.isProvisionalHistoryRow(confirmed.id))
        #expect(confirmed.presentingYouTubeEmbeds(restoredFromCache: false).content.contains { $0.preview != nil })
    }

    @Test(arguments: ["original", "edited", "removed"]) @MainActor
    func `cached full message retry ignores restored activity but not edits or removal`(result: String) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let cache = databases.store(gatewayID: "gateway")
        func reply(_ text: String) -> AnyCodable {
            AnyCodable([
                "role": "assistant", "content": [["type": "text", "text": text]], "timestamp": 1000,
                "__openclaw": ["id": "m1", "seq": 1, "truncated": true] as [String: Any],
            ] as [String: Any])
        }
        let activity = try JSONDecoder().decode([OpenClawChatHistoryActivity].self, from: Data("""
        [{"messageId":"m1","items":[{"itemId":"tool","kind":"tool","phase":"end","title":"Read","status":"ok"}]}]
        """.utf8))
        let cached = await OpenClawChatViewModel.decodeMessages([reply("original")], activity: activity)
        #expect(cached.first?.activity?.count == 1)
        await cache.storeHistoryPage(cached, sessionKey: "main", agentID: nil, cursor: "page", depth: 0)
        let confirmed = OpenClawChatHistoryPayload(
            sessionKey: "main", sessionId: "sess-main", messages: result == "removed" ? [] : [reply(result)],
            thinkingLevel: "off", activity: activity, hasMore: false)
        let log = OlderHistoryCursorLog()
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { _, cursor in
            guard let cursor else { return historyPage([historyRow("latest", id: "m2", seq: 2)], olderCursor: "page") }
            await log.append(cursor)
            if await log.cursors.count == 1 { throw URLError(.timedOut) }
            return confirmed
        })
        let reader = OpenClawChatViewModel(sessionKey: "main", transport: transport, transcriptCache: cache)
        defer { reader.detachTransport() }
        #expect(await reader.refreshHistoryAfterRun().applied)
        #expect(await reader.loadOlderHistory())
        #expect(reader.olderHistoryLoadFailed)
        #expect(reader.messages.first?.isTruncated == true)
        #expect(reader.messages.first?.activity == nil)
        let revision = reader.fullMessageRevision(for: "m1")
        #expect(await reader.loadOlderHistory())
        #expect(!reader.olderHistoryLoadFailed)
        #expect((reader.fullMessageRevision(for: "m1") == revision) == (result == "original"))
        if result != "removed" { #expect(reader.messages.first?.activity?.count == 1) }
    }

    @Test(arguments: [true, false]) @MainActor
    func `confirmed history never restores a deleted cached prefix after retry`(partial: Bool) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let cache = databases.store(gatewayID: "gateway")
        let kept = historyRow("kept", id: "m2", seq: 2)
        let cached = await OpenClawChatViewModel.decodeMessages([historyRow("expired", id: "m1", seq: 1), kept])
        await cache.storeHistoryPage(cached, sessionKey: "main", agentID: nil, cursor: "page", depth: 0)
        let log = OlderHistoryCursorLog()
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { _, cursor in
            guard let cursor else { return historyPage([historyRow("latest", id: "m3", seq: 3)], olderCursor: "page") }
            await log.append(cursor)
            if await log.cursors.count == 1 { throw URLError(.timedOut) }
            return partial ? historyPage([kept], olderCursor: "more") : historyPage([])
        })
        let reader = OpenClawChatViewModel(sessionKey: "main", transport: transport, transcriptCache: cache)
        defer { reader.detachTransport() }
        #expect(await reader.refreshHistoryAfterRun().applied)
        #expect(await reader.loadOlderHistory())
        #expect(reader.olderHistoryLoadFailed)
        #expect(Self.texts(reader) == ["expired", "kept", "latest"])
        let held = ChatReaderHistorySnapshot(
            messages: reader.transcriptMessages, deletionRevision: reader.readerHistoryDeletionRevision)

        #expect(await reader.loadOlderHistory())
        #expect(!reader.olderHistoryLoadFailed)
        #expect(Self.texts(reader) == (partial ? ["kept", "latest"] : ["latest"]))
        let visible = held.presentation(
            current: reader.transcriptMessages, deletionRevision: reader.readerHistoryDeletionRevision)
        #expect(visible.map(\.id) == reader.transcriptMessages.map(\.id))
    }

    @Test @MainActor
    func `refresh keeps the questions from earlier pages with their cached answers`() async throws {
        let (cache, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let question = AnyCodable([
            "role": "user",
            "content": [["type": "text", "text": "Question"]],
            "timestamp": 1000,
            "__openclaw": ["id": "m1", "seq": 1, "idempotencyKey": "turn:user"],
        ])
        let (_, model) = self.fixture(
            newest: [historyPage([historyRow("Latest", id: "m3", seq: 3)], olderCursor: "before-m3")],
            older: ["before-m3": historyPage([question, historyRow("Answer", id: "m2", seq: 2)])],
            cache: cache)
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        #expect(await model.loadOlderHistory())
        #expect(await model.refreshHistoryAfterRun().applied)
        await model.pendingCacheWriteTask?.value

        let saved = await cache.loadTranscript(sessionKey: "main")
        #expect(Self.texts(model) == ["Question", "Answer", "Latest"])
        #expect(saved.flatMap { $0.content.compactMap(\.text) } == ["Question", "Answer", "Latest"])
    }

    @Test @MainActor
    func `older page uses the returned cursor and prepends in order without duplicates`() async {
        let (log, model) = self.fixture(
            newest: [historyPage(
                [historyRow("three", id: "m3", seq: 3), historyRow("four", seq: 4)],
                olderCursor: "page-1")],
            older: [
                "page-1": historyPage(
                    [
                        historyRow("one", id: "m1", seq: 1),
                        historyRow("two", seq: 2),
                        // Overlap with the loaded page: by `__openclaw.id`, else by `__openclaw.seq`.
                        historyRow("three", id: "m3", seq: 3),
                        historyRow("four", seq: 4),
                    ],
                    hasMore: false),
            ])
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        #expect(model.historyOlderCursor == "page-1")

        #expect(await model.loadOlderHistory())

        #expect(await log.cursors == ["page-1"])
        #expect(Self.texts(model) == ["one", "two", "three", "four"])
        #expect(model.historyOlderCursor == nil)
        #expect(await !(model.loadOlderHistory()))
        #expect(await log.cursors == ["page-1"])
    }

    @Test @MainActor
    func `paged history keeps row identities across empty delta and repeated out of order delivery`() async throws {
        let initial = OpenClawChatHistoryPayload(
            sessionKey: "main",
            sessionId: "sess-main",
            messages: [historyRow("two", id: "m2", seq: 2)],
            thinkingLevel: nil,
            deltaCursor: "c0",
            olderCursor: "older")
        let empty = OpenClawChatHistoryPayload(
            sessionKey: "main", sessionId: nil, messages: [], thinkingLevel: nil, kind: "delta", deltaCursor: "c1")
        let catchUp = OpenClawChatHistoryPayload(
            sessionKey: "main",
            sessionId: nil,
            messages: [
                AnyCodable(["message": historyRow("three", id: "m3", seq: 3).value]),
                AnyCodable(["message": historyRow("four", id: "m4", seq: 4).value]),
            ],
            thinkingLevel: nil,
            kind: "delta",
            deltaCursor: "c2")
        let (log, model) = self.fixture(
            newest: [initial],
            older: ["older": historyPage([historyRow("one", id: "m1", seq: 1)]), "c0": empty, "c1": catchUp])
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        #expect(await model.loadOlderHistory())
        let ids = model.messages.map(\.id)
        #expect(Self.texts(model) == ["one", "two"])
        #expect(await model.refreshHistoryAfterRun().applied)
        #expect(model.messages.map(\.id) == ids)
        #expect(model.historyDeltaCursor == "c1")

        let live = OpenClawChatMessage(
            role: "assistant", content: [.init(type: "text", text: "four")], timestamp: 4000)
        for _ in 0..<2 {
            model.handleTransportEvent(.sessionMessage(.init(
                sessionKey: "main", message: live, messageId: "m4", messageSeq: 4)))
        }
        #expect(Self.texts(model) == ["one", "two", "four"])
        let liveID = try #require(model.messages.last?.id)
        #expect(await model.refreshHistoryAfterRun().applied)
        #expect(Self.texts(model) == ["one", "two", "three", "four"])
        #expect(model.messages.prefix(2).map(\.id) == ids)
        #expect(model.messages.last?.id == liveID)
        #expect(Set(model.messages.map(\.id)).count == 4)
        #expect(model.historyDeltaCursor == "c2")
        #expect(await log.cursors == ["older", "c0", "c1"])
    }

    @Test(arguments: [false, true], [false, true]) @MainActor
    func `an appended delta cannot borrow a loaded row identity`(prepend: Bool, live: Bool) async {
        let echo = historyRow("echo", seq: 1, timestamp: 1000)
        let initial = OpenClawChatHistoryPayload(
            sessionKey: "main",
            sessionId: "sess-main",
            messages: prepend ? [historyRow("later", seq: 2)] : [echo],
            thinkingLevel: nil,
            deltaCursor: "c0",
            olderCursor: prepend ? "older" : nil)
        let appended = historyRow("echo", seq: 3, timestamp: 1000)
        let delta = OpenClawChatHistoryPayload(
            sessionKey: "main",
            sessionId: nil,
            messages: [AnyCodable(["message": appended.value])],
            thinkingLevel: nil,
            kind: "delta",
            deltaCursor: "c1")
        let (_, model) = self.fixture(newest: [initial], older: ["older": historyPage([echo]), "c0": delta])
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        if prepend { #expect(await model.loadOlderHistory()) }
        let ids = model.messages.map(\.id)
        let preview = OpenClawChatMessage(
            role: "assistant", content: [.init(type: "text", text: "echo")], timestamp: 1000)
        if live { model.appendMessage(preview) }

        #expect(await model.refreshHistoryAfterRun().applied)
        #expect(model.messages.map { $0.sourceMetadata?.seq } == (prepend ? [1, 2, 3] : [1, 3]))
        #expect(model.messages.dropLast().map(\.id) == ids)
        #expect(Set(model.messages.map(\.id)).count == ids.count + 1)
        if live { #expect(model.messages.last?.id == preview.id) }
        #expect(model.historyDeltaCursor == "c1")
    }

    @Test @MainActor
    func `older page keeps equal rows with distinct sequences and skips the loaded overlap`() async {
        let overlap = historyRow("echo", seq: 3, timestamp: 1000)
        let (_, model) = self.fixture(
            newest: [historyPage([overlap], olderCursor: "page-1")],
            older: ["page-1": historyPage([
                historyRow("echo", seq: 1, timestamp: 1000),
                historyRow("echo", seq: 2, timestamp: 1000),
                overlap,
            ])])
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)

        #expect(await model.loadOlderHistory())

        #expect(model.messages.map { $0.sourceMetadata?.seq } == [1, 2, 3])
    }

    @Test(arguments: [false, true]) @MainActor
    func `adopted alias releases source only after last row leaves`(sharedSource: Bool) async {
        let newest = historyRow("newest", id: "newest", seq: 4)
        let canonical = AnyCodable([
            "role": "user",
            "content": [["type": "text", "text": "canonical"]],
            "timestamp": 2000,
            "idempotencyKey": "send-1",
            "__openclaw": ["id": "canonical", "seq": 2],
        ])
        let former = historyRow("former source", id: "former", seq: 1)
        let prefix = sharedSource ? [former] : []
        let (_, model) = self.fixture(
            newest: [historyPage(prefix + [newest], olderCursor: "page-1")],
            older: [
                "page-1": historyPage([canonical, newest], olderCursor: "page-2"),
                "page-2": historyPage([former, canonical]),
            ])
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        let alias = OpenClawChatMessage(
            role: "user",
            content: [.init(type: "text", text: "optimistic")],
            timestamp: nil,
            transcriptMessageID: "former",
            idempotencyKey: "send-1")
        model.appendMessage(alias)

        #expect(await model.loadOlderHistory())
        #expect(model.messages.first?.id == alias.id)
        #expect(model.messages.first?.transcriptMessageID == "canonical")
        #expect(await model.loadOlderHistory() == !sharedSource)
        #expect(Self.texts(model) == (sharedSource ? ["canonical", "former source", "newest"] :
                ["former source", "canonical", "newest"]))
    }

    @Test @MainActor
    func `editing an earlier question cannot consume the next local message`() async throws {
        func page(_ text: String) -> OpenClawChatHistoryPayload {
            let question = AnyCodable([
                "role": "user", "timestamp": 1000, "content": text, "idempotencyKey": "first:user",
            ])
            return historyPage([question, historyRow("answer", seq: 2)])
        }
        let (_, model) = self.fixture(newest: [page("original"), page("retry")], older: [:])
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        let local = OpenClawChatMessage(
            role: "user", content: [.init(type: "text", text: "retry")], timestamp: 3000, idempotencyKey: "next:user")
        model.appendMessage(local)
        let ids = model.messages.map(\.id)
        try #require(ids.count == 3)

        #expect(await model.refreshHistoryAfterRun().applied)
        #expect(Self.texts(model) == ["retry", "answer", "retry"])
        #expect(model.messages.map(\.id) == ids)
    }

    @Test @MainActor
    func `reading position is recorded before older rows are published`() async {
        let (_, model) = self.fixture(
            newest: [historyPage([historyRow("two", id: "m2", seq: 2)], olderCursor: "page-1")],
            older: ["page-1": historyPage([historyRow("one", id: "m1", seq: 1)], hasMore: false)])
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        let observed = ObservedTranscripts()
        model.olderHistoryWillPrepend = { observed.texts.append(Self.texts(model)) }

        #expect(await model.loadOlderHistory())

        #expect(observed.texts == [["two"]])
        #expect(Self.texts(model) == ["one", "two"])
    }

    @MainActor
    private final class ObservedTranscripts {
        var texts: [[String]] = []
    }

    @MainActor
    private final class PublishGate {
        var open = false
        var checks = 0
    }

    @Test(arguments: [false, true]) @MainActor
    func `a scroll releases only the ready page with the cache as fallback`(offline: Bool) async throws {
        let response = offline ? nil : historyPage([historyRow("edited", id: "m1", seq: 1)])
        try await self.checkCachedPage(response, prepended: true, texts: [offline ? "old" : "edited", "latest"])
    }

    @Test @MainActor
    func `a reset with a cached page waits for the reader before replacing the window`() async throws {
        let reset = OpenClawChatHistoryPayload(
            sessionKey: "main", sessionId: "sess-main", messages: [], thinkingLevel: "off", windowReset: true)
        try await self.checkCachedPage(reset, prepended: false, texts: ["new window"])
    }

    @Test(arguments: [false, true]) @MainActor
    func `a finished page waits for the reader even without new rows`(repeatedCursor: Bool) async throws {
        let response = historyPage([], olderCursor: repeatedCursor ? "page" : nil)
        try await self.checkCachedPage(response, prepended: false, texts: ["latest"], revisions: 0)
    }

    @MainActor
    private func checkCachedPage(
        _ response: OpenClawChatHistoryPayload?,
        prepended: Bool,
        texts: [String],
        revisions: UInt64 = 1) async throws
    {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let cache = databases.store(gatewayID: "gateway")
        let cached = await OpenClawChatViewModel.decodeMessages([historyRow("old", id: "m1", seq: 1)])
        await cache.storeHistoryPage(cached, sessionKey: "main", agentID: nil, cursor: "page", depth: 0)
        let (_, model) = self.fixture(
            newest: [
                historyPage([historyRow("latest", id: "m2", seq: 2)], olderCursor: "page"),
                historyPage([historyRow("new window", id: "m3", seq: 3)]),
            ],
            older: response.map { ["page": $0] } ?? [:],
            cache: cache)
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        let gate = PublishGate()
        model.olderHistoryCanPublish = { [weak model] in
            #expect(model?.canLoadOlderHistory == true)
            gate.checks += 1
            gate.open = gate.checks > 1
            return gate.open
        }
        var publications: [Bool] = []
        model.olderHistoryWillPrepend = { publications.append(gate.open) }
        model.olderHistoryWillFinishCachedPage = model.olderHistoryWillPrepend
        let before = model.timelineRevision

        #expect(await model.loadOlderHistory() == prepended)
        #expect(gate.open)
        #expect(publications == (prepended ? [true] : []))
        #expect(model.timelineRevision == before + revisions)
        #expect(model.canLoadOlderHistory == (response == nil))
        #expect(Self.texts(model) == texts)
        #expect(model.olderHistoryLoadFailed == (response == nil))
    }

    @Test @MainActor
    func `older page waits for the reader's scroll to stop before it is published`() async {
        let (_, model) = self.fixture(
            newest: [historyPage([historyRow("two", id: "m2", seq: 2)], olderCursor: "page-1")],
            older: ["page-1": historyPage([historyRow("one", id: "m1", seq: 1)], hasMore: false)])
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        let gate = PublishGate()
        model.olderHistoryCanPublish = {
            gate.checks += 1
            return gate.open
        }
        let observed = ObservedTranscripts()
        model.olderHistoryWillPrepend = { observed.texts.append(Self.texts(model)) }
        let load = Task { await model.loadOlderHistory() }
        while gate.checks < 2 {
            await Task.yield()
        }

        // Fetched and decoded, but the reader still scrolls: nothing is published yet.
        #expect(observed.texts.isEmpty)
        #expect(Self.texts(model) == ["two"])
        #expect(model.isLoadingOlderHistory)

        gate.open = true
        #expect(await load.value)
        #expect(observed.texts == [["two"]])
        #expect(Self.texts(model) == ["one", "two"])
        #expect(!model.isLoadingOlderHistory)
    }

    @Test @MainActor
    func `rows loaded while an older page waits are not prepended twice`() async {
        let (_, model) = self.fixture(
            newest: [
                historyPage([historyRow("two", id: "m2", seq: 2)], olderCursor: "page-1"),
                historyPage(
                    [historyRow("one", id: "m1", seq: 1), historyRow("two", id: "m2", seq: 2)],
                    olderCursor: "page-1"),
            ],
            older: ["page-1": historyPage([historyRow("one", id: "m1", seq: 1)], hasMore: false)])
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        let gate = PublishGate()
        model.olderHistoryCanPublish = {
            gate.checks += 1
            return gate.open
        }
        let load = Task { await model.loadOlderHistory() }
        while gate.checks < 2 {
            await Task.yield()
        }

        // A refresh brings the same row in while the reader still scrolls.
        #expect(await model.refreshHistoryAfterRun().applied)
        gate.open = true
        _ = await load.value

        #expect(Self.texts(model) == ["one", "two"])
    }

    @Test @MainActor
    func `session switch while an older page waits to publish drops it`() async {
        let (_, model) = self.fixture(
            newest: [historyPage([historyRow("two", id: "m2", seq: 2)], olderCursor: "page-1")],
            older: ["page-1": historyPage([historyRow("one", id: "m1", seq: 1)], hasMore: false)])
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        let gate = PublishGate()
        model.olderHistoryCanPublish = {
            gate.checks += 1
            return gate.open
        }
        let observed = ObservedTranscripts()
        model.olderHistoryWillPrepend = { observed.texts.append(Self.texts(model)) }
        let load = Task { await model.loadOlderHistory() }
        while gate.checks < 2 {
            await Task.yield()
        }

        model.switchSession(to: "other")
        gate.open = true

        #expect(await !(load.value))
        #expect(observed.texts.isEmpty)
        #expect(!Self.texts(model).contains("one"))
        #expect(model.historyOlderCursor == nil)
    }

    @Test(arguments: [nil, "former"] as [String?]) @MainActor
    func `confirming a local send retains the older reply being read`(alias: String?) async throws {
        let question = AnyCodable([
            "role": "user", "timestamp": 2000, "content": "Saved", "idempotencyKey": "turn:user",
            "__openclaw": ["id": "m2", "seq": 2],
        ])
        let reply = historyRow("Reply", id: "m3", seq: 3)
        let (_, reader) = self.fixture(newest: [
            historyPage([historyRow("Older", id: "m1", seq: 1)]),
            historyPage([question, reply], olderCursor: "more"),
            historyPage([reply], olderCursor: "more"),
            historyPage([question, reply], olderCursor: "more"),
        ], older: [:])
        defer { reader.detachTransport() }
        try #require(await reader.refreshHistoryAfterRun().applied)
        let local = OpenClawChatMessage(
            role: "user",
            content: [.init(type: "text", text: "Sending")],
            timestamp: 2000,
            transcriptMessageID: alias,
            idempotencyKey: "turn:user")
        reader.appendMessage(local)
        let held = ChatReaderHistorySnapshot(
            messages: reader.transcriptMessages, deletionRevision: reader.readerHistoryDeletionRevision)

        try #require(await reader.refreshHistoryAfterRun().applied)
        let rows = held.presentation(
            current: reader.transcriptMessages, deletionRevision: reader.readerHistoryDeletionRevision)
        #expect(rows.map(\.rawText) == ["Older", "Saved", "Reply"])
        #expect(rows.first { $0.id == local.id }?.transcriptMessageID == "m2")

        // An ordinary run refresh deliberately preserves the latest user turn.
        // Reopen a partial page to force the confirmed send out of the model.
        let opened = await reader.refreshHistoryOnOpen(
            request: reader.beginHistoryRequest(),
            policy: .init(preservingOptimisticLocalMessages: false, syncThinkingOptions: true),
            openingPage: nil)
        try #require(opened.applied)
        let gap = held.presentation(
            current: reader.transcriptMessages, deletionRevision: reader.readerHistoryDeletionRevision, previous: rows)
        #expect(gap.map(\.rawText) == ["Reply"])
        try #require(await reader.refreshHistoryAfterRun().applied)
        let reloaded = held.presentation(
            current: reader.transcriptMessages, deletionRevision: reader.readerHistoryDeletionRevision, previous: gap)
        #expect(reloaded.map(\.rawText) == ["Older", "Saved", "Reply"])
        #expect(reloaded.suffix(2).elementsEqual(reader.transcriptMessages))
        #expect(reader.transcriptMessages.first?.id != local.id)
    }

    @Test @MainActor
    func `pinned history follows confirmed edits across an interrupted window`() async throws {
        let original = historyRow("Original", id: "m1", seq: 1)
        let kept = historyRow("Shared", id: "m2", seq: 2)
        let tail = historyRow("Later", id: "m3", seq: 3)
        let earlier = historyRow("Earlier", id: "m0", seq: 0)
        let edit = historyRow("Corrected", id: "m1", seq: 1)
        let (_, reader) = self.fixture(newest: [
            historyPage([original, kept]),
            historyPage([earlier, edit, kept]),
            historyPage([kept], olderCursor: "more"),
            historyPage([tail], olderCursor: "more"),
            historyPage([kept, tail], olderCursor: "more"),
        ], older: [:])
        defer { reader.detachTransport() }
        try #require(await reader.refreshHistoryAfterRun().applied)
        let held = ChatReaderHistorySnapshot(
            messages: reader.transcriptMessages, deletionRevision: reader.readerHistoryDeletionRevision)
        var previous = held.messages
        let windows = [
            ["Earlier", "Corrected", "Shared"], ["Corrected", "Shared"], ["Later"], ["Corrected", "Shared", "Later"],
        ]
        for expected in windows {
            try #require(await reader.refreshHistoryAfterRun().applied)
            previous = held.presentation(
                current: reader.transcriptMessages,
                deletionRevision: reader.readerHistoryDeletionRevision,
                previous: previous)
            #expect(previous.map(\.rawText) == expected)
        }
        #expect(previous.suffix(2).elementsEqual(reader.transcriptMessages))
    }

    @Test(arguments: ["page", "refresh", "delayed", "ordinary", "unavailable"]) @MainActor
    func `an old reader prefix expires when a partial replacement reaches the first message`(end: String) async {
        let old = historyRow("old", id: "m1", seq: 1)
        let shared = historyRow("shared", id: "m2", seq: 2)
        let expired = OpenClawChatHistoryPayload(
            sessionKey: "main", sessionId: "sess-main", messages: [], thinkingLevel: nil, windowReset: true)
        let lastPage = OpenClawChatHistoryPayload(
            sessionKey: "main",
            sessionId: "sess-main",
            messages: [],
            thinkingLevel: nil,
            hasMore: end == "unavailable" ? true : nil)
        let (_, reader) = self.fixture(
            newest: [
                historyPage([old, shared], olderCursor: "expired"),
                historyPage([shared], olderCursor: "more"),
                historyPage(end == "delayed" ? [] : [shared]),
            ],
            older: ["expired": expired, "more": end == "delayed" ? historyPage([]) : lastPage])
        defer { reader.detachTransport() }
        #expect(await reader.refreshHistoryAfterRun().applied)
        let held = ChatReaderHistorySnapshot(
            messages: reader.transcriptMessages, deletionRevision: reader.readerHistoryDeletionRevision)
        @MainActor func visible() -> [String] {
            let rows = held.presentation(
                current: reader.transcriptMessages, deletionRevision: reader.readerHistoryDeletionRevision)
            return rows.map(\.rawText)
        }

        if end == "ordinary" {
            #expect(await reader.refreshHistoryAfterRun().applied)
        } else {
            #expect(await !(reader.loadOlderHistory()))
        }
        #expect(visible() == ["old", "shared"])
        if end == "delayed" {
            #expect(await reader.refreshHistoryAfterRun().applied)
            #expect(visible() == ["old", "shared"])
            #expect(reader.historyOlderCursor == "more")
        }
        if end == "refresh" {
            #expect(await reader.refreshHistoryAfterRun().applied)
        } else {
            #expect(await !(reader.loadOlderHistory()))
        }
        #expect(reader.historyOlderCursor == nil)
        let keepOld = end == "ordinary" || end == "unavailable"
        #expect(visible() == (keepOld ? ["old", "shared"] : ["shared"]))
    }

    @Test(arguments: [false, true]) @MainActor
    func `a complete replacement retires the old reader prefix`(hasMore: Bool) async {
        let shared = historyRow("shared", id: "m2", seq: 2)
        let expired = OpenClawChatHistoryPayload(
            sessionKey: "main", sessionId: "sess-main", messages: [], thinkingLevel: "off", windowReset: true)
        let (_, reader) = self.fixture(
            newest: [
                historyPage([historyRow("old", id: "m1", seq: 1), shared], olderCursor: "page"),
                historyPage([shared, historyRow("new", id: "m3", seq: 3)], olderCursor: hasMore ? "earlier" : nil),
            ],
            older: ["page": expired])
        defer { reader.detachTransport() }
        #expect(await reader.refreshHistoryAfterRun().applied)
        let held = ChatReaderHistorySnapshot(
            messages: reader.transcriptMessages, deletionRevision: reader.readerHistoryDeletionRevision)

        #expect(await !(reader.loadOlderHistory()))
        #expect(Self.texts(reader) == ["shared", "new"])
        #expect(reader.messages.first?.id == held.messages.last?.id)
        let visible = held.presentation(
            current: reader.transcriptMessages, deletionRevision: reader.readerHistoryDeletionRevision)
        let before = hasMore ? held.messages.prefix(1).map(\.id) : []
        #expect(visible.map(\.id) == before + reader.messages.map(\.id))
    }

    @Test(arguments: [true, false], [true, false]) @MainActor
    func `bounded newest pages keep previously displayed history`(deltaReset: Bool, overlaps: Bool) async throws {
        try await self.checkBoundedHistory(deltaReset: deltaReset, overlaps: overlaps, reload: false)
    }

    @Test(arguments: [true, false]) @MainActor
    func `loading the same chat preserves verified history after a reconnect`(deltaReset: Bool) async throws {
        try await self.checkBoundedHistory(deltaReset: deltaReset, overlaps: false, reload: true)
    }

    @MainActor
    private func checkBoundedHistory(deltaReset: Bool, overlaps: Bool, reload: Bool) async throws {
        let rows = (1...7).map { historyRow("message \($0)", id: "m\($0)", seq: $0) }
        let first = OpenClawChatHistoryPayload(
            sessionKey: "main",
            sessionId: "sess-main",
            messages: Array(rows[0..<3]),
            thinkingLevel: "off",
            deltaCursor: deltaReset ? "delta" : nil,
            hasMore: false)
        let boundary = overlaps ? 2 : 4
        let latest = historyPage(Array(rows[boundary...]), olderCursor: "gap")
        let (log, model) = self.fixture(
            newest: [first, latest],
            older: [
                "delta": OpenClawChatHistoryPayload(
                    sessionKey: "main", sessionId: "sess-main", messages: nil, thinkingLevel: nil, kind: "reset"),
                "gap": historyPage(Array(rows[..<boundary])),
            ])
        defer { model.detachTransport() }
        try #require(await model.refreshHistoryAfterRun().applied)
        let originalIDs = model.messages.map(\.id)
        if reload {
            model.load()
            await model.bootstrapTask?.value
        } else {
            try #require(await model.refreshHistoryAfterRun().applied)
        }
        #expect(Self.texts(model) == (1...7).map { "message \($0)" })
        #expect(Array(model.messages.prefix(3).map(\.id)) == originalIDs)
        #expect(model.historyOlderCursor == nil)
        #expect(await log.cursors == (deltaReset ? ["delta", "gap"] : ["gap"]))
    }

    @Test @MainActor
    func `a large catch-up backfills each gap page before publishing the refreshed range`() async throws {
        let rows = (1...290).map { historyRow("message \($0)", id: "m\($0)", seq: $0) }
        let (log, model) = self.fixture(
            newest: [historyPage(Array(rows.prefix(30))), historyPage(Array(rows.suffix(200)), olderCursor: "gap")],
            older: [
                "gap": historyPage(Array(rows[30..<90]), olderCursor: "start"),
                "start": historyPage(Array(rows.prefix(30))),
            ])
        defer { model.detachTransport() }
        try #require(await model.refreshHistoryAfterRun().applied)
        let originalIDs = model.messages.map(\.id)
        try #require(await model.refreshHistoryAfterRun().applied)
        #expect(Self.texts(model) == (1...290).map { "message \($0)" })
        #expect(Array(model.messages.prefix(30).map(\.id)) == originalIDs)
        #expect(await log.cursors == ["gap", "start"])
        #expect(model.historyOlderCursor == nil)
    }

    @Test(arguments: ["cycle", "session", "denied"]) @MainActor
    func `an unverified gap never publishes partial history`(failure: String) async throws {
        let rows = (1...7).map { historyRow("message \($0)", id: "m\($0)", seq: $0) }
        let older = Array(rows.prefix(4))
        let log = OlderHistoryCursorLog()
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { _, cursor in
            guard let cursor else {
                let read = await log.nextNewestRead()
                return read == 0
                    ? historyPage(Array(rows.prefix(2)))
                    : historyPage(Array(rows.suffix(3)), olderCursor: "gap")
            }
            await log.append(cursor)
            if failure == "denied" {
                if cursor == "gap" { return historyPage(Array(older.suffix(2)), olderCursor: "next") }
                throw GatewayResponseError(
                    method: "chat.history", code: "FORBIDDEN", message: "Access denied", details: nil)
            }
            if failure == "session" {
                return OpenClawChatHistoryPayload(
                    sessionKey: "main",
                    sessionId: "another-session",
                    messages: older,
                    thinkingLevel: "off",
                    hasMore: false)
            }
            return historyPage(older, olderCursor: "gap")
        })
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        try #require(await model.refreshHistoryAfterRun().applied)
        let originalIDs = model.messages.map(\.id)
        let result = await model.refreshHistoryAfterRun()
        if failure == "denied" {
            #expect(!result.applied)
            #expect((result.error as? GatewayResponseError)?.deniesChatHistory == true)
            #expect(await log.cursors == ["gap", "next"])
            #if os(macOS)
            #expect(model.messages.map(\.id) == originalIDs)
            #endif
            #expect(!Self.texts(model).contains("message 3"))
            #expect(!Self.texts(model).contains("message 5"))
        } else {
            #expect(result.applied)
            #expect(Self.texts(model) == (5...7).map { "message \($0)" })
            #expect(await log.cursors == ["gap"])
            #expect(model.historyOlderCursor == "gap")
        }
    }

    @Test(arguments: [true, false]) @MainActor
    func `a replacement or complete newest page never backfills old rows`(newSession: Bool) async throws {
        let first = historyPage([historyRow("one", id: "m1", seq: 1)])
        let latest = OpenClawChatHistoryPayload(
            sessionKey: "main",
            sessionId: newSession ? "another-session" : "sess-main",
            messages: [historyRow("new", id: "m2", seq: 2)],
            thinkingLevel: "off",
            olderCursor: newSession ? "unavailable" : nil,
            hasMore: newSession)
        let (log, model) = self.fixture(newest: [first, latest], older: [:])
        defer { model.detachTransport() }
        try #require(await model.refreshHistoryAfterRun().applied)
        try #require(await model.refreshHistoryAfterRun().applied)
        #expect(Self.texts(model) == ["new"])
        #expect(await log.cursors.isEmpty)
    }

    @Test @MainActor
    func `newest page refresh keeps prepended rows and their boundary`() async {
        let (log, model) = self.fixture(
            newest: [historyPage([historyRow("three", id: "m3", seq: 3)], olderCursor: "page-1")],
            older: [
                "page-1": historyPage([historyRow("two", id: "m2", seq: 2)], olderCursor: "page-2"),
            ])
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        #expect(await model.loadOlderHistory())

        #expect(await model.refreshHistoryAfterRun().applied)

        #expect(Self.texts(model) == ["two", "three"])
        #expect(model.historyOlderCursor == "page-2")
        #expect(await log.cursors == ["page-1"])
    }

    @Test(arguments: [true, false])
    @MainActor func `newest page discards a disjoint range when the gap cannot be restored`(overlaps: Bool) async {
        let (log, model) = self.fixture(
            newest: [
                historyPage(
                    [
                        historyRow("three", id: "m3", seq: 3),
                        historyRow("four", id: "m4", seq: 4),
                        historyRow("five", id: "m5", seq: 5),
                    ],
                    olderCursor: "page-1"),
                historyPage(
                    overlaps
                        ? [
                            historyRow("four", id: "m4", seq: 4),
                            historyRow("five", id: "m5", seq: 5),
                            historyRow("six", id: "m6", seq: 6),
                        ]
                        : [historyRow("seven", id: "m7", seq: 7)],
                    olderCursor: "page-3"),
            ],
            older: [
                "page-1": historyPage(
                    [historyRow("one", id: "m1", seq: 1), historyRow("two", id: "m2", seq: 2)],
                    olderCursor: "page-0"),
            ])
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        #expect(await model.loadOlderHistory())
        #expect(Self.texts(model) == ["one", "two", "three", "four", "five"])

        #expect(await model.refreshHistoryAfterRun().applied)

        let expected = overlaps ? ["one", "two", "three", "four", "five", "six"] : ["seven"]
        #expect(Self.texts(model) == expected)
        #expect(model.historyOlderCursor == (overlaps ? "page-0" : "page-3"))
        #expect(await log.cursors == (overlaps ? ["page-1"] : ["page-1", "page-3"]))
    }

    @Test(arguments: [[1, 2, 3], [2, 3], [4]]) @MainActor
    func `the next older page keeps cached rows confirmed by a refresh`(latest: [Int]) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let cache = databases.store(gatewayID: "gateway")
        let rows = (1...4).map { historyRow("row \($0)", id: "m\($0)", seq: $0) }
        let cached = await OpenClawChatViewModel.decodeMessages(Array(rows.prefix(2)))
        await cache.storeHistoryPage(cached, sessionKey: "main", agentID: nil, cursor: "page", depth: 0)
        let refreshed = latest.map { rows[$0 - 1] }
        let log = OlderHistoryCursorLog()
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { _, cursor in
            guard let cursor else {
                if await log.nextNewestRead() == 0 { return historyPage([rows[2]], olderCursor: "page") }
                return historyPage(refreshed, olderCursor: "earlier")
            }
            await log.append(cursor)
            if await log.cursors.count == 1 { throw URLError(.timedOut) }
            return historyPage([historyRow("older", id: "m0", seq: 0)])
        })
        let reader = OpenClawChatViewModel(sessionKey: "main", transport: transport, transcriptCache: cache)
        defer { reader.detachTransport() }
        #expect(await reader.refreshHistoryAfterRun().applied)
        #expect(await reader.loadOlderHistory())
        #expect(Self.texts(reader) == ["row 1", "row 2", "row 3"])

        #expect(await reader.refreshHistoryAfterRun().applied)
        let confirmed = Array(reader.messages.suffix(refreshed.count))
        #expect(await reader.loadOlderHistory())
        #expect(await log.cursors == ["page", latest.first == 2 ? "page" : "earlier"])
        #expect(reader.messages.dropFirst().map(\.id) == confirmed.map(\.id))
        #expect(Self.texts(reader) == ["older"] + latest.map { "row \($0)" })
    }

    @Test @MainActor
    func `concurrent callers for one boundary share one read`() async {
        let gate = OlderHistoryGate()
        let (log, model) = self.fixture(
            newest: [historyPage([historyRow("two", id: "m2", seq: 2)], olderCursor: "page-1")],
            older: ["page-1": historyPage([historyRow("one", id: "m1", seq: 1)], hasMore: false)],
            gate: gate)
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)

        let first = Task { await model.loadOlderHistory() }
        let second = Task { await model.loadOlderHistory() }
        while await log.cursors.isEmpty {
            await Task.yield()
        }
        await gate.open()

        #expect(await first.value)
        #expect(await second.value)
        #expect(await log.cursors == ["page-1"])
        #expect(Self.texts(model) == ["one", "two"])
    }

    @Test(.timeLimit(.minutes(1))) @MainActor
    func `discarding a chat preserves an accepted correction for offline history`() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        let cache = databases.store(gatewayID: "gateway")
        let newest = historyPage([historyRow("latest", id: "m3", seq: 3)], olderCursor: "before-m3")
        let original = [historyRow("old", id: "m1", seq: 1), historyRow("deleted", id: "m2", seq: 2)]
        await cache.storeHistoryPage(
            OpenClawChatViewModel.decodeMessages(original),
            sessionKey: "main",
            agentID: "alpha",
            cursor: "before-m3",
            depth: 0)
        let outbox = ScriptedOutbox(base: cache)
        await outbox.setRecoveryAvailable(false)
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { _, cursor in
            guard cursor != nil else { return newest }
            return historyPage([AnyCodable([
                "role": "assistant", "content": [["type": "text", "text": "corrected"]],
                "idempotencyKey": "send-1", "__openclaw": ["id": "m1", "seq": 1],
            ])])
        })
        let reader = OpenClawChatViewModel(
            sessionKey: "main", transport: transport, activeAgentId: "alpha", transcriptCache: cache, outbox: outbox)
        try #require(await reader.refreshHistoryAfterRun().applied)
        await outbox.holdNextLoad()
        let load = Task { await reader.loadOlderHistory() }
        await outbox.waitUntilSnapshotCaptured()
        #expect(Self.texts(reader) == ["corrected", "latest"])
        reader.detachTransport()
        let other = OpenClawChatViewModel(
            sessionKey: "main", transport: transport, activeAgentId: "beta", transcriptCache: cache)
        other.inheritTranscriptPresentation(from: reader)
        #expect(other.messages.isEmpty)
        await outbox.releaseSnapshot()
        #expect(await load.value)
        await reader.pendingCacheWriteTask?.value
        #expect(await cache.loadHistoryPage(sessionKey: "main", agentID: "beta", cursor: "before-m3") == nil)
        other.detachTransport()
        try databases.close()

        let reopened = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? reopened.close() }
        let offline = TestChatTransport(historyResponses: [], historyCursorHook: { _, cursor in
            guard cursor == nil else { throw URLError(.notConnectedToInternet) }
            return newest
        })
        let returning = OpenClawChatViewModel(
            sessionKey: "main",
            transport: offline,
            activeAgentId: "alpha",
            transcriptCache: reopened.store(gatewayID: "gateway"))
        defer { returning.detachTransport() }
        try #require(await returning.refreshHistoryAfterRun().applied)
        #expect(await returning.loadOlderHistory())
        #expect(returning.olderHistoryLoadFailed)
        #expect(Self.texts(returning) == ["corrected", "latest"])
        await returning.pendingCacheWriteTask?.value
    }

    @Test @MainActor
    func `discarding a chat cancels its older page request`() async throws {
        let started = OlderHistoryGate()
        let finish = OlderHistoryGate()
        let transport = TestChatTransport(historyResponses: [], historyCursorHook: { _, cursor in
            guard cursor != nil else {
                return historyPage([historyRow("two", id: "m2", seq: 2)], olderCursor: "page-1")
            }
            await started.open()
            await finish.wait()
            #expect(Task.isCancelled)
            return historyPage([historyRow("one", id: "m1", seq: 1)])
        })
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        try #require(await model.refreshHistoryAfterRun().applied)
        let read = Task { await model.loadOlderHistory() }
        await started.wait()

        model.detachTransport()
        await finish.open()

        #expect(await !(read.value))
        #expect(Self.texts(model) == ["two"])
    }

    @Test @MainActor
    func `session switch drops an in-flight older page and clears the boundary`() async {
        let gate = OlderHistoryGate()
        let (log, model) = self.fixture(
            newest: [historyPage([historyRow("two", id: "m2", seq: 2)], olderCursor: "page-1")],
            older: ["page-1": historyPage([historyRow("one", id: "m1", seq: 1)], hasMore: false)],
            gate: gate)
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)
        let load = Task { await model.loadOlderHistory() }
        while await log.cursors.isEmpty {
            await Task.yield()
        }

        model.switchSession(to: "other")

        #expect(model.historyOlderCursor == nil)
        #expect(!model.isLoadingOlderHistory)
        await gate.open()
        #expect(await !(load.value))
        #expect(!Self.texts(model).contains("one"))
    }

    @MainActor
    private func loadAfterPreview(_ reader: OpenClawChatViewModel, reply: OlderHistoryGate) async throws -> Bool {
        let load = Task { await reader.loadOlderHistory() }
        let deadline = ContinuousClock.now + .seconds(2)
        while reader.messages.count == 1, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(reader.messages.count == 2)
        await reply.open()
        return await load.value
    }

    @Test(arguments: [false, true]) @MainActor
    func `discarding an invalid cached page waits for the reader`(reset: Bool) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let cache = databases.store(gatewayID: "gateway")
        let cached = await OpenClawChatViewModel.decodeMessages([historyRow("cached", seq: 1)])
        await cache.storeHistoryPage(cached, sessionKey: "main", agentID: nil, cursor: "page", depth: 0)
        let invalid = OpenClawChatHistoryPayload(
            sessionKey: "main",
            sessionId: "sess-main",
            messages: [],
            thinkingLevel: "off",
            olderCursor: reset ? nil : "page",
            windowReset: reset)
        let reply = OlderHistoryGate()
        let (_, reader) = self.fixture(
            newest: [historyPage([historyRow("latest", seq: 2)], olderCursor: "page")],
            older: ["page": invalid],
            gate: reply,
            cache: cache)
        defer { reader.detachTransport() }
        #expect(await reader.refreshHistoryAfterRun().applied)
        let gate = PublishGate()
        reader.olderHistoryCanPublish = { [weak reader] in
            guard reader?.messages.count == 2 else { return true }
            gate.checks += 1
            return gate.checks > 1
        }

        let loaded = try await self.loadAfterPreview(reader, reply: reply)
        #expect(!loaded)
        #expect(gate.checks > 1)
        #expect(Self.texts(reader) == ["latest"])
        #expect(reader.canLoadOlderHistory == reset)
    }

    @Test @MainActor
    func `same older boundary returned twice stops paging`() async {
        let (log, model) = self.fixture(
            newest: [historyPage([historyRow("two", id: "m2", seq: 2)], olderCursor: "page-1")],
            older: [
                "page-1": historyPage([historyRow("one", id: "m1", seq: 1)], olderCursor: "page-1"),
            ])
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)

        #expect(await !(model.loadOlderHistory()))
        #expect(await !(model.loadOlderHistory()))

        #expect(await log.cursors == ["page-1"])
        #expect(model.historyOlderCursor == nil)
        #expect(Self.texts(model) == ["two"])
    }

    @Test(arguments: [false, true]) @MainActor
    func `removing a provisional page continues to the next visible row`(overlap: Bool) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let cache = databases.store(gatewayID: "gateway")
        let cached = await OpenClawChatViewModel.decodeMessages([historyRow("expired", seq: 2)])
        await cache.storeHistoryPage(cached, sessionKey: "main", agentID: nil, cursor: "first", depth: 0)
        let latest = historyRow("latest", seq: 3)
        let reply = OlderHistoryGate()
        let (log, reader) = self.fixture(
            newest: [historyPage([latest], olderCursor: "first")],
            older: [
                "first": historyPage(overlap ? [latest] : [], olderCursor: "second"),
                "second": historyPage([historyRow("earlier", seq: 1)], olderCursor: "more"),
            ],
            gate: reply,
            cache: cache)
        defer { reader.detachTransport() }
        #expect(await reader.refreshHistoryAfterRun().applied)
        let held = try #require(reader.messages.first?.id)

        let loaded = try await self.loadAfterPreview(reader, reply: reply)
        #expect(loaded)
        #expect(await log.cursors == ["first", "second"])
        #expect(Self.texts(reader) == ["earlier", "latest"])
        #expect(reader.messages.last?.id == held)
        #expect(reader.historyOlderCursor == "more")
    }

    @Test @MainActor
    func `failed older page offers a retry that reuses the cursor`() async {
        let (log, model) = self.fixture(
            newest: [historyPage([historyRow("two", id: "m2", seq: 2)], olderCursor: "missing")],
            older: [:])
        defer { model.detachTransport() }
        #expect(await model.refreshHistoryAfterRun().applied)

        #expect(await !(model.loadOlderHistory()))

        #expect(model.olderHistoryLoadFailed)
        #expect(model.historyOlderCursor == "missing")
        #expect(await !(model.loadOlderHistory()))
        #expect(await log.cursors == ["missing", "missing"])
    }
}
