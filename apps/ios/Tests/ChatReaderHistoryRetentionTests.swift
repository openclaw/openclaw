import OpenClawKit
import SwiftUI
import UIKit
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatReaderHistoryRetentionTests: XCTestCase {
    func testReadingKeepsTheEditedReplyWhenTheWindowShortens() throws {
        let first = OpenClawChatMessage(role: "assistant", content: [.init(type: "text", text: "Old")], timestamp: 1)
        let next = OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "Next?")], timestamp: 2)
        var narration = ChatNarration()
        narration.receive(.init(
            runId: "run",
            seq: 1,
            stream: "item",
            ts: 1,
            data: ["itemId": .init("note"), "progressText": .init("Note")]), history: [])
        let live = try XCTUnwrap(narration.projecting([]).first)
        let note = try XCTUnwrap(narration.reconcile([live], settled: false).messages.first)
        let held = ChatReaderHistorySnapshot(messages: [first, note, next], deletionRevision: 0)
        var edited = first
        edited.content[0].text = "Corrected"
        let recent = [edited, next]
        let projected = [edited, live, next]
        XCTAssertEqual(held.presentation(current: [next], deletionRevision: 0, previous: projected), recent)
        XCTAssertEqual(held.presentation(current: [next], deletionRevision: 0, previous: recent), recent)
        XCTAssertEqual(held.presentation(current: [next], deletionRevision: 1, previous: recent), [next])
        XCTAssertEqual(held.presentation(current: [next], deletionRevision: 0, previous: [edited]), [next])
        XCTAssertEqual(held.presentation(current: [next, edited], deletionRevision: 0), [note, next, edited])
        let late = ChatReaderHistorySnapshot(messages: [first, next, live], deletionRevision: 0)
        XCTAssertEqual(late.presentation(current: [next], deletionRevision: 0, previous: recent), recent)
        XCTAssertEqual(late.presentation(current: [next, edited], deletionRevision: 0), [next, edited])
        XCTAssertEqual(held.presentation(current: [note], deletionRevision: 0), [note])
        let later = OpenClawChatMessage(role: "assistant", content: [.init(type: "text", text: "Reply")], timestamp: 3)
        let withNote = [next, note, later]
        let inserted = ChatReaderHistorySnapshot(messages: [first, next, later], deletionRevision: 0)
        XCTAssertEqual(inserted.presentation(current: withNote, deletionRevision: 0), [first] + withNote)
        let moved = ChatReaderHistorySnapshot(messages: [note, next, later], deletionRevision: 0)
        XCTAssertEqual(moved.presentation(current: withNote, deletionRevision: 0), withNote)
        let shorter = ChatReaderHistorySnapshot(messages: [first, next], deletionRevision: 0)
        let leading = shorter.presentation(current: [live, next], deletionRevision: 0, previous: recent)
        XCTAssertEqual(leading, [edited, live, next])
        XCTAssertEqual(shorter.presentation(current: [next], deletionRevision: 0, previous: leading), recent)
        let saved = shorter.presentation(current: [note, next], deletionRevision: 0, previous: leading)
        XCTAssertEqual(saved, [edited, note, next])
        XCTAssertEqual(moved.presentation(current: [note, later], deletionRevision: 0), [note, later])
        let captured = ChatReaderHistorySnapshot(messages: [first, live, next], deletionRevision: 0)
        let retracted = captured.presentation(current: [next], deletionRevision: 0, previous: projected)
        XCTAssertEqual(retracted, recent)
        let restored = captured.presentation(current: [live, next], deletionRevision: 0, previous: retracted)
        XCTAssertEqual(restored, projected)
        XCTAssertEqual(captured.presentation(current: [note, next], deletionRevision: 0, previous: retracted), saved)
        let foreign = [note, next]
        XCTAssertEqual(shorter.presentation(current: foreign, deletionRevision: 0, previous: recent), foreign)
        XCTAssertEqual(shorter.presentation(current: foreign, deletionRevision: 1, previous: leading), foreign)
        let reply = OpenClawChatMessage(role: "assistant", content: [.init(type: "text", text: "Done")], timestamp: 1.5)
        let longer = ChatReaderHistorySnapshot(messages: [first, live, reply, next], deletionRevision: 0)
        let before = [edited, reply, next]
        let returned = longer.presentation(current: [live, next], deletionRevision: 0, previous: before)
        XCTAssertEqual(returned, [edited, live, reply, next])
        var other = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "Earlier")],
            timestamp: 0.5,
            transcriptRunID: "run",
            streamFallback: .init(source: "segment", itemId: "other", runId: "run"))
        let pair = [note, other, next]
        other.isTransientNarration = true
        let known = ChatReaderHistorySnapshot(messages: [first, live, other, next], deletionRevision: 0)
        XCTAssertEqual(known.presentation(current: pair, deletionRevision: 0, previous: recent), [edited] + pair)
        let tail = ChatReaderHistorySnapshot(messages: [first, live], deletionRevision: 0)
        for previous in [[edited, live], [edited, note]] {
            for page in [[note], [note, next]] {
                let rows = tail.presentation(current: page, deletionRevision: 0, previous: previous)
                XCTAssertEqual(rows, [edited] + page)
            }
        }
        for page in [[live], [live, next]] {
            let shorter = tail.presentation(current: page, deletionRevision: 0, previous: [edited, live])
            XCTAssertEqual(shorter, [edited] + page)
            XCTAssertEqual(tail.presentation(current: [note], deletionRevision: 0, previous: shorter), [edited, note])
        }
        XCTAssertEqual(tail.presentation(current: [live], deletionRevision: 0, previous: [edited]), [live])
        XCTAssertEqual(tail.presentation(current: [note], deletionRevision: 0, previous: [edited]), [note])
        var otherRun = note
        otherRun.transcriptRunID = "other"
        XCTAssertEqual(tail.presentation(current: [otherRun], deletionRevision: 0, previous: projected), [otherRun])
        let two = ChatReaderHistorySnapshot(messages: [first, live, other], deletionRevision: 0)
        let alone = two.presentation(current: [other], deletionRevision: 0, previous: [edited, other])
        XCTAssertEqual(alone, [edited, other])
        let both = two.presentation(current: [live, other], deletionRevision: 0, previous: alone)
        XCTAssertEqual(both, [edited, live, other])
        var cli = ChatNarration()
        let tool = OpenClawChatPendingToolCall(
            toolCallId: "next", name: "read", args: nil, startedAt: 1.5, isError: nil)
        cli.appendCLICommentary("Step", before: tool, runID: "run")
        let comment = try XCTUnwrap(cli.projecting([]).first)
        let active = ChatReaderHistorySnapshot(messages: [first, comment], deletionRevision: 0)
        let reading = active.presentation(current: [comment], deletionRevision: 0, previous: [edited, comment])
        XCTAssertEqual(reading, [edited, comment])
        let advanced = active.presentation(current: [comment, next], deletionRevision: 0, previous: reading)
        XCTAssertEqual(advanced, [edited, comment, next])
        var foreignCLI = comment
        foreignCLI.transcriptRunID = "other"
        XCTAssertEqual(active.presentation(current: [foreignCLI], deletionRevision: 0, previous: reading), [foreignCLI])
        XCTAssertEqual(active.presentation(current: [comment], deletionRevision: 0, previous: [edited]), [comment])
    }

    func testHarnessContextLeavesVisibleRowsAndReadAnchorUnchanged() throws {
        let history = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [
          {"role":"user","content":"Keep the riverside path.","timestamp":1},
          {"role":"assistant","content":[{"type":"toolCall","id":"read-map","name":"read"}],
           "timestamp":2,"provider":"openai","model":"route-model","__openclaw":{"id":"map","runId":"route"}},
          {"role":"user","content":"Keep the riverside path.","timestamp":3,
           "provenance":{"kind":"internal_system","sourceTool":"cli_harness_context"}},
          {"role":"assistant","content":"The route is ready.","timestamp":4,"phase":"final_answer","provider":"openai","model":"route-model",
           "__openclaw":{"id":"answer","runId":"route"}},
          {"role":"user","content":"Map review finished.","timestamp":5,
           "provenance":{"kind":"internal_system","sourceTool":"claude_cli_task_notification"}}
        ]
        """#.utf8))
        let vm = OpenClawChatViewModel(
            sessionKey: "main",
            transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
        defer { vm.detachTransport() }
        vm.replaceMessages(Array(history.prefix(2)))
        let initial = ChatTranscriptRow.build(from: vm.transcriptMessages)
        vm.handleTransportEvent(.sessionMessage(.init(
            sessionKey: "main", message: history[2], messageId: "summary", messageSeq: 3)))
        XCTAssertEqual(vm.transcriptMessages.count, 3, "The live event must reach the transcript owner")
        XCTAssertEqual(ChatTranscriptRow.build(from: vm.transcriptMessages), initial)

        let expected = ChatTranscriptRow.build(from: [history[0], history[1], history[3], history[4]])
        let actual = ChatTranscriptRow.build(from: history)
        XCTAssertEqual(actual.map(\.timestamp), [1, 2, 4, 5])
        XCTAssertEqual(actual, expected)
        guard case let .systemNotice(background) = actual.last else { return XCTFail("Missing background notice") }
        XCTAssertEqual(background.label, "System · background task")
        XCTAssertTrue(background.collapsesBody)
        let grouped = ChatTranscriptRow.collapseCompletedWork(expected, runWorking: false)
        guard case let .completedWork(work) = grouped[1] else { return XCTFail("Expected the map lookup to fold") }
        XCTAssertEqual(work.messages.map(\.timestamp), [2])
        XCTAssertEqual(ChatTranscriptRow.collapseCompletedWork(actual, runWorking: false), grouped)
    }

    func testLiveHarnessContextPreservesLoadedTranscriptViewport() async throws {
        let transport = LocalFixtureChatTransport(fixture: .appleReviewDemo)
        for index in 0..<15 {
            _ = try await transport.sendMessage(
                sessionKey: "main", message: "Map step \(index)", thinking: "auto",
                idempotencyKey: "route-\(index)", attachments: [])
        }
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        let host = UIHostingController(rootView: OpenClawChatView(viewModel: model, showsComposer: false))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 680))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            model.detachTransport()
        }
        func list(in view: UIView) -> UICollectionView? {
            if let collection = view as? UICollectionView { return collection }
            return view.subviews.lazy.compactMap { list(in: $0) }.first
        }
        func settle() async throws {
            for _ in 0..<5 {
                host.view.layoutIfNeeded()
                try await Task.sleep(for: .milliseconds(20))
            }
        }
        for _ in 0..<30 where model.isLoading || model.messages.count < 30 {
            try await settle()
        }
        XCTAssertGreaterThanOrEqual(model.messages.count, 30)
        try await settle()
        let collection = try XCTUnwrap(list(in: host.view))
        let offset = collection.contentOffset.y
        let height = collection.contentSize.height
        let visible = collection.indexPathsForVisibleItems.sorted()
        XCTAssertGreaterThan(offset, 0, "The long history must load at its latest end")
        XCTAssertFalse(visible.isEmpty)
        let summary = OpenClawChatMessage(
            role: "user", content: [.init(type: "text", text: "Synthetic continuation")],
            timestamp: Date().timeIntervalSince1970 * 1000,
            provenance: .init(kind: "internal_system", sourceTool: "cli_harness_context"))
        let count = model.messages.count
        model.handleTransportEvent(.sessionMessage(.init(
            sessionKey: "main", message: summary, messageId: "compact", messageSeq: nil)))
        XCTAssertEqual(model.messages.count, count + 1)
        try await settle()
        XCTAssertEqual(collection.contentOffset.y, offset, accuracy: 1)
        XCTAssertEqual(collection.contentSize.height, height, accuracy: 1)
        XCTAssertEqual(collection.indexPathsForVisibleItems.sorted(), visible)
    }

    func testCanceledPrefixStaysAbsentAndGenuineTrimIsRetained() {
        let vm = OpenClawChatViewModel(
            sessionKey: "main",
            transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
        defer { vm.detachTransport() }
        let a = OpenClawChatMessage(
            role: "user",
            content: [.init(type: "text", text: "Canceled queued input")],
            timestamp: 1)
        let b = OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "Surviving input")], timestamp: 2)
        vm.replaceMessages([a, b])
        let snapshot = ChatReaderHistorySnapshot(
            messages: vm.transcriptMessages,
            deletionRevision: vm.readerHistoryDeletionRevision)
        vm.replaceMessages([b])
        XCTAssertEqual(
            snapshot.presentation(current: vm.transcriptMessages, deletionRevision: vm.readerHistoryDeletionRevision)
                .map(\.id),
            [a.id, b.id])
        vm.replaceMessages([a, b])
        vm.removeCanceledOutboxMessage(a.id)
        XCTAssertEqual(
            snapshot.presentation(current: vm.transcriptMessages, deletionRevision: vm.readerHistoryDeletionRevision)
                .map(\.id),
            [b.id])
    }
}
