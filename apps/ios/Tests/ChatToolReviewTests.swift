import Foundation
import OpenClawKit
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatToolReviewTests: XCTestCase {
    func testRecordedReviewsStayBesideTheirCommands() throws {
        let history = #"""
        [
          {"role":"assistant","content":[{"type":"toolCall","id":"a","name":"exec",
           "arguments":{"command":"git status"}}]},
          {"role":"toolResult","toolCallId":"a","toolName":"exec","content":[],"isError":true,
           "details":{"exitCode":1,"approvalReviews":[{"id":"one","label":"Guardian","status":"approved"}]}},
          {"role":"assistant","content":[{"type":"toolCall","id":"b","name":"exec","arguments":{"command":"publish"}}]},
          {"role":"toolResult","toolCallId":"b","toolName":"exec","content":[],"isError":true,
           "details":{"approvalReviews":[{"id":"two","label":"Guardian","status":"denied","riskLevel":"high",
           "userAuthorization":"none","rationale":"Not requested."},{"status":"invalid"}]}}
        ]
        """#
        let messages = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(history.utf8))
        let rows = ChatTranscriptRow.coalescingActivityRuns(
            ChatTranscriptRow.build(from: ChatTranscriptRow.mergeToolResults(in: messages)))
        let items = rows.compactMap(\.workMessage).flatMap { ChatToolActivity.items(message: $0) }
        XCTAssertEqual(items.map(\.reviewStatus), [.approved, .denied])
        let allowed = try XCTUnwrap(items.first)
        XCTAssertEqual(allowed.commandPreview, "git status")
        XCTAssertEqual(allowed.exitCode, 1)
        XCTAssertNil(allowed.reviews.first?.rationale)
        XCTAssertNil(allowed.reviews.first?.authorization)
        let denied = try XCTUnwrap(items.last?.reviews.first)
        XCTAssertEqual(denied.label, "Guardian")
        XCTAssertEqual(denied.risk, "high")
        XCTAssertEqual(denied.authorization, "none")
        XCTAssertEqual(denied.rationale, "Not requested.")
    }

    func testReviewedFailuresKeepTheirOwnRows() throws {
        func attempt(_ id: String, exit: Int, reviewed: Bool) throws -> [OpenClawChatMessage] {
            let review = reviewed ? #","approvalReviews":[{"id":"r-\#(id)","label":"Guardian","status":"approved"}]"# : ""
            let json = #"""
            [{"role":"assistant","content":[{"type":"toolCall","id":"\#(id)","name":"exec",
              "arguments":{"command":"git status"}}]},
             {"role":"toolResult","toolCallId":"\#(id)","toolName":"exec","content":[],"isError":true,
              "details":{"exitCode":\#(exit)\#(review)}}]
            """#
            return try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(json.utf8))
        }
        func items(_ messages: [OpenClawChatMessage]) -> [ChatToolActivityItem] {
            ChatTranscriptRow.build(from: ChatTranscriptRow.mergeToolResults(in: messages))
                .compactMap(\.workMessage).flatMap { ChatToolActivity.items(message: $0) }
        }
        let plain = try items(attempt("a", exit: 1, reviewed: false) + attempt("b", exit: 2, reviewed: false))
        XCTAssertEqual(ChatToolRepeats.project(spans: [plain]).absorbed, ["b"])
        let reviewed = try items(attempt("a", exit: 1, reviewed: true) + attempt("b", exit: 2, reviewed: true))
        XCTAssertTrue(ChatToolRepeats.project(spans: [reviewed]).absorbed.isEmpty)
        XCTAssertEqual(reviewed.map(\.exitCode), [1, 2])
    }

    private func history(_ statuses: [String?]) throws -> [OpenClawChatMessage] {
        try statuses.enumerated().flatMap { index, status in
            let review = status.map {
                #","approvalReviews":[{"id":"r\#(index)","label":"Guardian","status":"\#($0)"}]"#
            } ?? ""
            let json = #"""
            [{"role":"assistant","content":[{"type":"toolCall","id":"c\#(index)","name":"exec",
              "arguments":{"command":"git show \#(index)"}}]},
             {"role":"toolResult","toolCallId":"c\#(index)","toolName":"exec","content":[],
              "details":{"exitCode":0\#(review)}}]
            """#
            return try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(json.utf8))
        }
    }

    private func callsPerRow(_ messages: [OpenClawChatMessage]) -> [[String]] {
        ChatTranscriptRow.coalescingActivityRuns(
            ChatTranscriptRow.build(from: ChatTranscriptRow.mergeToolResults(in: messages))).map { row in
            let messages: [OpenClawChatMessage] = switch row {
            case let .completedWork(work): work.messages
            case let .message(message): [message]
            default: []
            }
            return messages.flatMap { ChatToolActivity.items(message: $0) }.map(\.id)
        }
    }

    func testAllowedCallsGroupWithTheCallsAroundThem() throws {
        XCTAssertEqual(
            try self.callsPerRow(self.history(["approved", nil, "approved", "approved"])),
            [["c0", "c1", "c2", "c3"]])
    }

    func testRefusedCallsKeepTheirOwnRowBetweenGroups() throws {
        for status in ["denied", "timed_out", "aborted"] {
            XCTAssertEqual(
                try self.callsPerRow(self.history(["approved", "approved", status, "approved", nil])),
                [["c0", "c1"], ["c2"], ["c3", "c4"]],
                status)
        }
    }

    func testGroupOfHiddenCallsStillHasAHeadline() throws {
        var messages = try ChatTranscriptRow.mergeToolResults(in: self.history([nil, nil]))
        for index in messages.indices {
            messages[index].activity = []
        }
        XCTAssertTrue(messages.flatMap { ChatToolActivity.items(message: $0) }.allSatisfy { !$0.isVisible })
        XCTAssertEqual(ChatCompletedWorkSummary.activityHeadline(messages), "Ran 2 commands")
    }

    func testReviewedCommandKeepsItsPlaceBeforeLaterNarration() throws {
        let json = #"""
        {"role":"assistant","content":[
          {"type":"toolCall","id":"a","name":"exec","arguments":{"command":"git status"}},
          {"type":"toolResult","id":"a","name":"exec","text":"clean",
           "details":{"approvalReviews":[{"id":"r","label":"Guardian","status":"denied"}]}},
          {"type":"text","text":"The tree is clean."}]}
        """#
        let message = try JSONDecoder().decode(OpenClawChatMessage.self, from: Data(json.utf8))
        XCTAssertTrue(message.standsAlone)
        let parts = message.workPresentationParts
        XCTAssertEqual(parts.count, 2)
        XCTAssertEqual(parts.map(\.standsAlone), [true, false])
        XCTAssertEqual(parts.last?.content.first?.text, "The tree is clean.")
    }

    func testLiveTitleClaimsTheCommandRunsOnlyAfterItsReview() throws {
        func title(_ status: String) throws -> String {
            let review = try XCTUnwrap(ChatToolReview(AnyCodable([
                "id": AnyCodable("r"), "label": AnyCodable("Guardian"), "status": AnyCodable(status),
            ])))
            var call = OpenClawChatPendingToolCall(
                toolCallId: "a", name: "exec", args: AnyCodable(["command": AnyCodable("git status")]),
                startedAt: nil)
            call.approvalReviews = [review]
            return ChatToolActivityItem(live: call).stepTitle()
        }
        XCTAssertEqual(try title("in_progress"), "Reviewing git status")
        XCTAssertEqual(try title("approved"), "Running git status")
    }

    func testReviewEventsReplaceTheirOwnLiveState() throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        func event(_ phase: String, _ status: String, run: String = "run") throws -> OpenClawAgentEventPayload {
            let json = #"""
            {"stream":"tool","runId":"\#(run)","data":{"phase":"\#(phase)","name":"exec","toolCallId":"a",
            "args":{"command":"git status"},"review":{"id":"review","label":"Guardian","status":"\#(status)"}}}
            """#
            return try JSONDecoder().decode(OpenClawAgentEventPayload.self, from: Data(json.utf8))
        }
        var calls: [String: OpenClawChatPendingToolCall] = [:]
        try model.applyToolEvent(event("start", ""), to: &calls)
        try model.applyToolEvent(event("review", "in_progress"), to: &calls)
        let pending = try XCTUnwrap(calls["a"])
        XCTAssertEqual(ChatToolActivityItem(live: pending).reviewStatus, .reviewing)
        try model.applyToolEvent(event("review", "denied", run: "other"), to: &calls)
        try model.applyToolEvent(event("review", "timed_out"), to: &calls)
        try model.applyToolEvent(event("review", "in_progress"), to: &calls)
        let settled = try XCTUnwrap(calls["a"])
        XCTAssertEqual(settled.presentationID, pending.presentationID)
        XCTAssertEqual(ChatToolActivityItem(live: settled).reviews.map(\.status), [.timedOut])
        XCTAssertFalse(settled.isComplete)
    }
}
