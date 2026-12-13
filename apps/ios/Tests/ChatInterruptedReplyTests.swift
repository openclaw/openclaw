import XCTest
@testable import OpenClawChatUI

@MainActor
final class ChatInterruptedReplyTests: XCTestCase {
    private struct Transport: OpenClawChatTransport {
        func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
            .init(sessionKey: sessionKey, sessionId: nil, messages: [], thinkingLevel: nil)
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

    func testAbortKeepsStreamedWordsWhileHistoryCatchesUp() async throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport())
        defer { model.detachTransport() }
        let delta = try JSONDecoder().decode(OpenClawChatEventPayload.self, from: Data(#"""
        {"sessionKey":"main","runId":"r","state":"delta","message":{"role":"assistant","content":"First part"}}
        """#.utf8))
        model.handleTransportEvent(.chat(delta))
        XCTAssertEqual(model.streamingAssistantText, "First part")
        let abort = OpenClawChatEventPayload(
            runId: "r", sessionKey: "main", state: "aborted", message: nil, errorMessage: nil)
        await model.handleTransportEvent(.chat(abort))?.value
        XCTAssertFalse(model.hasBlockingRunActivity)
        XCTAssertNil(model.errorText)
        XCTAssertEqual(model.transcriptMessages.map(\.rawText), ["First part"])
        XCTAssertEqual(model.transcriptMessages.filter(\.isInterruptedReply).count, 1)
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

    func testOnlyConfirmedInterruptionsAreVisibleWithoutText() {
        let options: OpenClawChatDisplayOptions = []
        for (role, reason, marked, truncated, expected) in [
            ("assistant", "aborted", false, false, true), ("assistant", "cancelled", false, false, true),
            ("assistant", "stop", true, false, true), ("assistant", "stop", false, false, false),
            ("assistant", "length", false, true, false), ("assistant", "error", false, false, false),
            ("assistant", "timeout", false, false, false), ("toolResult", "aborted", false, false, false),
        ] {
            var message = OpenClawChatMessage(
                role: role, content: [], timestamp: nil, isTruncated: truncated, stopReason: reason)
            message.isOwnerAborted = marked
            XCTAssertEqual(message.isInterruptedReply, expected, reason)
            XCTAssertEqual(options.isMessageVisible(message, activeRunIDs: []), expected, reason)
        }
    }
}
