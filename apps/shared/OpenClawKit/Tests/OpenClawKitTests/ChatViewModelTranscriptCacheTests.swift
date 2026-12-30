import Foundation
import Observation
import OpenClawKit
import Testing
@testable import OpenClawChatUI

private func liveHistoryMessage(role: String, text: String, timestamp: Double) -> AnyCodable {
    AnyCodable([
        "role": role,
        "content": [["type": "text", "text": text]],
        "timestamp": timestamp,
    ] as [String: Any])
}

private func visibleTexts(_ vm: OpenClawChatViewModel) async -> [String] {
    await MainActor.run { vm.messages.map { $0.content.compactMap(\.text).joined() } }
}

private func historyPayload(
    sessionKey: String,
    sessionID: String = "sess-live",
    messages: [AnyCodable] = []) -> OpenClawChatHistoryPayload
{
    OpenClawChatHistoryPayload(
        sessionKey: sessionKey,
        sessionId: sessionID,
        messages: messages,
        thinkingLevel: "off")
}

/// In-memory per-instance stub matching the cache seam.
private actor TestTranscriptCache: OpenClawChatTranscriptCache {
    private var transcripts: [String: [OpenClawChatMessage]]
    private var sessions: [OpenClawChatSessionEntry]
    private let transcriptGate: OutboxTestGate?
    private let loadSessionsHook: (@Sendable () async -> Void)?
    private(set) var storedTranscripts: [[OpenClawChatMessage]] = []

    init(
        transcripts: [String: [OpenClawChatMessage]] = [:],
        sessions: [OpenClawChatSessionEntry] = [],
        transcriptGate: OutboxTestGate? = nil,
        loadSessionsHook: (@Sendable () async -> Void)? = nil)
    {
        self.transcripts = transcripts
        self.sessions = sessions
        self.transcriptGate = transcriptGate
        self.loadSessionsHook = loadSessionsHook
    }

    func loadSessions() async -> [OpenClawChatSessionEntry] {
        let snapshot = self.sessions
        await self.loadSessionsHook?()
        return snapshot
    }

    func loadSessions(agentID _: String?) async -> [OpenClawChatSessionEntry] {
        await self.loadSessions()
    }

    func loadTranscript(sessionKey: String) async -> [OpenClawChatMessage] {
        await self.transcriptGate?.wait()
        return self.transcripts[sessionKey] ?? []
    }

    func storeSessions(_ sessions: [OpenClawChatSessionEntry]) async {
        self.sessions = sessions
    }

    func storeSessions(_ sessions: [OpenClawChatSessionEntry], agentID _: String?) async {
        await self.storeSessions(sessions)
    }

    func storeCanonicalTranscript(
        sessionKey: String,
        agentID _: String?,
        messages: [OpenClawChatMessage],
        canonicalMessageIdempotencyKeys _: Set<String>) async
    {
        self.transcripts[sessionKey] = messages
        self.storedTranscripts.append(messages)
    }
}

/// Old conformers compile through the protocol defaults but cannot partition
/// selected-agent rosters, so scoped access must never reach this storage.
private actor LegacyTranscriptCache: OpenClawChatTranscriptCache {
    private var sessions: [OpenClawChatSessionEntry]

    init(sessions: [OpenClawChatSessionEntry] = []) {
        self.sessions = sessions
    }

    func loadSessions() async -> [OpenClawChatSessionEntry] {
        self.sessions
    }

    func loadTranscript(sessionKey _: String) async -> [OpenClawChatMessage] {
        []
    }

    func storeSessions(_ sessions: [OpenClawChatSessionEntry]) async {
        self.sessions = sessions
    }

    func storeCanonicalTranscript(
        sessionKey _: String,
        agentID _: String?,
        messages _: [OpenClawChatMessage],
        canonicalMessageIdempotencyKeys _: Set<String>) async
    {}
}

/// Minimal FIFO transport whose history responses can be gated during cold open.
private final class GatedHistoryChatTransport: @unchecked Sendable, OpenClawChatTransport {
    private let historyResult: @Sendable (String, Int) async throws -> OpenClawChatHistoryPayload
    private let historyRequestLock = NSLock()
    private var historyRequestCount = 0
    private var historyRequestWaiters: [(Int, CheckedContinuation<Void, Never>)] = []
    private let stream: AsyncStream<OpenClawChatTransportEvent>
    private let continuation: AsyncStream<OpenClawChatTransportEvent>.Continuation

    init(historyResult: @escaping @Sendable (String, Int) async throws -> OpenClawChatHistoryPayload) {
        self.historyResult = historyResult
        (self.stream, self.continuation) = AsyncStream.makeStream()
    }

    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        let requestNumber = self.historyRequestLock.withLock {
            self.historyRequestCount += 1
            self.historyRequestWaiters.removeAll { count, continuation in
                guard self.historyRequestCount >= count else { return false }
                continuation.resume()
                return true
            }
            return self.historyRequestCount
        }
        return try await self.historyResult(sessionKey, requestNumber)
    }

    func observedHistoryRequestCount() -> Int {
        self.historyRequestLock.withLock { self.historyRequestCount }
    }

    func waitForHistoryRequests(atLeast count: Int) async {
        await withCheckedContinuation { continuation in
            self.historyRequestLock.withLock {
                if self.historyRequestCount >= count {
                    continuation.resume()
                } else {
                    self.historyRequestWaiters.append((count, continuation))
                }
            }
        }
    }

    func sendMessage(
        sessionKey _: String,
        message _: String,
        thinking _: String,
        idempotencyKey: String,
        attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        OpenClawChatSendResponse(runId: idempotencyKey, status: "accepted")
    }

    func listSessions(
        limit _: Int?,
        search _: String?,
        archived _: Bool) async throws -> OpenClawChatSessionsListResponse
    {
        OpenClawChatSessionsListResponse(ts: nil, path: nil, count: 0, defaults: nil, sessions: [])
    }

    func requestHealth(timeoutMs _: Int) async throws -> Bool {
        true
    }

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        self.stream
    }
}

private struct TransportOfflineError: Error {}

@MainActor
private func makeViewModel(
    sessionKey: String = "main",
    transport: GatedHistoryChatTransport,
    activeAgentID: String? = nil,
    cache: any OpenClawChatTranscriptCache,
    load: Bool = true) -> OpenClawChatViewModel
{
    let vm = OpenClawChatViewModel(
        sessionKey: sessionKey,
        transport: transport,
        activeAgentId: activeAgentID,
        transcriptCache: cache)
    if load { vm.load() }
    return vm
}

struct ChatViewModelTranscriptCacheTests {
    @Test(arguments: [false, true])
    @MainActor
    func cachedOpeningUsesBundledHistoryUnlessInvalidated(invalidated: Bool) async {
        let cached = OpenClawChatMessage(
            role: "assistant", content: [.init(type: "text", text: "cached")], timestamp: 1)
        let live = historyPayload(
            sessionKey: "main", messages: [liveHistoryMessage(role: "assistant", text: "fresh", timestamp: 2)])
        let afterInvalidation = historyPayload(
            sessionKey: "main", messages: [liveHistoryMessage(role: "assistant", text: "updated", timestamp: 3)])
        let cache = TestTranscriptCache(transcripts: ["main": [cached]])
        let transport = GatedHistoryChatTransport { _, _ in invalidated ? afterInvalidation : live }
        let vm = makeViewModel(transport: transport, cache: cache, load: false)
        defer { vm.detachTransport() }

        let request = vm.beginHistoryRequest()
        vm.paintFromCacheIfNeeded(session: request.session)
        await vm.transcriptCacheReadTask?.value
        #expect(vm.isShowingCachedTranscript)
        #expect(await visibleTexts(vm) == ["cached"])

        if invalidated { vm.invalidateHistorySnapshots() }
        let result = await vm.refreshHistory(request: request, policy: .init(), openingPage: { live })
        #expect(result.applied)
        #expect(await visibleTexts(vm) == [invalidated ? "updated" : "fresh"])
        #expect(!vm.isShowingCachedTranscript)
        #expect(transport.observedHistoryRequestCount() == (invalidated ? 1 : 0))
    }

    @Test(arguments: [false, true])
    @MainActor
    func `reply streaming while a chat opens keeps its opening page`(beforePageRead: Bool) async {
        let cached = OpenClawChatMessage(
            role: "assistant", content: [.init(type: "text", text: "cached")], timestamp: 1)
        let live = OpenClawChatHistoryPayload(
            sessionKey: "main",
            sessionId: "running",
            messages: [liveHistoryMessage(role: "user", text: "question", timestamp: 2)],
            thinkingLevel: nil,
            sessionInfo: .init(hasActiveRun: true, key: "main"),
            inFlightRun: OpenClawChatInFlightRun(runId: "run", text: "Hel"))
        let transport = GatedHistoryChatTransport { _, _ in live }
        let vm = makeViewModel(
            transport: transport, cache: TestTranscriptCache(transcripts: ["main": [cached]]), load: false)
        defer { vm.detachTransport() }

        let request = vm.beginHistoryRequest()
        vm.paintFromCacheIfNeeded(session: request.session)
        await vm.transcriptCacheReadTask?.value

        let stream = { @MainActor @Sendable in
            _ = vm.handleTransportEvent(.chat(OpenClawChatEventPayload(
                runId: "run",
                sessionKey: "main",
                state: "delta",
                message: AnyCodable(["role": "assistant", "content": [["type": "text", "text": "Hello"]]]),
                errorMessage: nil)))
        }
        if beforePageRead { stream() }
        let result = await vm.refreshHistory(request: request, policy: .init(), openingPage: {
            if !beforePageRead { await stream() }
            return live
        })
        #expect(result.applied)
        #expect(await visibleTexts(vm) == ["question"])
        #expect(vm.streamingAssistantText == "Hello")
        #expect(vm.pendingRuns == ["run"])
        #expect(transport.observedHistoryRequestCount() == 0)
    }

    @Test
    @MainActor
    func invalidationDuringOpeningPageWaitDoesNotReadRetiredHistory() async {
        let cached = OpenClawChatMessage(
            role: "assistant", content: [.init(type: "text", text: "cached")], timestamp: 1)
        let cache = TestTranscriptCache(transcripts: ["main": [cached]])
        let transport = GatedHistoryChatTransport { _, _ in
            historyPayload(sessionKey: "main", messages: [])
        }
        let vm = makeViewModel(transport: transport, cache: cache, load: false)
        defer { vm.detachTransport() }

        let request = vm.beginHistoryRequest()
        vm.paintFromCacheIfNeeded(session: request.session)
        await vm.transcriptCacheReadTask?.value
        #expect(vm.isShowingCachedTranscript)

        let result = await vm.refreshHistory(request: request, policy: .init(), openingPage: {
            await vm.invalidateHistoryCursor()
            return nil
        })
        #expect(!result.applied)
        #expect(transport.observedHistoryRequestCount() == 0)
    }

    @Test(arguments: ["agent:main:main", "agent:other:main"])
    @MainActor
    func `canonical alias retains display but not live authority while fresh history waits`(
        destination: String) async throws
    {
        let (historyGate, releaseHistory) = AsyncStream<Void>.makeStream()
        defer { releaseHistory.finish() }
        let transport = GatedHistoryChatTransport { key, request in
            if request > 1 {
                var iterator = historyGate.makeAsyncIterator()
                _ = await iterator.next()
            }
            return OpenClawChatHistoryPayload(
                sessionKey: key,
                sessionId: "canonical-session",
                messages: request == 1
                    ? [liveHistoryMessage(role: "assistant", text: "Keep this answer", timestamp: 1)] : [],
                thinkingLevel: nil,
                sessionInfo: .init(hasActiveRun: false, key: "agent:main:main", agentId: "main"),
                deltaCursor: request == 1 ? "accepted-cursor" : nil)
        }
        let vm = OpenClawChatViewModel(
            sessionKey: "main",
            transport: transport,
            activeAgentId: "main",
            sessionRoutingContract: "per-sender|main|main")
        defer { vm.detachTransport() }
        vm.load()
        await vm.bootstrapTask?.value
        let rows = vm.messages.map(\.id)
        let generation = vm.sessionGeneration
        #expect(!rows.isEmpty && vm.hasAppliedLiveHistory && vm.healthOK)
        vm.input = "Unsent text"

        vm.switchSession(to: destination)
        let bootstrap = try #require(vm.bootstrapTask)
        await transport.waitForHistoryRequests(atLeast: 2)
        #expect(vm.messages.map(\.id) == (destination == "agent:main:main" ? rows : []))
        #expect(vm.sessionGeneration > generation)
        #expect(!vm.hasAppliedLiveHistory && !vm.healthOK)
        #expect(vm.historyDeltaCursor == nil)
        #expect(vm.pendingRunCount == 0)
        if destination == "agent:main:main" { #expect(vm.input == "Unsent text") }

        releaseHistory.yield(())
        await bootstrap.value
        #expect(vm.messages.isEmpty)
        #expect(!vm.isShowingCachedTranscript)
    }

    @Test(arguments: ["per-sender|main|main", "global|main|main"])
    @MainActor
    func `routing hydration retains only the accepted canonical destination`(contract: String) async {
        let (historyGate, releaseHistory) = AsyncStream<Void>.makeStream()
        defer { releaseHistory.finish() }
        let transport = GatedHistoryChatTransport { key, request in
            if request > 1 {
                var iterator = historyGate.makeAsyncIterator()
                _ = await iterator.next()
            }
            return OpenClawChatHistoryPayload(
                sessionKey: key,
                sessionId: "initial-session",
                messages: [liveHistoryMessage(role: "assistant", text: "Known owner", timestamp: 1)],
                thinkingLevel: nil,
                sessionInfo: .init(hasActiveRun: false, key: "agent:main:main", agentId: "main"))
        }
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { vm.detachTransport() }
        vm.load()
        await vm.bootstrapTask?.value
        vm.syncDeliveryIdentity(activeAgentId: "main", sessionRoutingContract: contract)
        await transport.waitForHistoryRequests(atLeast: 2)
        #expect(vm.messages.flatMap { $0.content.compactMap(\.text) } ==
            (contract == "per-sender|main|main" ? ["Known owner"] : []))
        releaseHistory.yield(())
        await vm.bootstrapTask?.value
    }

    @Test @MainActor
    func `retained presentation cannot keep a deleted answer on a foreground refresh`() async {
        let transport = GatedHistoryChatTransport { key, _ in
            OpenClawChatHistoryPayload(
                sessionKey: key, sessionId: "empty-session", messages: [], thinkingLevel: nil)
        }
        let vm = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { vm.detachTransport() }
        vm.replaceMessages([
            cacheMessage(role: "user", text: "Earlier question", timestamp: 1),
            cacheMessage(role: "assistant", text: "Deleted answer", timestamp: 2),
        ])
        vm.isShowingCachedTranscript = true
        await vm.resumeFromForeground().value
        #expect(vm.messages.isEmpty)
    }

    @Test func `cold open paints cached transcript then live history replaces it`() async throws {
        let cache = TestTranscriptCache(
            transcripts: [
                "main": [
                    cacheMessage(role: "user", text: "cached question", timestamp: 1000),
                    cacheMessage(role: "assistant", text: "cached answer", timestamp: 2000),
                ],
            ])
        let (historyGate, releaseHistory) = AsyncStream<Void>.makeStream()
        let transport = GatedHistoryChatTransport { sessionKey, _ in
            var iterator = historyGate.makeAsyncIterator()
            _ = await iterator.next()
            return historyPayload(sessionKey: sessionKey, messages: [
                liveHistoryMessage(role: "user", text: "cached question", timestamp: 1000),
                liveHistoryMessage(role: "assistant", text: "live answer", timestamp: 2000),
                liveHistoryMessage(role: "user", text: "newer turn", timestamp: 3000),
            ])
        }
        let vm = await makeViewModel(transport: transport, cache: cache)

        // Cache pre-paint lands while live history is still gated.
        await waitForObservedState {
            vm.isShowingCachedTranscript && vm.messages.count >= 2
        }
        #expect(await MainActor.run { vm.isShowingCachedTranscript && vm.messages.count == 2 })
        #expect(await visibleTexts(vm) == ["cached question", "cached answer"])

        releaseHistory.yield(())

        // Live history replaces the cached rows wholesale and clears the marker.
        let bootstrap = try #require(await MainActor.run { vm.bootstrapTask })
        await bootstrap.value
        #expect(await MainActor.run { vm.sessionId == "sess-live" })
        #expect(await visibleTexts(vm) == ["cached question", "live answer", "newer turn"])
        #expect(await MainActor.run { !vm.isShowingCachedTranscript })
    }

    @Test(.timeLimit(.minutes(1)), arguments: [false, true]) @MainActor
    func `offline history preserves queued media and recall in either load order`(cacheFirst: Bool) async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let now = Date().timeIntervalSince1970
        let photo = try OpenClawChatOutboxAttachment(
            type: "image",
            mimeType: "image/jpeg",
            fileName: "photo.jpg",
            data: makeChatAttachmentJPEG(width: 32, height: 24))
        let audio = OpenClawChatOutboxAttachment(
            type: "audio", mimeType: "audio/mp4", fileName: "clip.m4a", data: Data([1, 2]), durationSeconds: 4.5)
        let first = outboxCommand(id: "first", text: "Question", attachments: [photo, audio], createdAt: now)
        let second = outboxCommand(id: "second", text: "Earlier", createdAt: now + 1)
        try #require(await store.enqueueCommand(first))
        try #require(await store.enqueueCommand(second))
        let saved = try JSONDecoder().decode(OpenClawChatMessage.self, from: Data("""
        {"role":"user","timestamp":1000,"content":[{"type":"text","text":"Question"}],"__openclaw":{
          "idempotencyKey":"first:user","media":[
            {"url":"media://inbound/photo.jpg","kind":"image","contentType":"image/jpeg"},
            {"url":"media://inbound/clip.m4a","kind":"audio"}
          ]}}
        """.utf8))
        let history = [
            cacheMessage(role: "user", text: "Earlier", timestamp: 500),
            saved,
            cacheMessage(role: "assistant", text: "Answer", timestamp: 2000),
            cacheMessage(role: "user", text: "Later", timestamp: 3000),
            cacheMessage(role: "user", text: "Question", timestamp: 4000, idempotencyKey: "repeat:user"),
        ]
        await store.storeCanonicalTranscript(
            sessionKey: "main",
            agentID: nil,
            messages: history,
            canonicalMessageIdempotencyKeys: ["first:user", "repeat:user"])
        let rows = await store.loadTranscript(sessionKey: "main")
        try #require(rows.count == 5)
        #expect(rows[1].content.allSatisfy { $0.content == nil })
        let gate = OutboxTestGate()
        let outbox = ScriptedOutbox(base: store)
        if cacheFirst { await outbox.holdNextLoad() }
        let cache = TestTranscriptCache(transcripts: ["main": rows], transcriptGate: cacheFirst ? nil : gate)
        let vm = await makeOutboxViewModel(
            transport: OutboxTestTransport(healthy: false),
            outbox: outbox,
            transcriptCache: cache,
            activeAgentID: nil,
            sessionRoutingContract: nil)
        defer { vm.detachTransport() }
        vm.load()
        if cacheFirst {
            await vm.transcriptCacheReadTask?.value
        } else {
            try await waitForOutboxState { vm.hasRestoredOutboxMessages }
        }
        let visibleIDs = vm.messages.map(\.id)
        vm.input = "Draft"
        #expect(vm.recallPreviousInput(caretOnFirstLine: true))
        if !cacheFirst {
            #expect(vm.input == "Earlier")
            #expect(vm.recallPreviousInput(caretOnFirstLine: true))
        }
        #expect(vm.input == "Question")
        await outbox.releaseSnapshot()
        await gate.release()
        try await waitForOutboxState { vm.hasRestoredOutboxMessages }
        await vm.transcriptCacheReadTask?.value
        await vm.bootstrapTask?.value
        #expect(vm.isShowingCachedTranscript)
        #expect(await visibleTexts(vm) == ["Earlier", "Question", "Answer", "Later", "Question", "Earlier"])
        #expect(vm.messages.map(\.id).filter { visibleIDs.contains($0) } == visibleIDs)
        #expect(vm.messages.compactMap { vm.outboxState(for: $0.id) } == [.queued, .queued])
        let pending = try #require(vm.messages.first { $0.idempotencyKey == "first:user" })
        let image = try #require(pending.content.first { $0.mediaKind == .image })
        #expect(image.url == "media://inbound/photo.jpg")
        let bytes = try #require(image.content?.stringValue.flatMap { Data(base64Encoded: $0) })
        #expect(bytes == photo.data)
        #expect(ChatMediaImageDecoder.decodePixels(bytes, maxPixelSize: 32)?.width == 32)
        #if os(iOS)
        #expect(ChatUserImageSource(image)?.local?.data == photo.data)
        #endif
        #expect(pending.content.first { $0.mediaKind == .audio }?.durationSeconds == audio.durationSeconds)
        if cacheFirst {
            #expect(vm.recallPreviousInput(caretOnFirstLine: true))
            #expect(vm.input == "Later")
            #expect(vm.recallPreviousInput(caretOnFirstLine: true))
            #expect(vm.input == "Question")
        }
        #expect(vm.recallPreviousInput(caretOnFirstLine: true))
        #expect(vm.input == "Earlier")
        for expected in ["Question", "Later", "Question", "Earlier", "Draft"] {
            #expect(vm.recallNextInput())
            #expect(vm.input == expected)
        }
        #expect(await store.loadCommands() == [first, second])
    }

    @Test(arguments: [false, true]) @MainActor
    func `offline albums match pending pixels by photo rather than position`(cacheFirst: Bool) async throws {
        let (store, _, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let a = try makeChatAttachmentJPEG(width: 32, height: 16)
        let b = try makeChatAttachmentJPEG(width: 16, height: 32)
        func photo(_ name: String, _ data: Data) -> OpenClawChatOutboxAttachment {
            OpenClawChatOutboxAttachment(type: "image", mimeType: "image/jpeg", fileName: name, data: data)
        }
        let album = outboxCommand(id: "album", text: "Album", attachments: [photo("A.jpg", a), photo("B.jpg", b)])
        let ambiguous = outboxCommand(
            id: "ambiguous", text: "Ambiguous", attachments: [photo("same.jpg", a), photo("same.jpg", b)])
        try #require(await store.enqueueCommand(album))
        try #require(await store.enqueueCommand(ambiguous))
        let messages = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data("""
        [{"role":"user","timestamp":1,"content":[{"type":"text","text":"Album"}],"__openclaw":{
          "idempotencyKey":"album:user","media":[
            {"url":"media://inbound/B.jpg","kind":"image","contentType":"image/jpeg"},
            {"url":"media://inbound/A.jpg","kind":"image","contentType":"image/jpeg"}]}},
         {"role":"user","timestamp":2,"content":[{"type":"text","text":"Ambiguous"}],"__openclaw":{
          "idempotencyKey":"ambiguous:user","media":[
            {"url":"media://inbound/one.jpg","kind":"image","fileName":"same.jpg"},
            {"url":"media://inbound/two.jpg","kind":"image","fileName":"same.jpg"}]}}]
        """.utf8))
        await store.storeCanonicalTranscript(
            sessionKey: "main",
            agentID: "main",
            messages: messages,
            canonicalMessageIdempotencyKeys: ["album:user", "ambiguous:user"])
        let rows = await store.loadTranscript(sessionKey: "main", agentID: "main")
        try #require(rows.count == 2)
        let vm = await makeOutboxViewModel(transport: OutboxTestTransport(healthy: false), outbox: store)
        defer { vm.detachTransport() }
        let session = vm.currentSessionSnapshot()
        if cacheFirst { vm.paintCachedTranscript(rows, session: session) }
        await vm.restoreOutboxMessages(session: session)?.value
        if !cacheFirst { vm.paintCachedTranscript(rows, session: session) }
        try #require(vm.messages.count == 2)
        #expect(vm.messages.compactMap { vm.outboxState(for: $0.id) } == [.queued, .queued])
        let images = vm.messages[0].content.filter { $0.mediaKind == .image }
        try #require(images.map(\.url) == ["media://inbound/B.jpg", "media://inbound/A.jpg"])
        for (image, expected) in zip(images, [b, a]) {
            let bytes = try #require(image.content?.stringValue.flatMap { Data(base64Encoded: $0) })
            #expect(bytes == expected)
            let pixels = try #require(ChatMediaImageDecoder.decodePixels(bytes, maxPixelSize: 32))
            let original = try #require(ChatMediaImageDecoder.decodePixels(expected, maxPixelSize: 32))
            #expect(pixels.width == original.width)
            #expect(pixels.height == original.height)
            let actualData = try #require(pixels.dataProvider?.data) as Data
            let expectedData = try #require(original.dataProvider?.data) as Data
            #expect(actualData == expectedData)
        }
        let unresolved = vm.messages[1].content.filter { $0.mediaKind == .image }
        #expect(unresolved.map(\.url) == ["media://inbound/one.jpg", "media://inbound/two.jpg"])
        #expect(unresolved.allSatisfy { $0.content == nil })
    }

    @Test @MainActor
    func `offline recall returns the draft when a queued repeat evicts the oldest selection`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let history = (0..<100).map { cacheMessage(role: "user", text: "Question \($0)", timestamp: Double($0 + 1)) }
        await store.storeCanonicalTranscript(
            sessionKey: "main", agentID: "main", messages: history, canonicalMessageIdempotencyKeys: [])
        let rows = await store.loadTranscript(sessionKey: "main", agentID: "main")
        try #require(rows.count == 100)
        let repeatCommand = outboxCommand(id: "repeat", text: "Question 0")
        try #require(await store.enqueueCommand(repeatCommand))
        let vm = await makeOutboxViewModel(transport: OutboxTestTransport(healthy: false), outbox: store)
        await settleComposerDraft(vm)
        let session = vm.currentSessionSnapshot()
        vm.paintCachedTranscript(rows, session: session)
        let draft = "  Café\nunfinished  \n"
        vm.input = draft
        for _ in 0..<100 {
            try #require(vm.recallPreviousInput(caretOnFirstLine: true))
        }
        try #require(vm.input == "Question 0")
        await vm.restoreOutboxMessages(session: session)?.value
        try #require(vm.messages.count == 101 && vm.messages.last?.idempotencyKey == "repeat:user")
        #expect(vm.input.utf8.elementsEqual(draft.utf8))
        for cancel in [true, false] {
            #expect(vm.recallPreviousInput(caretOnFirstLine: true))
            #expect(vm.input == "Question 0")
            #expect(cancel ? vm.cancelInputRecall() : vm.recallNextInput())
            #expect(vm.input.utf8.elementsEqual(draft.utf8))
        }
        vm.detachTransport()
        await settleComposerDraft(vm)
        try databases.close()
        let reopened = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? reopened.close() }
        let restored = await makeOutboxViewModel(
            transport: OutboxTestTransport(healthy: false), outbox: reopened.store(gatewayID: "gw-test"))
        defer { restored.detachTransport() }
        await settleComposerDraft(restored)
        #expect(restored.input.utf8.elementsEqual(draft.utf8))
    }

    @Test func `offline cold open keeps cached transcript browsable`() async throws {
        let cache = TestTranscriptCache(
            transcripts: [
                "main": [cacheMessage(role: "assistant", text: "offline answer", timestamp: 1000)],
            ])
        let transport = GatedHistoryChatTransport { _, _ in
            throw TransportOfflineError()
        }
        let vm = await makeViewModel(transport: transport, cache: cache)

        await waitForObservedState {
            vm.isShowingCachedTranscript && !vm.messages.isEmpty
        }
        let bootstrap = try #require(await MainActor.run { vm.bootstrapTask })
        await bootstrap.value
        #expect(await MainActor.run { !vm.isLoading })
        // The failed live request must not clear the cached transcript.
        #expect(await visibleTexts(vm) == ["offline answer"])
        #expect(await MainActor.run { vm.isShowingCachedTranscript })
    }

    @Test func `live history is written through to cache`() async {
        let cache = TestTranscriptCache()
        let transport = GatedHistoryChatTransport { sessionKey, _ in
            historyPayload(
                sessionKey: sessionKey,
                messages: [liveHistoryMessage(role: "assistant", text: "hello", timestamp: 1000)])
        }
        let vm = await makeViewModel(transport: transport, cache: cache)

        await vm.bootstrapTask?.value
        let write = await MainActor.run { vm.pendingCacheWriteTask }
        await write?.value
        #expect(await !cache.storedTranscripts.isEmpty)
        let stored = await cache.loadTranscript(sessionKey: "main")
        #expect(stored.map { $0.content.compactMap(\.text).joined() } == ["hello"])
        _ = vm
    }

    @Test func `optimistic echo is not written through as canonical history`() async throws {
        let cache = TestTranscriptCache()
        let transport = GatedHistoryChatTransport { sessionKey, requestNumber in
            historyPayload(
                sessionKey: sessionKey,
                messages: requestNumber == 1
                    ? [liveHistoryMessage(role: "assistant", text: "canonical answer", timestamp: 1000)]
                    : [])
        }
        let vm = await makeViewModel(transport: transport, cache: cache)
        let bootstrap = try #require(await MainActor.run { vm.bootstrapTask })
        await bootstrap.value
        #expect(await MainActor.run { vm.sessionId == "sess-live" && !vm.isLoading })
        let send = await MainActor.run {
            vm.input = "optimistic only"
            return vm.send()
        }
        await send?.value
        await transport.waitForHistoryRequests(atLeast: 2)
        #expect(transport.observedHistoryRequestCount() >= 2)

        #expect(await visibleTexts(vm) == ["canonical answer", "optimistic only"])
        #expect(await cache.storedTranscripts.count == 1)
        #expect(await cache.storedTranscripts.last?.count == 1)
        #expect(
            await cache.loadTranscript(sessionKey: "main")
                .flatMap { $0.content.compactMap(\.text) } == ["canonical answer"])
    }

    @Test @MainActor func `late cache prepaint cannot replace a live transient roster row`() async throws {
        func rows(_ label: String, date: Int) throws -> [OpenClawChatSessionEntry] {
            try JSONDecoder().decode(OpenClawChatSessionsListResponse.self, from: Data(#"""
            {"sessions":[{"key":"agent:main:thread","agentId":"main","sessionId":"thread",
            "label":"\#(label)","updatedAt":\#(date)}]}
            """#.utf8)).sessions
        }
        let (started, startedSignal) = AsyncStream<Void>.makeStream()
        let (release, releaseSignal) = AsyncStream<Void>.makeStream()
        let (painted, paintedSignal) = AsyncStream<Void>.makeStream()
        let cache = try TestTranscriptCache(sessions: rows("Cached", date: 10), loadSessionsHook: {
            startedSignal.yield(())
            for await _ in release {
                break
            }
        })
        let transport = GatedHistoryChatTransport { key, _ in historyPayload(sessionKey: key) }
        let vm = makeViewModel(transport: transport, activeAgentID: "main", cache: cache, load: false)
        defer { vm.detachTransport() }
        vm.enableSidebarData()
        let owner = try #require(vm.sidebarData)
        vm.paintFromCacheIfNeeded(session: vm.currentSessionSnapshot())
        for await _ in started {
            break
        }
        let refs = try owner.receive(rows("Live query", date: 20), read: owner.beginRead())
        withObservationTracking { _ = vm.sessions } onChange: { paintedSignal.yield(()) }
        releaseSignal.yield(())
        for await _ in painted {
            break
        }
        #expect(owner.project(refs).first?.label == "Live query")
        #expect(vm.sessions.first?.label == "Live query")
    }

    @Test func `stale cached sessions never overwrite live empty session list`() async throws {
        // A live empty sessions.list response stays authoritative if a delayed cache read resolves afterwards.
        var releaseSessions: AsyncStream<Void>.Continuation!
        let sessionsGate = AsyncStream<Void> { releaseSessions = $0 }
        let release = try #require(releaseSessions)
        let cache = TestTranscriptCache(
            sessions: [cacheSessionEntry(key: "stale-session", updatedAt: 1000)],
            loadSessionsHook: {
                var iterator = sessionsGate.makeAsyncIterator()
                _ = await iterator.next()
            })
        let transport = GatedHistoryChatTransport { sessionKey, _ in
            historyPayload(sessionKey: sessionKey)
        }
        let vm = await makeViewModel(transport: transport, cache: cache)
        // Bootstrap completes with a live empty session list while the cache
        // read is still gated.
        let bootstrap = try #require(await MainActor.run { vm.bootstrapTask })
        await bootstrap.value
        #expect(await MainActor.run { vm.sessionId == "sess-live" && !vm.isLoading })
        release.yield(())
        try await Task.sleep(nanoseconds: 100_000_000)
        #expect(await MainActor.run { vm.sessions.isEmpty })
    }

    @Test(arguments: ["global", "agent:main:work"])
    func `cached global digest follows its conversation owner during an ambient agent update`(
        sessionKey: String) async throws
    {
        var releaseSessions: AsyncStream<Void>.Continuation!
        let sessionsGate = AsyncStream<Void> { releaseSessions = $0 }
        let release = try #require(releaseSessions)
        var loadStarted: AsyncStream<Void>.Continuation!
        let started = AsyncStream<Void> { loadStarted = $0 }
        let startedSignal = try #require(loadStarted)
        var startedIterator = started.makeAsyncIterator()
        var global = cacheSessionEntry(key: "global", updatedAt: 1000)
        global.agentId = "main"
        global.observerDigest = OpenClawChatSessionObserverDigest(
            agentId: "main",
            runId: "run-main",
            revision: 3,
            updatedAt: 1000,
            headline: "Main owner",
            health: "on-track")
        let cache = TestTranscriptCache(
            sessions: [global],
            loadSessionsHook: {
                startedSignal.yield(())
                var iterator = sessionsGate.makeAsyncIterator()
                _ = await iterator.next()
            })
        let transport = GatedHistoryChatTransport { sessionKey, _ in
            historyPayload(sessionKey: sessionKey, sessionID: "unused-live-session")
        }
        let vm = await makeViewModel(
            sessionKey: sessionKey,
            transport: transport,
            activeAgentID: "main",
            cache: cache,
            load: false)
        let snapshot = await MainActor.run { vm.currentSessionSnapshot() }
        await MainActor.run { vm.paintFromCacheIfNeeded(session: snapshot) }
        _ = await startedIterator.next()

        await MainActor.run { vm.syncActiveAgentId("work") }
        release.finish()
        if sessionKey == "global" {
            try await Task.sleep(nanoseconds: 100_000_000)
            #expect(await MainActor.run { vm.selectedAgentID } == "work")
            #expect(await MainActor.run { vm.sessions.isEmpty })
        } else {
            await waitForObservedState {
                !vm.sessions.isEmpty
            }
            #expect(await MainActor.run { vm.selectedAgentID } == "main")
            #expect(await MainActor.run { vm.sessions.map(\.key) } == ["global"])
            #expect(await MainActor.run { vm.sessions.first?.observerDigest?.agentId } == "main")
        }
    }

    @Test func `legacy cache cannot paint an ownerless roster for either selected agent`() async throws {
        var global = cacheSessionEntry(key: "global", updatedAt: 1000)
        global.observerDigest = OpenClawChatSessionObserverDigest(
            runId: "run-legacy",
            revision: 3,
            updatedAt: 1000,
            headline: "Ambiguous legacy owner",
            health: "on-track")
        let cache = LegacyTranscriptCache(sessions: [global])
        let transport = GatedHistoryChatTransport { sessionKey, _ in
            historyPayload(sessionKey: sessionKey, sessionID: "unused-live-session")
        }
        let vm = await makeViewModel(
            sessionKey: "agent:work:main",
            transport: transport,
            activeAgentID: "work",
            cache: cache,
            load: false)
        let snapshot = await MainActor.run { vm.currentSessionSnapshot() }

        await MainActor.run { vm.paintFromCacheIfNeeded(session: snapshot) }
        try await Task.sleep(nanoseconds: 100_000_000)

        await MainActor.run { vm.syncActiveAgentId("gadget") }
        let switchedSnapshot = await MainActor.run { vm.currentSessionSnapshot() }
        await MainActor.run { vm.paintFromCacheIfNeeded(session: switchedSnapshot) }
        try await Task.sleep(nanoseconds: 100_000_000)

        #expect(await MainActor.run { vm.sessions.isEmpty })
    }

    @Test func `legacy cache rejects scoped roster writes`() async {
        let original = cacheSessionEntry(key: "agent-a", updatedAt: 1000)
        let cache = LegacyTranscriptCache(sessions: [original])

        await cache.storeSessions(
            [cacheSessionEntry(key: "agent-b", updatedAt: 2000)],
            agentID: "agent-b")

        #expect(await cache.loadSessions().map(\.key) == ["agent-a"])
        #expect(await cache.loadSessions(agentID: "agent-a").isEmpty)
        #expect(await cache.loadSessions(agentID: "agent-b").isEmpty)
    }

    @Test(arguments: ["main", "gadget"])
    func `cached session prepaint stays within the selected agent`(defaultAgentID: String) async {
        var matchingBare = cacheSessionEntry(key: "shared-tool", updatedAt: 2000)
        matchingBare.agentId = "main"
        var foreignBare = cacheSessionEntry(key: "foreign-tool", updatedAt: 1750)
        foreignBare.agentId = "gadget"
        var foreignGlobal = cacheSessionEntry(key: "global", updatedAt: 1500)
        foreignGlobal.agentId = "gadget"
        let cache = TestTranscriptCache(sessions: [
            cacheSessionEntry(key: "agent:main:owned", updatedAt: 3000),
            cacheSessionEntry(key: "agent:gadget:foreign", updatedAt: 2500),
            matchingBare,
            foreignBare,
            foreignGlobal,
            cacheSessionEntry(key: "legacy-ownerless", updatedAt: 1000),
        ])
        let transport = GatedHistoryChatTransport { sessionKey, _ in
            historyPayload(sessionKey: sessionKey, sessionID: "unused-live-session")
        }
        let vm = await makeViewModel(
            sessionKey: "agent:main:main",
            transport: transport,
            activeAgentID: defaultAgentID,
            cache: cache,
            load: false)
        let snapshot = await MainActor.run { vm.currentSessionSnapshot() }

        await MainActor.run { vm.paintFromCacheIfNeeded(session: snapshot) }
        await waitForObservedState {
            !vm.sessions.isEmpty
        }

        #expect(await MainActor.run { vm.sessions.map(\.key) } == [
            "agent:main:owned",
            "shared-tool",
            "legacy-ownerless",
        ])
    }

    @Test func `session cache strips active markers and preserves terminal recap`() {
        var active = cacheSessionEntry(key: "active", updatedAt: 2000)
        active.status = "running"
        active.hasActiveRun = true
        active.activeRunIds = ["run-active"]
        active.hasActiveSubagentRun = true
        active.startedAt = 1000
        active.endedAt = 2000
        active.runtimeMs = 1000
        active.outputTokens = 42

        let projected = OpenClawChatViewModel.durableSessionCacheProjection(active)
        #expect(projected.status == nil)
        #expect(projected.hasActiveRun == nil)
        #expect(projected.activeRunIds == nil)
        #expect(projected.hasActiveSubagentRun == nil)
        #expect(projected.startedAt == nil)
        #expect(projected.endedAt == 2000)
        #expect(projected.runtimeMs == 1000)
        #expect(projected.outputTokens == 42)

        var terminal = active
        terminal.status = "done"
        terminal.hasActiveRun = false
        terminal.activeRunIds = []
        terminal.hasActiveSubagentRun = false
        let terminalProjection = OpenClawChatViewModel.durableSessionCacheProjection(terminal)
        #expect(terminalProjection.status == "done")
        #expect(terminalProjection.startedAt == 1000)
    }

    @Test func `empty live history wins over cached transcript`() async throws {
        // Whichever order the cache pre-paint and the live (empty) history
        // land in, live history is authoritative and the cached rows must go.
        let cache = TestTranscriptCache(
            transcripts: [
                "main": [cacheMessage(role: "assistant", text: "stale cached", timestamp: 500)],
            ])
        let transport = GatedHistoryChatTransport { sessionKey, _ in
            historyPayload(sessionKey: sessionKey)
        }
        let vm = await makeViewModel(transport: transport, cache: cache)
        let bootstrap = try #require(await MainActor.run { vm.bootstrapTask })
        await bootstrap.value
        #expect(await MainActor.run { vm.sessionId == "sess-live" && !vm.isLoading })
        // Give any straggling cache paint a chance to (incorrectly) land.
        try await Task.sleep(nanoseconds: 100_000_000)
        #expect(await MainActor.run { vm.messages.isEmpty })
        #expect(await MainActor.run { !vm.isShowingCachedTranscript })
    }
}
