import Foundation
import OpenClawKit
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
    @MainActor func `newest page retains loaded history only when its window overlaps`(overlaps: Bool) async {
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
        #expect(await log.cursors == ["page-1"])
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
