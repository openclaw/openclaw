import OpenClawKit
import OpenClawProtocol
import SwiftUI
import UIKit
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatLiveListRowsTests: XCTestCase {
    private static func waitUntil(in window: UIWindow, _ condition: () -> Bool) async throws -> Bool {
        let deadline = ContinuousClock.now.advanced(by: .seconds(20))
        repeat {
            window.layoutIfNeeded()
            if condition() { return true }
            try await Task.sleep(for: .milliseconds(20))
        } while ContinuousClock.now < deadline
        return false
    }

    func testQueuedMessagesWaitOutsideTheTranscriptAndAFailedOneReturns() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let previousKeyWindow = scene.keyWindow
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appleReviewDemo))
        let answer = OpenClawChatMessage(
            role: "assistant", content: [.init(type: "text", text: "The tests pass.")], timestamp: nil)
        let messages = ["Check the tests.", "Send the log."].map {
            OpenClawChatMessage(role: "user", content: [.init(type: "text", text: $0)], timestamp: nil)
        }
        model.replaceMessages([answer] + messages)
        model.healthOK = true
        for (index, message) in messages.enumerated() {
            model.outboxSendContextByMessageID[message.id] = (
                mode: index == 0 ? .steer : .followup,
                waitsForReply: true)
            model.outboxStatesByMessageID[message.id] = .queued
        }
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: OpenClawChatView(
            viewModel: model, loadsOnAppear: false, showsComposer: false)
            .transaction { $0.disablesAnimations = true })
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
            previousKeyWindow?.makeKey()
            model.detachTransport()
        }
        func hasRow(_ id: UUID, in view: UIView) -> Bool {
            if let row = view as? ChatReadingPosition.Marker, row.key == .cell(.row(id)) { return true }
            return view.subviews.contains { hasRow(id, in: $0) }
        }
        let answerShown = try await Self.waitUntil(in: window) { hasRow(answer.id, in: window) }
        XCTAssertTrue(answerShown)
        XCTAssertFalse(hasRow(messages[0].id, in: window))
        XCTAssertFalse(hasRow(messages[1].id, in: window))
        model.outboxStatesByMessageID[messages[1].id] = .failed(reason: nil)
        let failedShown = try await Self.waitUntil(in: window) { hasRow(messages[1].id, in: window) }
        XCTAssertTrue(failedShown)
        XCTAssertEqual(model.messageQueue.held.map(\.id), [messages[0].id])
        XCTAssertTrue(model.isSteering(messages[0]))
        XCTAssertFalse(hasRow(messages[0].id, in: window))
    }

    func testOlderPageWaitsForTheReopenedReader() throws {
        final class DraggingList: UICollectionView {
            override var isDragging: Bool {
                true
            }
        }

        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appleReviewDemo))
        defer { model.detachTransport() }
        model.isLoadingOlderHistory = true
        model.olderHistoryCanPublish = { true }
        let scroll = ChatScrollFollowState()
        let host = UIHostingController(rootView: ScrollView { Text("Current page") }
            .chatOlderHistoryTrigger(ChatOlderHistoryReader(), viewModel: model, scroll: scroll, load: {}))
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        host.view.layoutIfNeeded()

        let list = DraggingList(frame: window.bounds, collectionViewLayout: UICollectionViewFlowLayout())
        let marker = UIView()
        list.addSubview(marker)
        window.addSubview(list)
        scroll.readingPosition.attach(from: marker)
        XCTAssertFalse(scroll.readingPosition.canPublishOlderHistory)
        XCTAssertEqual(model.olderHistoryCanPublish?(), false)
        list.removeFromSuperview()
        XCTAssertEqual(model.olderHistoryCanPublish?(), true)
    }

    func testOlderPageLoadsUnlessTheListOmitsRows() async throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appleReviewDemo))
        defer { model.detachTransport() }
        model.historyOlderCursor = "older"
        XCTAssertTrue(model.canLoadOlderHistory)
        let scroll = ChatScrollFollowState()
        scroll.isUserScrolling = true
        var loads = 0
        let host = UIHostingController(rootView: ScrollView { Color.clear.frame(height: 4000) }
            .chatOlderHistoryTrigger(
                ChatOlderHistoryReader(), viewModel: model, scroll: scroll, load: { loads += 1 }))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 680))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        func find(in view: UIView) -> UIScrollView? {
            view as? UIScrollView ?? view.subviews.lazy.compactMap { find(in: $0) }.first
        }
        func swipe() async throws {
            let list = try XCTUnwrap(find(in: host.view))
            for offset in [900.0, 600, 300] {
                list.contentOffset.y = offset
                host.view.layoutIfNeeded()
                try await Task.sleep(for: .milliseconds(40))
            }
        }
        host.view.layoutIfNeeded()
        try await swipe()
        XCTAssertGreaterThan(loads, 0)

        loads = 0
        scroll.omitsOlderRows = true
        try await swipe()
        XCTAssertEqual(loads, 0)

        scroll.fullyListedSession = model.currentSessionTarget
        try await swipe()
        XCTAssertGreaterThan(loads, 0)
    }

    func testReplyJumpListsTheWholeChat() {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appleReviewDemo))
        defer { model.detachTransport() }
        let scroll = ChatScrollFollowState()
        XCTAssertFalse(scroll.revealReplyOriginal(UUID(), in: model.currentSessionTarget))
        XCTAssertEqual(scroll.fullyListedSession, model.currentSessionTarget)
    }

    func testUngroupedStreamingKeepsWorkingOutOfItsRow() async throws {
        let scene = try XCTUnwrap(
            UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
                .first { $0.activationState == .foregroundActive })
        let previousKeyWindow = scene.windows.first(where: \.isKeyWindow)
        defer { previousKeyWindow?.makeKeyAndVisible() }
        for overlapping in [false, true] {
            let model = OpenClawChatViewModel(
                sessionKey: "main", transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
            defer { model.detachTransport() }
            let input = OpenClawChatMessage(
                role: "user",
                content: [.init(type: "text", text: "Check the riverside route.")],
                timestamp: 100,
                transcriptRunID: overlapping ? "route" : nil)
            model.replaceMessages([input])
            model.adoptRun(runId: "route", bufferedText: "The riverside route is open.")
            if overlapping { model.updateActiveSessionRunIDs(["route", "other"]) }
            model.flushPendingStreamingAssistantDisplay()
            XCTAssertEqual(model.displayedStreamingAssistantText, "The riverside route is open.")
            XCTAssertTrue(model.hasBlockingRunActivity)
            XCTAssertEqual(model.liveUsageRunID, "route")
            let runs = Set(model.liveAdvertisedRunIDs).union(model.liveLocalRunIDs)
            let rows = ChatTranscriptRow.build(from: model.transcriptMessages)
            for search in [false, true] {
                let cells = ChatAssistantListCell.History().project(
                    rows: rows,
                    model: model,
                    liveRunID: runs.count == 1 ? runs.first : nil,
                    hasLive: true,
                    search: search)
                XCTAssertEqual(cells.last?.id, .live)
                XCTAssertNil(cells.last?.group.runID)
                for status in [QuestionStatus.expired, .cancelled] {
                    let card = OpenClawQuestionCardModel(record: QuestionRecord(
                        id: "route-choice", questions: [], runid: "route", createdatms: 200, expiresatms: 300,
                        status: status))
                    XCTAssertEqual(card.answerAnchor(in: cells), try XCTUnwrap(cells.first?.position))
                }
            }
            let host = UIHostingController(rootView: OpenClawChatView(
                viewModel: model, loadsOnAppear: false, showsComposer: false)
                .environment(\.scenePhase, .active)
                .transaction { $0.disablesAnimations = true })
            let window = UIWindow(windowScene: scene)
            window.frame = scene.screen.bounds
            window.rootViewController = host
            window.makeKeyAndVisible()
            defer {
                window.isHidden = true
                window.rootViewController = nil
            }
            let drawn = try await Self.waitUntil(in: window) {
                let cells = Self.collection(in: host.view)?.visibleCells ?? []
                return cells.contains { Self.containsLiveMarker(in: $0) } &&
                    cells.contains { Self.containsClaw(in: $0) }
            }
            XCTAssertTrue(drawn)
            XCTAssertEqual(model.messages.map(\.id), [input.id])
            let collection = try XCTUnwrap(Self.collection(in: host.view))
            let liveRows = collection.visibleCells.filter { Self.containsLiveMarker(in: $0) }
            XCTAssertEqual(
                liveRows.count,
                1,
                "Working stays in the line that ends the chat; overlapping=\(overlapping)")
            let working = collection.visibleCells.filter { Self.containsClaw(in: $0) }
            XCTAssertEqual(working, collection.visibleCells.max { $0.frame.maxY < $1.frame.maxY }.map { [$0] })
            XCTAssertFalse(liveRows.contains { working.contains($0) })
            let streamTop = try XCTUnwrap(liveRows.map(\.frame.minY).min())
            model.upsertQuestion(QuestionRecord(
                id: "route-choice",
                questions: [Question(
                    questionid: "path", header: "Path", question: "Which route?",
                    options: [QuestionOption(label: "Riverside")])],
                runid: "route", createdatms: 200, expiresatms: 300, status: .answered,
                answers: QuestionAnswers(answers: ["path": AnyCodable(["Riverside"])])))
            let moved = try await Self.waitUntil(in: window) {
                Self.finishAnimations(in: window.layer)
                let updated = collection.visibleCells.filter { Self.containsLiveMarker(in: $0) }
                return updated.map(\.frame.minY).min().map { $0 > streamTop } ?? false
            }
            XCTAssertTrue(moved, "The submitted answer must take space before the streaming reply")
            let attachment = XCTAttachment(image: UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            })
            attachment.name = overlapping ? "overlapping-live-rows" : "unknown-boundary-live-rows"
            attachment.lifetime = .keepAlways
            self.add(attachment)
            guard overlapping else { continue }
            model.updateActiveSessionRunIDs(["route"])
            model.replaceMessages([
                input,
                OpenClawChatMessage(
                    role: "assistant", content: [.init(type: "text", text: "Checking the map.")],
                    timestamp: 300, transcriptRunID: "route"),
                OpenClawChatMessage(
                    role: "user", content: [.init(type: "text", text: "And the hill route?")],
                    timestamp: 400, transcriptRunID: "other"),
            ])
            try await Task.sleep(for: .milliseconds(350))
            let claw = try XCTUnwrap(collection.visibleCells.first { Self.containsClaw(in: $0) })
            XCTAssertLessThan(
                claw.frame.maxY, try XCTUnwrap(collection.visibleCells.map(\.frame.minY).max()),
                "Working stays with its own reply when a later message is last")
        }
    }

    private static func finishAnimations(in layer: CALayer) {
        layer.removeAllAnimations()
        layer.sublayers?.forEach { Self.finishAnimations(in: $0) }
    }

    private static func containsLiveMarker(in view: UIView) -> Bool {
        if let marker = view as? ChatReadingPosition.Marker, marker.key == .cell(.live) { return true }
        return view.subviews.contains { Self.containsLiveMarker(in: $0) }
    }

    private static func containsClaw(in view: UIView) -> Bool {
        String(describing: type(of: view)) == "LayersView" || view.subviews.contains { Self.containsClaw(in: $0) }
    }

    private static func collection(in view: UIView) -> UICollectionView? {
        if let collection = view as? UICollectionView { return collection }
        return view.subviews.lazy.compactMap { Self.collection(in: $0) }.first
    }
}
