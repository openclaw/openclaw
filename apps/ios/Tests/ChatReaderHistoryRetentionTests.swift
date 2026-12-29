import Observation
import OpenClawKit
import SwiftUI
import Synchronization
import UIKit
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatReaderHistoryRetentionTests: XCTestCase {
    func testOnlyReadersUsingPinnedHistoryRefreshOnRelease() {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        let first = OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "First")], timestamp: 1)
        let last = OpenClawChatMessage(role: "assistant", content: [.init(type: "text", text: "Last")], timestamp: 2)
        model.replaceMessages([first, last])
        let scroll = ChatScrollFollowState()
        let changes = Mutex(0)
        func read() -> ChatReaderHistorySnapshot? {
            withObservationTracking { scroll.pinnedHistory } onChange: { changes.withLock { $0 += 1 } }
        }
        XCTAssertNil(read())
        scroll.pinHistory(from: model)
        model.replaceMessages([last])
        scroll.pinHistory(from: model)
        XCTAssertEqual(read()?.messages.map(\.id), [first.id, last.id])
        XCTAssertEqual(changes.withLock { $0 }, 0)
        scroll.releaseHistory()
        XCTAssertEqual(changes.withLock { $0 }, 1)
        XCTAssertNil(scroll.pinnedHistory)
    }

    func testPinnedReaderRefreshesOnlyAfterCompleteHistoryReplacement() throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        let old = OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "Old")], timestamp: 1)
        let kept = OpenClawChatMessage(role: "assistant", content: [.init(type: "text", text: "Kept")], timestamp: 2)
        let new = OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "New")], timestamp: 3)
        model.replaceMessages([old, kept])
        let scroll = ChatScrollFollowState()
        scroll.pinHistory(from: model)
        let changes = Mutex(0)
        _ = withObservationTracking { scroll.pinnedHistory } onChange: { changes.withLock { $0 += 1 } }

        for hasMore in [true, false] {
            let page = [kept, new]
            var next = page
            let payload = OpenClawChatHistoryPayload(
                sessionKey: "main", sessionId: "main", messages: [], thinkingLevel: nil, hasMore: hasMore)
            model.applyOlderHistoryBoundary(
                payload, page: page, isDelta: false, replacingCanonicalHistory: true, to: &next)
            model.replaceMessages(next)
            scroll.pinHistory(from: model)
            let snapshot = try XCTUnwrap(scroll.pinnedHistory)
            XCTAssertEqual(snapshot.messages.map(\.id), hasMore ? [old.id, kept.id] : [kept.id, new.id])
            XCTAssertEqual(changes.withLock { $0 }, hasMore ? 0 : 1)
        }

        model.replaceMessages([new])
        let snapshot = try XCTUnwrap(scroll.pinnedHistory)
        let visible = snapshot.presentation(
            current: model.transcriptMessages,
            deletionRevision: model.readerHistoryDeletionRevision)
        XCTAssertEqual(visible.map(\.id), [kept.id, new.id])
    }

    func testCachedReaderPinsOnlyConfirmedRowsEvenWhenDeletionRevisionIsUnchanged() throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        let old = OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "Old")], timestamp: 1)
        let kept = OpenClawChatMessage(role: "assistant", content: [.init(type: "text", text: "Kept")], timestamp: 2)
        let last = OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "Last")], timestamp: 3)
        let reading = ChatScrollFollowState()
        model.replaceMessages([old, kept])
        reading.pinHistory(from: model)
        let previous = try XCTUnwrap(reading.pinnedHistory)
        model.replaceMessages([])
        model.paintCachedTranscript([old, kept], session: model.currentSessionSnapshot())
        XCTAssertTrue(model.isShowingCachedTranscript)
        let firstSwipe = ChatScrollFollowState()
        firstSwipe.pinHistory(from: model)
        XCTAssertNil(firstSwipe.pinnedHistory)

        let payload = OpenClawChatHistoryPayload(
            sessionKey: "main", sessionId: "main", messages: [], thinkingLevel: nil, hasMore: false)
        XCTAssertTrue(model.applyHistoryPayload(
            payload,
            for: model.beginHistoryRequest(),
            preservingOptimisticLocalMessages: false,
            decodedMessages: [kept, last]))
        XCTAssertFalse(model.isShowingCachedTranscript)
        XCTAssertEqual(previous.deletionRevision, model.readerHistoryDeletionRevision)
        for scroll in [firstSwipe, reading] {
            scroll.pinHistory(from: model, refreshing: true)
            let confirmed = try XCTUnwrap(scroll.pinnedHistory)
            XCTAssertEqual(confirmed.messages.map(\.id), [kept.id, last.id])
            let visible = confirmed.presentation(current: [last], deletionRevision: model.readerHistoryDeletionRevision)
            XCTAssertEqual(visible.map(\.id), [kept.id, last.id])
            scroll.releaseHistory()
            XCTAssertNil(scroll.pinnedHistory)
        }
    }

    func testClosingTranscriptReleasesTheReaderAndItsModel() async throws {
        weak var retiredReader: ChatReadingPosition?
        weak var retiredModel: OpenClawChatViewModel?
        func closeTranscript() async throws {
            let model = OpenClawChatViewModel(
                sessionKey: "main",
                transport: LocalFixtureChatTransport(fixture: .appleReviewDemo))
            retiredModel = model
            defer { model.detachTransport() }
            model.replaceMessages([.init(
                role: "user",
                content: [.init(type: "text", text: "Show the walking route")],
                timestamp: 1)])
            let host = UIHostingController(rootView: OpenClawChatView(
                viewModel: model, loadsOnAppear: false, showsComposer: false))
            let scene = try XCTUnwrap(
                UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
                    .first { $0.activationState == .foregroundActive })
            let previous = scene.windows.first(where: \.isKeyWindow)
            let window = UIWindow(windowScene: scene)
            window.rootViewController = host
            window.makeKeyAndVisible()
            defer {
                window.isHidden = true
                window.rootViewController = nil
                previous?.makeKeyAndVisible()
            }
            func reader(in view: UIView) -> ChatReadingPosition? {
                if let marker = view as? ChatReadingPosition.Marker, marker.window != nil { return marker.owner }
                return view.subviews.lazy.compactMap { reader(in: $0) }.first
            }
            for _ in 0..<50 where retiredReader == nil {
                try await Task.sleep(for: .milliseconds(20))
                host.view.layoutIfNeeded()
                retiredReader = reader(in: host.view)
            }
            XCTAssertNotNil(retiredReader, "The transcript must mount a reading marker before closing")
        }

        try await closeTranscript()
        for _ in 0..<100 where retiredReader != nil || retiredModel != nil {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertNil(retiredReader)
        XCTAssertNil(retiredModel)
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

    func testOpeningChatListsOlderRowsOnceItIsUncovered() async throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appleReviewDemo))
        defer { model.detachTransport() }
        let text = String(repeating: "The river path stays open after rain. ", count: 40)
        func messages(_ range: Range<Int>) -> [OpenClawChatMessage] {
            range.map { index in
                OpenClawChatMessage(
                    role: index.isMultiple(of: 2) ? "user" : "assistant",
                    content: [.init(type: "text", text: "\(index) \(text)")],
                    timestamp: Double(index))
            }
        }
        model.replaceMessages(messages(0..<60))
        let cover = OpenClawChatCover()
        let chat = OpenClawChatView(viewModel: model, loadsOnAppear: false, showsComposer: false)
        let host = UIHostingController(rootView: chat.environment(\.openClawChatCover, cover))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 680))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        func find(in view: UIView) -> UICollectionView? {
            if let collection = view as? UICollectionView { return collection }
            return view.subviews.lazy.compactMap { find(in: $0) }.first
        }
        func settle() async throws {
            for _ in 0..<15 {
                host.view.layoutIfNeeded()
                try await Task.sleep(for: .milliseconds(20))
            }
        }
        func rows(_ list: UICollectionView) -> Int {
            (0..<list.numberOfSections).reduce(0) { $0 + list.numberOfItems(inSection: $1) }
        }
        func distanceFromEnd(_ list: UICollectionView) -> CGFloat {
            list.contentSize.height + list.adjustedContentInset.bottom - list.bounds.maxY
        }
        try await settle()
        let list = try XCTUnwrap(find(in: host.view))
        XCTAssertLessThan(rows(list), 12)
        XCTAssertGreaterThan(list.contentSize.height, list.bounds.height)
        XCTAssertEqual(distanceFromEnd(list), 0, accuracy: 1)

        var isTouched = true
        model.olderHistoryCanPublish = { !isTouched }
        cover.isCovered = false
        try await settle()
        let listed = rows(list)
        XCTAssertLessThan(listed, 12)
        model.replaceMessages(model.messages + messages(60..<64))
        try await settle()
        XCTAssertEqual(rows(list), listed + 4)
        model.replaceMessages(Array(model.messages.prefix(63 - listed)))
        try await settle()
        XCTAssertEqual(rows(list), 3)
        model.replaceMessages(messages(0..<64))
        try await settle()

        chat.scroll.followTarget = nil
        list.contentOffset.y -= 300
        try await settle()
        let distance = distanceFromEnd(list)
        XCTAssertGreaterThan(distance, 50)
        let visible = list.indexPathsForVisibleItems.sorted()
        XCTAssertFalse(visible.isEmpty)
        isTouched = false
        try await settle()
        try await settle()
        XCTAssertGreaterThanOrEqual(rows(list), model.messages.count)
        XCTAssertEqual(distanceFromEnd(list), distance, accuracy: 1)
        XCTAssertEqual(list.indexPathsForVisibleItems.sorted(), visible)

        cover.isCovered = true
        try await settle()
        XCTAssertGreaterThanOrEqual(rows(list), model.messages.count)
    }

    func testMountedReaderReleasesSupersededReplies() async throws {
        final class Detail {
            weak var value: NSString?
        }
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appleReviewDemo))
        model.load()
        await model.bootstrapTask?.value
        defer { model.detachTransport() }
        let prefix = [
            OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "First")], timestamp: 1),
            OpenClawChatMessage(role: "assistant", content: [.init(type: "text", text: "First answer")], timestamp: 2),
            OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "Second")], timestamp: 3),
        ]
        let id = UUID()
        func replace(_ text: String, tracking detail: Detail? = nil) {
            autoreleasepool {
                var answer = OpenClawChatMessage(
                    id: id, role: "assistant", content: [.init(type: "text", text: text)], timestamp: 4)
                if let detail {
                    let value = NSString(string: UUID().uuidString)
                    answer.details = AnyCodable(value)
                    detail.value = value
                }
                model.replaceMessages(prefix + [answer])
            }
        }
        let first = Detail()
        let middle = Detail()
        replace("Original", tracking: first)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        weak var previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: OpenClawChatView(
            viewModel: model, loadsOnAppear: false, showsComposer: false))
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKeyAndVisible()
        }
        func find<T: UIView>(_ type: T.Type, in view: UIView) -> T? {
            if let match = view as? T { return match }
            return view.subviews.lazy.compactMap { find(type, in: $0) }.first
        }
        func displayed() -> String? {
            let reader = find(ChatReadingPosition.Marker.self, in: window)?.owner
            guard let cell = reader?.listHistory?.cells.first(where: { $0.id == .row(id) }),
                  case let .row(.message(row))? = cell.part else { return nil }
            return row.rawText
        }
        func settle(_ condition: () -> Bool) async throws {
            for _ in 0..<100 {
                window.layoutIfNeeded()
                if condition() { return }
                try await Task.sleep(for: .milliseconds(25))
            }
        }
        try await settle { displayed() == "Original" }
        weak var host = window.rootViewController
        weak var list = find(UICollectionView.self, in: window)
        weak var reader = find(ChatReadingPosition.Marker.self, in: window)?.owner
        XCTAssertEqual(displayed(), "Original")
        XCTAssertEqual(list?.visibleCells.isEmpty, false)
        XCTAssertNotNil(first.value)
        replace("Revised", tracking: middle)
        try await settle { displayed() == "Revised" }
        XCTAssertEqual(displayed(), "Revised")
        XCTAssertNotNil(middle.value)
        replace("Final")
        try await settle { displayed() == "Final" && first.value == nil && middle.value == nil }
        XCTAssertEqual(displayed(), "Final")
        XCTAssertTrue(window.isKeyWindow && host != nil && window.rootViewController === host)
        XCTAssertTrue(find(UICollectionView.self, in: window) === list)
        XCTAssertEqual(list?.visibleCells.isEmpty, false)
        XCTAssertTrue(reader != nil && find(ChatReadingPosition.Marker.self, in: window)?.owner === reader)
        XCTAssertNil(first.value)
        XCTAssertNil(middle.value)
    }

    func testFirstSendKeepsTheSameReplyFollowingModeAsLaterSends() {
        let reader = ChatReadingPosition()
        let first = OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "First")], timestamp: 1)
        let next = OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "Next")], timestamp: 2)
        for messages in [[first], [first, next]] {
            reader.turnSent(in: messages, keyboardUp: true)
            XCTAssertEqual(reader.mode, .latest)
            reader.turnSent(in: messages, keyboardUp: false)
            XCTAssertEqual(reader.mode, messages.last.map { .turn($0.presentationID) })
        }
    }

    func testAlreadyLoadedChatAnchorsTheFirstSend() async throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appleReviewDemo))
        defer { model.detachTransport() }
        model.load()
        await model.bootstrapTask?.value
        XCTAssertFalse(model.isLoading)
        let host = UIHostingController(rootView: OpenClawChatView(
            viewModel: model, loadsOnAppear: false, showsComposer: false))
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            previous?.makeKeyAndVisible()
        }
        host.view.layoutIfNeeded()

        func reader(in view: UIView) -> ChatReadingPosition? {
            if let marker = view as? ChatReadingPosition.Marker { return marker.owner }
            return view.subviews.lazy.compactMap { reader(in: $0) }.first
        }

        let position = try XCTUnwrap(reader(in: host.view))
        XCTAssertEqual(position.mode, .latest)
        model.input = "Check the route."
        let send = try XCTUnwrap(model.send())
        let question = try XCTUnwrap(model.messages.last)
        XCTAssertEqual(question.role, "user")
        await send.value
        host.view.setNeedsLayout()
        host.view.layoutIfNeeded()
        XCTAssertTrue(reader(in: host.view) === position)
        XCTAssertEqual(position.mode, .turn(question.presentationID))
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
        let readRevision = vm.fullMessageRevision(for: "m1")
        vm.removeCanceledOutboxMessage(a.id)
        XCTAssertEqual(vm.fullMessageRevision(for: "m1"), readRevision)
        XCTAssertEqual(
            snapshot.presentation(current: vm.transcriptMessages, deletionRevision: vm.readerHistoryDeletionRevision)
                .map(\.id),
            [b.id])
    }

    func testFullMessageReloadsWithoutReplacingSheetOnCanonicalHistoryChanges() {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        func reply(_ text: String) -> OpenClawChatMessage {
            OpenClawChatMessage(
                role: "assistant", content: [.init(type: "text", text: text)], timestamp: 1, transcriptMessageID: "m1")
        }
        func apply(_ page: [OpenClawChatMessage], replacing: Bool, hasMore: Bool) {
            if replacing { model.invalidateHistoryCursor(replacingCanonicalHistory: true) }
            let payload = OpenClawChatHistoryPayload(
                sessionKey: "main", sessionId: "main", messages: [], thinkingLevel: nil, hasMore: hasMore)
            XCTAssertTrue(model.applyHistoryPayload(
                payload,
                for: model.beginHistoryRequest(),
                preservingOptimisticLocalMessages: false,
                decodedMessages: page))
        }

        let old = reply("Old")
        model.replaceMessages([old])
        let request = ChatFullMessageReaderRequest(viewModel: model, messageID: "m1")
        let initial = model.fullMessageRevision(for: "m1")
        apply([old], replacing: false, hasMore: true)
        XCTAssertEqual(model.fullMessageRevision(for: "m1"), initial)
        apply([reply("Corrected")], replacing: true, hasMore: true)
        XCTAssertNotEqual(model.fullMessageRevision(for: "m1"), initial)
        XCTAssertEqual(ChatFullMessageReaderRequest(viewModel: model, messageID: "m1").id, request.id)
        let corrected = model.fullMessageRevision(for: "m1")
        apply([], replacing: true, hasMore: false)
        XCTAssertNotEqual(model.fullMessageRevision(for: "m1"), corrected)
        XCTAssertTrue(model.messages.isEmpty)
    }

    func testCachedPageOnlyInvalidatesChangedAndRemovedFullMessages() {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        func reply(_ id: String) -> OpenClawChatMessage {
            var message = OpenClawChatMessage(
                role: "assistant", content: [.init(type: "text", text: "Old")], timestamp: 1, transcriptMessageID: id)
            message.isTruncated = true
            return message
        }
        let changed = reply("changed")
        let kept = reply("kept")
        var corrected = changed
        corrected.content = [.init(type: "text", text: "Corrected")]
        let initial = model.fullMessageRevision(for: "confirmed")
        model.invalidateChangedFullMessages(
            provisional: [changed, kept, reply("removed")],
            canonical: [kept, corrected])
        XCTAssertEqual(model.fullMessageRevision(for: "confirmed"), initial)
        XCTAssertEqual(model.fullMessageRevision(for: "kept"), initial)
        XCTAssertNotEqual(model.fullMessageRevision(for: "removed"), initial)
        let revised = model.fullMessageRevision(for: "changed")
        XCTAssertNotEqual(revised, initial)

        var page = [kept]
        let payload = OpenClawChatHistoryPayload(
            sessionKey: "main", sessionId: "main", messages: [], thinkingLevel: nil, hasMore: true)
        model.applyOlderHistoryBoundary(
            payload, page: [kept], isDelta: false, replacingCanonicalHistory: true, to: &page)
        XCTAssertNotEqual(model.fullMessageRevision(for: "changed"), revised)
        XCTAssertNotEqual(model.fullMessageRevision(for: "confirmed"), initial)
    }
}
