import Observation
import OpenClawKit
import Synchronization
import Testing
@testable import OpenClawChatUI

@Suite("iOS source preview observation")
@MainActor
struct ChatSourcePreviewObservationTests {
    @Test func `cardless transcript changes leave source preview readers unchanged`() {
        let url = "https://example.com/article"
        let answer = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "[Source](\(url))")],
            timestamp: 2,
            transcriptRunID: "source-run",
            stopReason: "stop",
            phase: "final_answer")
        let cardless = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "[Other](https://example.org/other)")],
            timestamp: 3,
            transcriptRunID: "source-run",
            stopReason: "stop",
            phase: "final_answer")
        let search = OpenClawChatMessage(
            role: "toolResult",
            content: [],
            timestamp: 1,
            transcriptRunID: "source-run",
            toolCallId: "search-call",
            toolName: "web_search",
            details: AnyCodable([
                "kind": "results",
                "externalContent": ["source": "web_search", "untrusted": true, "wrapped": true],
                "results": [["url": url, "title": "Recorded source", "snippet": "Recorded excerpt"]],
            ]))
        let steps: [(name: String, messages: [OpenClawChatMessage], notifies: Bool, hasCard: Bool)] = [
            ("insert cardless", [answer], false, false),
            ("append cardless", [answer, cardless], false, false),
            ("remove cardless", [cardless], false, false),
            ("clear cardless", [], false, false),
            ("insert source", [search, answer], true, true),
            ("append beside source", [search, answer, cardless], false, true),
            ("remove source", [answer, cardless], true, false),
            ("remove emptied reply", [cardless], false, false),
        ]
        let state = ChatSourcePreviewState()
        for step in steps {
            let notifications = Mutex(0)
            withObservationTracking {
                _ = state.previews(for: answer)
            } onChange: {
                notifications.withLock { $0 += 1 }
            }
            state.update(step.messages)
            let count = notifications.withLock { $0 }
            #expect(count == (step.notifies ? 1 : 0), "\(step.name)")
            #expect(state.previews(for: answer).map(\.url.absoluteString) == (step.hasCard ? [url] : []))
            #expect(state.previews(for: cardless).isEmpty)
        }
    }
}
