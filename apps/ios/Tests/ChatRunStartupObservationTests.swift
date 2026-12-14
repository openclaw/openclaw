import Foundation
import Observation
import Synchronization
import XCTest
@testable import OpenClawChatUI

@MainActor
final class ChatRunStartupObservationTests: XCTestCase {
    func testAnswerSequenceAdvancesWithoutInvalidatingStartupLabels() throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: StartupObservationTransport())
        model.pendingRuns.insert("run")
        defer { model.clearPendingRuns() }
        func agent(_ seq: Int, stream: String, data: String, runID: String = "run") throws {
            let json = #"{"runId":"\#(runID)","seq":\#(seq),"stream":"\#(stream)","data":\#(data)}"#
            let event = try JSONDecoder().decode(OpenClawAgentEventPayload.self, from: Data(json.utf8))
            model.handleTransportEvent(.agent(event))
        }
        func notifications(_ update: () throws -> Void) rethrows -> [Int] {
            let working = Mutex(0)
            let startup = Mutex(0)
            withObservationTracking { _ = model.runWorkingLabel } onChange: { working.withLock { $0 += 1 } }
            withObservationTracking { _ = model.runStartupStatus } onChange: { startup.withLock { $0 += 1 } }
            try update()
            return [working.withLock { $0 }, startup.withLock { $0 }]
        }

        try agent(1, stream: "run_status", data: #"{"phase":"starting_model"}"#)
        XCTAssertEqual(model.runWorkingLabel, "Waiting for a response…")
        let answer = #"{"text":"Answer"}"#
        XCTAssertEqual(try notifications { try agent(2, stream: "assistant", data: answer) }, [1, 1])

        var total = [0, 0]
        for seq in 3...34 {
            let count = try notifications { try agent(seq, stream: "assistant", data: answer) }
            total[0] += count[0]
            total[1] += count[1]
        }
        XCTAssertEqual(total, [0, 0], "Sequence-only notifications (working label, startup status)")
        XCTAssertEqual(model.runStartup?.seq, 34)
        XCTAssertNil(model.runWorkingLabel)
        XCTAssertNil(model.runStartupStatus)

        XCTAssertEqual(notifications {
            model.reconcileRunStartup(.init(runID: "run", state: .answering, seq: nil))
        }, [0, 0])
        XCTAssertEqual(model.runStartup?.seq, 34)

        let retry = #"{"phase":"retrying","attempt":2,"maxAttempts":3}"#
        for seq in [33, 34] {
            XCTAssertEqual(try notifications { try agent(seq, stream: "run_status", data: retry) }, [0, 0])
            XCTAssertNil(model.runWorkingLabel)
        }
        XCTAssertEqual(try notifications { try agent(35, stream: "run_status", data: retry) }, [1, 1])
        XCTAssertTrue(model.runStartup?.isRetrying == true)
        XCTAssertEqual(model.runWorkingLabel, "Retrying… 2/3")
        XCTAssertEqual(try notifications { try agent(36, stream: "run_status", data: retry) }, [0, 0])
        XCTAssertEqual(model.runStartup?.seq, 36)
        XCTAssertEqual(notifications { model.clearPendingRuns() }, [1, 1])
        XCTAssertNil(model.runWorkingLabel)
        XCTAssertNil(model.runStartupStatus)
        model.clearStreamingActivity()
        XCTAssertNil(model.runStartup)

        model.pendingRuns.insert("next")
        try agent(1, stream: "run_status", data: #"{"phase":"starting_model"}"#, runID: "next")
        XCTAssertEqual(model.runStartup?.seq, 1)
        XCTAssertEqual(model.runStartupStatus, "Waiting for a response…")
        XCTAssertEqual(try notifications { try agent(100, stream: "run_status", data: retry) }, [0, 0])
        XCTAssertEqual(model.runStartup?.seq, 1)
        XCTAssertEqual(try notifications {
            try agent(2, stream: "thinking", data: #"{"text":"Thinking"}"#, runID: "next")
        }, [1, 1])
        XCTAssertEqual(model.runWorkingLabel, "Thinking")
        XCTAssertNil(model.runStartupStatus)
        XCTAssertEqual(try notifications {
            try agent(3, stream: "thinking", data: #"{"text":"Thinking"}"#, runID: "next")
        }, [0, 0])
        XCTAssertEqual(model.runStartup?.seq, 3)
        XCTAssertEqual(notifications { model.clearStreamingActivity() }, [1, 1])
        XCTAssertNil(model.runStartup)
        XCTAssertNil(model.runWorkingLabel)
        XCTAssertNil(model.runStartupStatus)
    }
}

private struct StartupObservationTransport: OpenClawChatTransport {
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
