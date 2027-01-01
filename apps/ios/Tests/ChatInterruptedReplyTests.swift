import XCTest
@testable import OpenClawChatUI

@MainActor
final class ChatInterruptedReplyTests: XCTestCase {
    private struct Transport: OpenClawChatTransport {
        var history = #"{"sessionKey":"main","messages":[]}"#
        var historyFails = false

        func requestHistory(sessionKey _: String) async throws -> OpenClawChatHistoryPayload {
            if self.historyFails { throw URLError(.notConnectedToInternet) }
            return try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(self.history.utf8))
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

    private actor RecordingCache: OpenClawChatTranscriptCache {
        private(set) var stored: [OpenClawChatMessage]?

        func loadTranscript(sessionKey _: String) async -> [OpenClawChatMessage] {
            []
        }

        func loadSessions() async -> [OpenClawChatSessionEntry] {
            []
        }

        func storeSessions(_: [OpenClawChatSessionEntry]) async {}

        func storeCanonicalTranscript(
            sessionKey _: String,
            agentID _: String?,
            messages: [OpenClawChatMessage],
            canonicalMessageIdempotencyKeys _: Set<String>) async
        {
            self.stored = messages
        }
    }

    private func streamThenStop(_ model: OpenClawChatViewModel) async throws {
        let delta = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"delta","message":{"role":"assistant","content":"First part"}}
        """#.utf8))
        model.handleTransportEvent(.chat(delta))
        XCTAssertEqual(model.streamingAssistantText, "First part")
        let abort = OpenClawChatEventPayload(
            runId: "r", sessionKey: "main", state: "aborted", message: nil, errorMessage: nil)
        await model.handleTransportEvent(.chat(abort))?.value
    }

    func testAbortKeepsStreamedWordsWhileHistoryCatchesUp() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        try await self.streamThenStop(model)
        XCTAssertFalse(model.hasBlockingRunActivity)
        XCTAssertNil(model.errorText)
        XCTAssertEqual(model.transcriptMessages.map(\.rawText), ["First part"])
        XCTAssertEqual(model.transcriptMessages.filter(\.isInterruptedReply).count, 1)
        let abort = OpenClawChatEventPayload(
            runId: "r", sessionKey: "main", state: "aborted", message: nil, errorMessage: nil)
        await model.handleTransportEvent(.chat(abort))?.value
        XCTAssertEqual(model.transcriptMessages.count, 1)
        let saved = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data(#"""
        {"sessionKey":"main","message":{"role":"assistant","content":"First part, as saved","stopReason":"stop",
         "openclawAbort":{"aborted":true,"origin":"rpc","runId":"r"},"idempotencyKey":"r:assistant"}}
        """#.utf8))
        let identity = model.transcriptMessages.first?.id
        await model.handleTransportEvent(.sessionMessage(saved))?.value
        XCTAssertEqual(model.transcriptMessages.map(\.id), try [XCTUnwrap(identity)])
        XCTAssertEqual(model.transcriptMessages.map(\.rawText), ["First part, as saved"])
        XCTAssertTrue(try XCTUnwrap(model.transcriptMessages.first).isInterruptedReply)
    }

    func testStoppedReplyThatWasNotSavedStaysReadableAndSaysSo() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        try await self.streamThenStop(model)
        XCTAssertNil(model.statusStrip.current)
        let unsaved = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"error","stopReason":"aborted-partial-persistence-failed",
         "errorMessage":"Stopped, but a reply could not be saved to history."}
        """#.utf8))
        await model.handleTransportEvent(.chat(unsaved))?.value
        XCTAssertEqual(model.statusStrip.current?.text, "Reply not saved. Copy it to keep it")
        XCTAssertEqual(model.transcriptMessages.map(\.rawText), ["First part"])
    }

    func testSavedRowWithoutAbortMarkerKeepsTheStopSeenLive() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        try await self.streamThenStop(model)
        let saved = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data(#"""
        {"sessionKey":"main","message":{"role":"assistant","content":"First part","stopReason":"aborted",
         "__openclaw":{"runId":"r"}}}
        """#.utf8))
        let identity = model.transcriptMessages.first?.id
        await model.handleTransportEvent(.sessionMessage(saved))?.value
        XCTAssertEqual(model.transcriptMessages.map(\.id), try [XCTUnwrap(identity)])
        XCTAssertTrue(try XCTUnwrap(model.transcriptMessages.first).isInterruptedReply)
    }

    func testStopAfterTheSavedReplyMarksItInPlace() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        let saved = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data(#"""
        {"sessionKey":"main","message":{"role":"assistant","content":"Partial","stopReason":"aborted",
         "__openclaw":{"runId":"r"}}}
        """#.utf8))
        await model.handleTransportEvent(.sessionMessage(saved))?.value
        XCTAssertFalse(try XCTUnwrap(model.transcriptMessages.first).isInterruptedReply)
        let abort = OpenClawChatEventPayload(
            runId: "r", sessionKey: "main", state: "aborted", message: nil, errorMessage: nil)
        await model.handleTransportEvent(.chat(abort))?.value
        XCTAssertEqual(model.transcriptMessages.map(\.rawText), ["Partial"])
        XCTAssertTrue(try XCTUnwrap(model.transcriptMessages.first).isInterruptedReply)
    }

    func testStopWithNewerTextReplacesTheLiveBubble() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.pendingRuns.insert("r")
        let delta = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"delta","message":{"role":"assistant","content":"First part"}}
        """#.utf8))
        model.handleTransportEvent(.chat(delta))
        XCTAssertEqual(model.streamingAssistantText, "First part")
        let abort = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"aborted",
         "message":{"role":"assistant","content":"First part, as saved"}}
        """#.utf8))
        let refresh = model.handleTransportEvent(.chat(abort))
        XCTAssertEqual(model.transcriptMessages.map(\.rawText), ["First part, as saved"])
        XCTAssertNil(model.liveText(model.streamingAssistantText))
        await refresh?.value
    }

    func testStopKeepsTextSavedBeforeAToolInItsOwnRow() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.pendingRuns.insert("r")
        let saved = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data(#"""
        {"sessionKey":"main","message":{"role":"assistant","stopReason":"toolUse","__openclaw":{"runId":"r"},
         "content":[{"type":"text","text":"Saved."},{"type":"toolCall","id":"c1","name":"exec","arguments":{}}]}}
        """#.utf8))
        await model.handleTransportEvent(.sessionMessage(saved))?.value
        let delta = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"delta","message":{"role":"assistant","content":"Tail."}}
        """#.utf8))
        model.handleTransportEvent(.chat(delta))
        let abort = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"aborted",
         "message":{"role":"assistant","content":[{"type":"text","text":"Saved.\n\nTail."},
          {"type":"canvas","id":"w1"}],
          "openclawDisplayContent":[{"type":"text","text":"Tail."},{"type":"canvas","id":"w1"}]}}
        """#.utf8))
        await model.handleTransportEvent(.chat(abort))?.value
        XCTAssertEqual(model.transcriptMessages.filter { $0.rawText.contains("Saved.") }.count, 1)
        let interrupted = model.transcriptMessages.filter(\.isInterruptedReply)
        XCTAssertEqual(interrupted.map(\.rawText), ["Tail."])
        XCTAssertEqual(interrupted.first?.content.map(\.type), ["text", "canvas"])
        let savedStop = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data(#"""
        {"sessionKey":"main","message":{"role":"assistant","content":"Tail.","__openclaw":{"runId":"r"},
         "openclawAbort":{"aborted":true,"runId":"r"}}}
        """#.utf8))
        await model.handleTransportEvent(.sessionMessage(savedStop))?.value
        self.assertSingleStoppedTail(in: model)
    }

    func testHistoryAdoptionKeepsTheStoppedReplyIntact() async throws {
        let transport = Transport(history: #"""
        {"sessionKey":"main","messages":[
         {"role":"user","content":"Go","timestamp":1},
         {"role":"assistant","stopReason":"toolUse","timestamp":2,"__openclaw":{"runId":"r","id":"h1"},
          "content":[{"type":"text","text":"Saved."},{"type":"toolCall","id":"c1","name":"exec","arguments":{}}]},
         {"role":"assistant","content":"Tail.","timestamp":3,"__openclaw":{"runId":"r","id":"h2"},
          "openclawAbort":{"aborted":true,"runId":"r"}}]}
        """#)
        let cache = RecordingCache()
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport, transcriptCache: cache)
        defer { model.detachTransport() }
        model.pendingRuns.insert("r")
        let delta = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"delta","message":{"role":"assistant","content":"Tail."}}
        """#.utf8))
        model.handleTransportEvent(.chat(delta))
        let abort = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"aborted",
         "message":{"role":"assistant","content":[{"type":"text","text":"Saved.\n\nTail."},
          {"type":"canvas","id":"w1"}],
          "openclawDisplayContent":[{"type":"text","text":"Tail."},{"type":"canvas","id":"w1"}]}}
        """#.utf8))
        await model.handleTransportEvent(.chat(abort))?.value
        self.assertSingleStoppedTail(in: model)
        _ = await model.refreshHistoryAfterRun()
        await model.pendingCacheWriteTask?.value
        self.assertSingleStoppedTail(in: model)
        let recorded = await cache.stored
        let stored = try XCTUnwrap(recorded)
        XCTAssertEqual(stored.filter { $0.rawText.contains("Saved.") }.count, 1)
        XCTAssertEqual(stored.filter(\.isInterruptedReply).map(\.rawText), ["Tail."])
        XCTAssertEqual(stored.first(where: \.isInterruptedReply)?.content.compactMap(\.type), ["text", "canvas"])
    }

    func testStopKeepsTextThatRepeatsAnEarlierRow() async throws {
        let transport = Transport(history: #"""
        {"sessionKey":"main","messages":[
         {"role":"user","content":"Go","timestamp":1},
         {"role":"assistant","stopReason":"toolUse","timestamp":2,"__openclaw":{"runId":"r","id":"h1"},
          "content":[{"type":"text","text":"Saved."},{"type":"toolCall","id":"c1","name":"exec","arguments":{}}]},
         {"role":"assistant","content":"Saved.\n\nTail.","timestamp":3,
          "__openclaw":{"runId":"r","id":"h2"},"openclawAbort":{"aborted":true,"runId":"r"}}]}
        """#)
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        model.pendingRuns.insert("r")
        let abort = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"aborted",
         "message":{"role":"assistant","content":"Saved.\n\nSaved.\n\nTail.",
          "openclawDisplayContent":[{"type":"text","text":"Saved.\n\nTail."}]}}
        """#.utf8))
        await model.handleTransportEvent(.chat(abort))?.value
        XCTAssertEqual(model.transcriptMessages.filter(\.isInterruptedReply).map(\.rawText), ["Saved.\n\nTail."])
        _ = await model.refreshHistoryAfterRun()
        XCTAssertEqual(model.transcriptMessages.filter(\.isInterruptedReply).map(\.rawText), ["Saved.\n\nTail."])
        XCTAssertEqual(model.transcriptMessages.filter { $0.rawText.contains("Saved.") }.count, 2)
    }

    func testStopWithoutMessageKeepsTheLiveTailItShowed() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.pendingRuns.insert("r")
        let saved = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data(#"""
        {"sessionKey":"main","message":{"role":"assistant","stopReason":"toolUse","__openclaw":{"runId":"r"},
         "content":[{"type":"text","text":"Saved."},{"type":"toolCall","id":"c1","name":"exec","arguments":{}}]}}
        """#.utf8))
        await model.handleTransportEvent(.sessionMessage(saved))?.value
        let delta = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"delta","message":{"role":"assistant","content":"Saved.\n\nTail."}}
        """#.utf8))
        model.handleTransportEvent(.chat(delta))
        let stopped = try JSONDecoder().decode(OpenClawAgentEventPayload.self, from: Data(#"""
        {"runId":"r","stream":"lifecycle","data":{"phase":"end","aborted":true}}
        """#.utf8))
        await model.handleTransportEvent(.agent(stopped))?.value
        XCTAssertEqual(model.transcriptMessages.filter(\.isInterruptedReply).map(\.rawText), ["Saved.\n\nTail."])
    }

    func testStopShowsTheGatewayDisplayTailWhenSavedTextIsNotAPrefix() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.pendingRuns.insert("r")
        let saved = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data(#"""
        {"sessionKey":"main","message":{"role":"assistant","stopReason":"toolUse","__openclaw":{"runId":"r"},
         "content":[{"type":"text","text":"Saved."},{"type":"toolCall","id":"c1","name":"exec","arguments":{}}]}}
        """#.utf8))
        await model.handleTransportEvent(.sessionMessage(saved))?.value
        let delta = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"delta","message":{"role":"assistant","content":"Draft.\n\nSaved."}}
        """#.utf8))
        model.handleTransportEvent(.chat(delta))
        let abort = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"aborted",
         "message":{"role":"assistant","content":"Draft.\n\nSaved.\n\nTail.",
          "openclawDisplayContent":[{"type":"text","text":"Draft.\n\nTail."}]}}
        """#.utf8))
        let refresh = model.handleTransportEvent(.chat(abort))
        XCTAssertNil(model.liveText(model.streamingAssistantText))
        await refresh?.value
        XCTAssertEqual(model.transcriptMessages.filter { $0.rawText.contains("Saved.") }.count, 1)
        XCTAssertEqual(model.transcriptMessages.filter(\.isInterruptedReply).map(\.rawText), ["Draft.\n\nTail."])
    }

    func testOlderGatewayStopKeepsSavedTextOnce() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.pendingRuns.insert("r")
        let saved = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data(#"""
        {"sessionKey":"main","message":{"role":"assistant","stopReason":"toolUse","__openclaw":{"runId":"r"},
         "content":[{"type":"text","text":"Saved."},{"type":"toolCall","id":"c1","name":"exec","arguments":{}}]}}
        """#.utf8))
        await model.handleTransportEvent(.sessionMessage(saved))?.value
        let delta = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"delta","message":{"role":"assistant","content":"Tail."}}
        """#.utf8))
        model.handleTransportEvent(.chat(delta))
        let abort = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"aborted","message":{"role":"assistant","content":"Saved.\n\nTail."}}
        """#.utf8))
        await model.handleTransportEvent(.chat(abort))?.value
        XCTAssertEqual(model.transcriptMessages.filter { $0.rawText.contains("Saved.") }.count, 1)
        XCTAssertEqual(model.transcriptMessages.filter(\.isInterruptedReply).map(\.rawText), ["Tail."])
        let savedStop = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data(#"""
        {"sessionKey":"main","message":{"role":"assistant","content":"Saved.\n\nTail.","__openclaw":{"runId":"r"},
         "openclawAbort":{"aborted":true,"runId":"r"}}}
        """#.utf8))
        await model.handleTransportEvent(.sessionMessage(savedStop))?.value
        XCTAssertEqual(model.transcriptMessages.filter { $0.rawText.contains("Saved.") }.count, 1)
        XCTAssertEqual(model.transcriptMessages.filter(\.isInterruptedReply).map(\.rawText), ["Tail."])
    }

    func testOlderGatewayStopKeepsRepeatedUnsavedText() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.pendingRuns.insert("r")
        let delta = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"delta","message":{"role":"assistant","content":"Try again."}}
        """#.utf8))
        model.handleTransportEvent(.chat(delta))
        let abort = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"aborted",
         "message":{"role":"assistant","content":"Try again.\n\nTry again."}}
        """#.utf8))
        await model.handleTransportEvent(.chat(abort))?.value
        XCTAssertEqual(
            model.transcriptMessages.filter(\.isInterruptedReply).map(\.rawText),
            ["Try again.\n\nTry again."])
        let savedStop = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data(#"""
        {"sessionKey":"main","message":{"role":"assistant","content":"Try again.\n\nTry again.","__openclaw":{"runId":"r"},
         "openclawAbort":{"aborted":true,"runId":"r"}}}
        """#.utf8))
        await model.handleTransportEvent(.sessionMessage(savedStop))?.value
        XCTAssertEqual(
            model.transcriptMessages.filter(\.isInterruptedReply).map(\.rawText),
            ["Try again.\n\nTry again."])
    }

    func testOlderGatewayStopKeepsTextThatOnlyLooksLikeSavedText() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.pendingRuns.insert("r")
        let saved = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data(#"""
        {"sessionKey":"main","message":{"role":"assistant","stopReason":"toolUse","__openclaw":{"runId":"r"},
         "content":[{"type":"text","text":"Draft text."},{"type":"toolCall","id":"c1","name":"exec","arguments":{}}]}}
        """#.utf8))
        await model.handleTransportEvent(.sessionMessage(saved))?.value
        let full = "Drafttext.\n\nDraft text.\n\nTail."
        let abort = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"aborted",
         "message":{"role":"assistant","content":"Drafttext.\n\nDraft text.\n\nTail."}}
        """#.utf8))
        await model.handleTransportEvent(.chat(abort))?.value
        XCTAssertEqual(model.transcriptMessages.filter(\.isInterruptedReply).map(\.rawText), [full])
        let savedStop = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data(#"""
        {"sessionKey":"main","message":{"role":"assistant","content":"Drafttext.\n\nDraft text.\n\nTail.",
         "__openclaw":{"runId":"r"},"openclawAbort":{"aborted":true,"runId":"r"}}}
        """#.utf8))
        await model.handleTransportEvent(.sessionMessage(savedStop))?.value
        XCTAssertEqual(model.transcriptMessages.filter(\.isInterruptedReply).map(\.rawText), [full])
    }

    func testOlderGatewayStopKeepsTheBufferWhenSavedTextRepeats() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.pendingRuns.insert("r")
        let saved = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data(#"""
        {"sessionKey":"main","message":{"role":"assistant","stopReason":"toolUse","__openclaw":{"runId":"r"},
         "content":[{"type":"text","text":"Saved."},{"type":"toolCall","id":"c1","name":"exec","arguments":{}}]}}
        """#.utf8))
        await model.handleTransportEvent(.sessionMessage(saved))?.value
        let full = "Saved.\n\nDraft.\n\nSaved.\n\nTail."
        let abort = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"aborted",
         "message":{"role":"assistant","content":"Saved.\n\nDraft.\n\nSaved.\n\nTail."}}
        """#.utf8))
        await model.handleTransportEvent(.chat(abort))?.value
        XCTAssertEqual(model.transcriptMessages.filter(\.isInterruptedReply).map(\.rawText), [full])
        let savedStop = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data(#"""
        {"sessionKey":"main","message":{"role":"assistant","content":"Saved.\n\nDraft.\n\nSaved.\n\nTail.",
         "__openclaw":{"runId":"r"},"openclawAbort":{"aborted":true,"runId":"r"}}}
        """#.utf8))
        await model.handleTransportEvent(.sessionMessage(savedStop))?.value
        XCTAssertEqual(model.transcriptMessages.filter(\.isInterruptedReply).map(\.rawText), [full])
    }

    func testOlderGatewayStopKeepsTheBufferWhenSavedRowsRepeat() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.pendingRuns.insert("r")
        for (call, text) in [("c1", "A."), ("c2", "B.")] {
            let saved = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data("""
            {"sessionKey":"main","message":{"role":"assistant","stopReason":"toolUse","__openclaw":{"runId":"r"},
             "content":[{"type":"text","text":"\(text)"},{"type":"toolCall","id":"\(call)","name":"exec","arguments":{}}]}}
            """.utf8))
            await model.handleTransportEvent(.sessionMessage(saved))?.value
        }
        let full = "A.\n\nB.\n\nA.\n\nDraft.\n\nB.\n\nTail."
        let abort = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"aborted",
         "message":{"role":"assistant","content":"A.\n\nB.\n\nA.\n\nDraft.\n\nB.\n\nTail."}}
        """#.utf8))
        await model.handleTransportEvent(.chat(abort))?.value
        XCTAssertEqual(model.transcriptMessages.filter(\.isInterruptedReply).map(\.rawText), [full])
    }

    func testDetailedStopUpdatesTheProvisionalRow() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.pendingRuns.insert("r")
        let saved = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data(#"""
        {"sessionKey":"main","message":{"role":"assistant","stopReason":"toolUse","__openclaw":{"runId":"r"},
         "content":[{"type":"text","text":"Saved."},{"type":"toolCall","id":"c1","name":"exec","arguments":{}}]}}
        """#.utf8))
        await model.handleTransportEvent(.sessionMessage(saved))?.value
        let delta = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"delta","message":{"role":"assistant","content":"Tail."}}
        """#.utf8))
        model.handleTransportEvent(.chat(delta))
        let stopped = try JSONDecoder().decode(OpenClawAgentEventPayload.self, from: Data(#"""
        {"runId":"r","seq":2,"stream":"lifecycle","data":{"phase":"end","aborted":true}}
        """#.utf8))
        await model.handleTransportEvent(.agent(stopped))?.value
        let identity = model.transcriptMessages.first(where: \.isInterruptedReply)?.id
        let abort = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"aborted",
         "message":{"role":"assistant","content":[{"type":"text","text":"Tail."},{"type":"canvas","id":"w1"}]}}
        """#.utf8))
        await model.handleTransportEvent(.chat(abort))?.value
        let interrupted = model.transcriptMessages.filter(\.isInterruptedReply)
        XCTAssertEqual(interrupted.map(\.id), try [XCTUnwrap(identity)])
        XCTAssertEqual(interrupted.first?.content.compactMap(\.type), ["text", "canvas"])
    }

    func testDetailedStopReplacesALifecycleRowWithADifferentOpening() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.pendingRuns.insert("r")
        let delta = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"delta","message":{"role":"assistant","content":"Tail."}}
        """#.utf8))
        model.handleTransportEvent(.chat(delta))
        let stopped = try JSONDecoder().decode(OpenClawAgentEventPayload.self, from: Data(#"""
        {"runId":"r","seq":2,"stream":"lifecycle","data":{"phase":"end","aborted":true}}
        """#.utf8))
        await model.handleTransportEvent(.agent(stopped))?.value
        let identity = model.transcriptMessages.first(where: \.isInterruptedReply)?.id
        let abort = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"aborted",
         "message":{"role":"assistant","content":[{"type":"text","text":"Draft.\n\nTail."},{"type":"canvas","id":"w1"}],
          "openclawDisplayContent":[{"type":"text","text":"Draft.\n\nTail."},{"type":"canvas","id":"w1"}]}}
        """#.utf8))
        await model.handleTransportEvent(.chat(abort))?.value
        let repeated = OpenClawChatEventPayload(
            runId: "r", sessionKey: "main", state: "aborted", message: nil, errorMessage: nil)
        await model.handleTransportEvent(.chat(repeated))?.value
        let interrupted = model.transcriptMessages.filter(\.isInterruptedReply)
        XCTAssertEqual(interrupted.map(\.id), try [XCTUnwrap(identity)])
        XCTAssertEqual(interrupted.map(\.rawText), ["Draft.\n\nTail."])
        XCTAssertEqual(interrupted.first?.content.compactMap(\.type), ["text", "canvas"])
    }

    func testRepeatedAbortForAWithdrawnInputAddsNoRow() async {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.activeSessionRunIDs = ["queued"]
        let withdrawn = OpenClawChatEventPayload(
            runId: "queued", sessionKey: "main", state: "aborted", message: nil, errorMessage: nil)
        await model.handleTransportEvent(.chat(withdrawn))?.value
        await model.handleTransportEvent(.chat(withdrawn))?.value
        XCTAssertTrue(model.transcriptMessages.filter(\.isInterruptedReply).isEmpty)
    }

    func testDetailedStopRecordsTheSavedTextItLeavesOut() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.pendingRuns.insert("r")
        let saved = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data(#"""
        {"sessionKey":"main","message":{"role":"assistant","stopReason":"toolUse","__openclaw":{"runId":"r"},
         "content":[{"type":"text","text":"Saved."},{"type":"toolCall","id":"c1","name":"exec","arguments":{}}]}}
        """#.utf8))
        await model.handleTransportEvent(.sessionMessage(saved))?.value
        let delta = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"delta","message":{"role":"assistant","content":"Tail."}}
        """#.utf8))
        model.handleTransportEvent(.chat(delta))
        let stopped = try JSONDecoder().decode(OpenClawAgentEventPayload.self, from: Data(#"""
        {"runId":"r","seq":2,"stream":"lifecycle","data":{"phase":"end","aborted":true}}
        """#.utf8))
        await model.handleTransportEvent(.agent(stopped))?.value
        let abort = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"aborted","message":{"role":"assistant","content":"Saved.\n\nTail."}}
        """#.utf8))
        await model.handleTransportEvent(.chat(abort))?.value
        let savedStop = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data(#"""
        {"sessionKey":"main","message":{"role":"assistant","content":"Saved.\n\nTail.","__openclaw":{"runId":"r"},
         "openclawAbort":{"aborted":true,"runId":"r"}}}
        """#.utf8))
        await model.handleTransportEvent(.sessionMessage(savedStop))?.value
        XCTAssertEqual(model.transcriptMessages.filter { $0.rawText.contains("Saved.") }.count, 1)
        XCTAssertEqual(model.transcriptMessages.filter(\.isInterruptedReply).map(\.rawText), ["Tail."])
    }

    func testDetailedStopAppliesAnEmptyDisplayTail() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.pendingRuns.insert("r")
        let delta = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"delta","message":{"role":"assistant","content":"Saved."}}
        """#.utf8))
        model.handleTransportEvent(.chat(delta))
        let stopped = try JSONDecoder().decode(OpenClawAgentEventPayload.self, from: Data(#"""
        {"runId":"r","seq":2,"stream":"lifecycle","data":{"phase":"end","aborted":true}}
        """#.utf8))
        await model.handleTransportEvent(.agent(stopped))?.value
        let abort = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"aborted",
         "message":{"role":"assistant","content":"Saved.","openclawDisplayContent":[]}}
        """#.utf8))
        await model.handleTransportEvent(.chat(abort))?.value
        XCTAssertEqual(model.transcriptMessages.filter(\.isInterruptedReply).map(\.rawText), [""])
    }

    func testStopOfARunThisClientDidNotSeeStartIsMarked() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.activeSessionRunIDs = ["r"]
        let abort = OpenClawChatEventPayload(
            runId: "r", sessionKey: "main", state: "aborted", message: nil, errorMessage: nil)
        await model.handleTransportEvent(.chat(abort))?.value
        XCTAssertTrue(model.transcriptMessages.filter(\.isInterruptedReply).isEmpty)
        let stopped = try JSONDecoder().decode(OpenClawAgentEventPayload.self, from: Data(#"""
        {"runId":"r","seq":3,"stream":"lifecycle",
         "data":{"phase":"end","status":"cancelled","aborted":true,"startedAt":1}}
        """#.utf8))
        await model.handleTransportEvent(.agent(stopped))?.value
        XCTAssertEqual(model.transcriptMessages.filter(\.isInterruptedReply).count, 1)
    }

    func testWithdrawnInputLifecycleAfterChatAbortAddsNoRow() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.activeSessionRunIDs = ["q"]
        let abort = OpenClawChatEventPayload(
            runId: "q", sessionKey: "main", state: "aborted", message: nil, errorMessage: nil)
        await model.handleTransportEvent(.chat(abort))?.value
        let stopped = try JSONDecoder().decode(OpenClawAgentEventPayload.self, from: Data(#"""
        {"runId":"q","seq":3,"stream":"lifecycle",
         "data":{"phase":"end","status":"cancelled","aborted":true,"executionStarted":false}}
        """#.utf8))
        await model.handleTransportEvent(.agent(stopped))?.value
        XCTAssertTrue(model.transcriptMessages.filter(\.isInterruptedReply).isEmpty)
    }

    func testDeferredStopConfirmationStaysInItsChat() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.activeSessionRunIDs = ["r"]
        let abort = OpenClawChatEventPayload(
            runId: "r", sessionKey: "main", state: "aborted", message: nil, errorMessage: nil)
        await model.handleTransportEvent(.chat(abort))?.value
        model.switchSession(to: "agent:main:other")
        let stopped = try JSONDecoder().decode(OpenClawAgentEventPayload.self, from: Data(#"""
        {"runId":"r","seq":3,"stream":"lifecycle",
         "data":{"phase":"end","status":"cancelled","aborted":true,"startedAt":1}}
        """#.utf8))
        await model.handleTransportEvent(.agent(stopped))?.value
        XCTAssertTrue(model.messages.filter(\.isInterruptedReply).isEmpty)
    }

    func testProjectedTailThatRepeatsSavedTextIsKept() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.pendingRuns.insert("r")
        let saved = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data(#"""
        {"sessionKey":"main","message":{"role":"assistant","stopReason":"toolUse","__openclaw":{"runId":"r"},
         "content":[{"type":"text","text":"Saved."},{"type":"toolCall","id":"c1","name":"exec","arguments":{}}]}}
        """#.utf8))
        await model.handleTransportEvent(.sessionMessage(saved))?.value
        let abort = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"aborted",
         "message":{"role":"assistant","content":[{"type":"text","text":"Saved.\n\nTail."}],
          "openclawDisplayContent":[{"type":"text","text":"Saved.\n\nTail."}]}}
        """#.utf8))
        await model.handleTransportEvent(.chat(abort))?.value
        XCTAssertEqual(model.transcriptMessages.filter(\.isInterruptedReply).map(\.rawText), ["Saved.\n\nTail."])
    }

    func testVisibleToolStepStaysWhenHistoryFailsAfterStop() async throws {
        var transport = Transport()
        transport.historyFails = true
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        model.pendingRuns.insert("r")
        model.handleTransportEvent(.agent(.init(runId: "r", seq: 2, stream: "tool", ts: 2, data: [
            "phase": .init("start"), "name": .init("read"), "toolCallId": .init("c1"),
        ])))
        XCTAssertEqual(model.toolActivities.count, 1)
        let stopped = try JSONDecoder().decode(OpenClawAgentEventPayload.self, from: Data(#"""
        {"runId":"r","seq":3,"stream":"lifecycle","data":{"phase":"end","status":"cancelled","aborted":true,"startedAt":1}}
        """#.utf8))
        await model.handleTransportEvent(.agent(stopped))?.value
        XCTAssertEqual(model.transcriptMessages.filter(\.isInterruptedReply).count, 1)
        XCTAssertEqual(model.toolActivities.map(\.isComplete), [true])
        XCTAssertFalse(model.hasBlockingRunActivity)
    }

    func testVisibleToolStepStaysUntilHistoryRecordsItsOwnRunsCall() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport(history: #"""
        {"sessionKey":"main","messages":[{"role":"user","content":"Go","timestamp":1},
         {"role":"assistant","stopReason":"toolUse","timestamp":2,"__openclaw":{"runId":"earlier","id":"h0"},
          "content":[{"type":"toolCall","id":"c1","name":"read","arguments":{}}]}]}
        """#))
        defer { model.detachTransport() }
        model.pendingRuns.insert("r")
        model.handleTransportEvent(.agent(.init(runId: "r", seq: 2, stream: "tool", ts: 2, data: [
            "phase": .init("start"), "name": .init("read"), "toolCallId": .init("c1"),
        ])))
        let stopped = try JSONDecoder().decode(OpenClawAgentEventPayload.self, from: Data(#"""
        {"runId":"r","seq":3,"stream":"lifecycle","data":{"phase":"end","status":"cancelled","aborted":true,"startedAt":1}}
        """#.utf8))
        await model.handleTransportEvent(.agent(stopped))?.value
        XCTAssertEqual(model.toolActivities.map(\.toolCallId), ["c1"], "An earlier run's c1 is not this step's receipt")
        XCTAssertEqual(model.toolActivities.map(\.isComplete), [true])
        XCTAssertFalse(model.hasBlockingRunActivity)
        let recorded = try JSONDecoder().decode(OpenClawSessionMessageEventPayload.self, from: Data(#"""
        {"sessionKey":"main","message":{"role":"assistant","stopReason":"toolUse","__openclaw":{"runId":"r","id":"h1"},
         "content":[{"type":"toolCall","id":"c1","name":"read","arguments":{}}]}}
        """#.utf8))
        await model.handleTransportEvent(.sessionMessage(recorded))?.value
        XCTAssertTrue(model.toolActivities.isEmpty)
    }

    private func assertSingleStoppedTail(in model: OpenClawChatViewModel, line: UInt = #line) {
        XCTAssertEqual(model.transcriptMessages.filter { $0.rawText.contains("Saved.") }.count, 1, line: line)
        let interrupted = model.transcriptMessages.filter(\.isInterruptedReply)
        XCTAssertEqual(interrupted.map(\.rawText), ["Tail."], line: line)
        XCTAssertEqual(interrupted.first?.content.compactMap(\.type), ["text", "canvas"], line: line)
    }

    func testWithdrawnQueuedInputIsNotMarkedInterrupted() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.pendingRuns.insert("active")
        let delta = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"active","state":"delta","message":{"role":"assistant","content":"Working"}}
        """#.utf8))
        model.handleTransportEvent(.chat(delta))
        let withdrawn = OpenClawChatEventPayload(
            runId: "queued", sessionKey: "main", state: "aborted", message: nil, errorMessage: nil)
        await model.handleTransportEvent(.chat(withdrawn))?.value
        XCTAssertTrue(model.transcriptMessages.filter(\.isInterruptedReply).isEmpty)
        XCTAssertEqual(model.streamingAssistantText, "Working")
        model.activeSessionRunIDs = ["active", "advertised"]
        let advertised = OpenClawChatEventPayload(
            runId: "advertised", sessionKey: "main", state: "aborted", message: nil, errorMessage: nil)
        await model.handleTransportEvent(.chat(advertised))?.value
        XCTAssertTrue(model.transcriptMessages.filter(\.isInterruptedReply).isEmpty)
        model.pendingRuns.insert("lifecycle")
        let notStarted = try JSONDecoder().decode(OpenClawAgentEventPayload.self, from: Data(#"""
        {"runId":"lifecycle","seq":1,"stream":"lifecycle","data":{"phase":"end","aborted":true,"executionStarted":false}}
        """#.utf8))
        await model.handleTransportEvent(.agent(notStarted))?.value
        XCTAssertTrue(model.transcriptMessages.filter(\.isInterruptedReply).isEmpty)
    }

    func testLegacySessionStreamKeepsTheStopNotice() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        model.sessionId = "session-1"
        let stopped = try JSONDecoder().decode(OpenClawAgentEventPayload.self, from: Data(#"""
        {"runId":"session-1","stream":"lifecycle","data":{"phase":"end","aborted":true}}
        """#.utf8))
        await model.handleTransportEvent(.agent(stopped))?.value
        XCTAssertEqual(model.errorText, "The reply was stopped.")
        XCTAssertTrue(model.transcriptMessages.isEmpty)
    }

    func testUnsavedInterruptionStaysOutOfTheTranscriptCache() async throws {
        let cache = RecordingCache()
        let transport = Transport(history: #"""
        {"sessionKey":"main","messages":[{"role":"user","content":"Run the tools","timestamp":1}]}
        """#)
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport, transcriptCache: cache)
        defer { model.detachTransport() }
        model.pendingRuns.insert("r")
        let started = try JSONDecoder().decode(OpenClawAgentEventPayload.self, from: Data(#"""
        {"runId":"r","seq":1,"stream":"lifecycle","data":{"phase":"start"}}
        """#.utf8))
        model.handleTransportEvent(.agent(started))
        let abort = OpenClawChatEventPayload(
            runId: "r", sessionKey: "main", state: "aborted", message: nil, errorMessage: nil)
        await model.handleTransportEvent(.chat(abort))?.value
        await model.pendingCacheWriteTask?.value
        XCTAssertEqual(model.transcriptMessages.filter(\.isInterruptedReply).count, 1)
        let recorded = await cache.stored
        let stored = try XCTUnwrap(recorded)
        XCTAssertEqual(stored.map(\.rawText), ["Run the tools"])
    }

    func testCachedRowsWrittenBeforeThisChangeStillDecode() throws {
        let rows = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [{"role":"assistant","content":[{"type":"text","text":"Partial"}],"stopReason":"aborted",
          "__openclaw":{"id":"m1","runId":"r"},"openclawAbort":{"aborted":true}},
         {"role":"assistant","content":[{"type":"text","text":"Timed out"}],"stopReason":"aborted",
          "__openclaw":{"id":"m2","runId":"t"}}]
        """#.utf8))
        XCTAssertEqual(rows.map(\.rawText), ["Partial", "Timed out"])
        XCTAssertEqual(rows.map(\.workRunID), ["r", "t"])
        XCTAssertEqual(rows.map(\.isInterruptedReply), [true, false])
        let reloaded = try JSONDecoder().decode(
            [OpenClawChatMessage].self,
            from: JSONEncoder().encode(rows))
        XCTAssertEqual(reloaded.map(\.rawText), rows.map(\.rawText))
        XCTAssertEqual(reloaded.map(\.workRunID), rows.map(\.workRunID))
        XCTAssertEqual(reloaded.map(\.isInterruptedReply), [true, false])
    }

    func testTranscriptCacheWrittenBeforeThisChangeStillLoads() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let rows = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [{"role":"user","content":[{"type":"text","text":"Summarize"}],"__openclaw":{"id":"m0"}},
         {"role":"assistant","content":[{"type":"text","text":"Partial"}],"stopReason":"aborted",
          "__openclaw":{"id":"m1","runId":"r"},"openclawAbort":{"aborted":true}},
         {"role":"assistant","content":[{"type":"text","text":"Timed out"}],"stopReason":"aborted",
          "__openclaw":{"id":"m2","runId":"t"}}]
        """#.utf8))
        let written = try OpenClawClientDatabases(directoryURL: directory)
        await written.store(gatewayID: "upgrade").storeCanonicalTranscript(
            sessionKey: "main", agentID: nil, messages: rows, canonicalMessageIdempotencyKeys: [])
        try written.close()
        let reopened = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? reopened.close() }
        let loaded = await reopened.store(gatewayID: "upgrade").loadTranscript(sessionKey: "main")
        XCTAssertEqual(loaded.map(\.rawText), ["Summarize", "Partial", "Timed out"])
        XCTAssertEqual(loaded.map(\.transcriptMessageID), ["m0", "m1", "m2"])
        XCTAssertEqual(loaded.map(\.workRunID), [nil, "r", "t"])
        XCTAssertEqual(loaded.map(\.isInterruptedReply), [false, true, false])
    }

    func testOnlyConfirmedInterruptionsAreVisibleWithoutText() {
        let options: OpenClawChatDisplayOptions = []
        for (role, reason, marked, truncated, expected) in [
            ("assistant", "aborted", true, false, true), ("assistant", "stop", true, false, true),
            ("assistant", "aborted", false, false, false), ("assistant", "cancelled", false, false, false),
            ("assistant", "stop", false, false, false), ("assistant", "length", false, true, false),
            ("assistant", "error", false, false, false), ("assistant", "timeout", false, false, false),
            ("toolResult", "aborted", false, false, false),
        ] {
            var message = OpenClawChatMessage(
                role: role, content: [], timestamp: nil, isTruncated: truncated, stopReason: reason)
            message.isOwnerAborted = marked
            XCTAssertEqual(message.isInterruptedReply, expected, "\(role) \(reason) \(marked)")
            XCTAssertEqual(options.isMessageVisible(message, activeRunIDs: []), expected, "\(role) \(reason) \(marked)")
        }
    }
}
