import Testing
import UIKit
@testable import OpenClaw
@testable import OpenClawChatUI

/// A send with the keyboard down holds the new turn (`.turn`). Its row's marker registers after
/// the layout pass that added the row; that pass found no row to place.
@MainActor
struct ChatReadingPositionSendTests {
    private final class Collection: UICollectionView {
        private(set) var layoutCalls = 0
        private final class Pan: UIPanGestureRecognizer {
            var pull: CGFloat = 0

            override func translation(in _: UIView?) -> CGPoint {
                CGPoint(x: 0, y: self.pull)
            }
        }

        private let pan = Pan()
        var isTouched = false
        var pull: CGFloat {
            get { self.pan.pull }
            set { self.pan.pull = newValue }
        }

        override var isTracking: Bool {
            self.isTouched
        }

        override var panGestureRecognizer: UIPanGestureRecognizer {
            self.pan
        }

        override func layoutIfNeeded() {
            self.layoutCalls += 1
            super.layoutIfNeeded()
        }
    }

    /// Like SwiftUI's List, reports inserted rows before their height.
    private final class LateHeightCollection: UICollectionView {
        var lateHeight: CGSize?

        override var contentSize: CGSize {
            get { super.contentSize }
            set {
                if self.lateHeight == nil { super.contentSize = newValue } else { self.lateHeight = newValue }
            }
        }
    }

    private final class Source: NSObject, UICollectionViewDataSource {
        var count: Int
        let marker: ChatReadingPosition.Marker

        init(count: Int, marker: ChatReadingPosition.Marker) {
            self.count = count
            self.marker = marker
        }

        func collectionView(_: UICollectionView, numberOfItemsInSection _: Int) -> Int {
            self.count
        }

        func collectionView(_ view: UICollectionView, cellForItemAt index: IndexPath) -> UICollectionViewCell {
            let cell = view.dequeueReusableCell(withReuseIdentifier: "row", for: index)
            if index.item == self.count - 1 { cell.contentView.addSubview(self.marker) }
            return cell
        }
    }

    @Test func reidentification() throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appleReviewDemo))
        defer { model.detachTransport() }
        let history = ChatAssistantListCell.History()
        let input = OpenClawChatMessage(
            role: "user", content: [.init(type: "text", text: "Route?")], timestamp: 1, transcriptRunID: "run")
        let answerID = UUID()
        func project(_ phase: String) throws -> ChatAssistantListCell {
            let reply = OpenClawChatMessage(
                id: answerID,
                role: "assistant",
                content: [.init(type: "text", text: "Follow the river.")],
                timestamp: 2,
                transcriptRunID: "run",
                phase: phase)
            let cells = history.project(
                rows: [.message(input), .message(reply)], model: model, liveRunID: nil, hasLive: false, search: false)
            return try #require(cells.last)
        }

        let before = try project("commentary")
        let layout = UICollectionViewFlowLayout()
        layout.itemSize = CGSize(width: 393, height: 100)
        layout.minimumLineSpacing = 0
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        let frame = CGRect(x: 0, y: 0, width: 393, height: 100)
        let collection = UICollectionView(frame: frame, collectionViewLayout: layout)
        collection.contentInsetAdjustmentBehavior = .never
        collection.register(UICollectionViewCell.self, forCellWithReuseIdentifier: "row")
        let position = ChatReadingPosition()
        position.setMode(nil)
        position.listHistory = history
        let marker = ChatReadingPosition.Marker(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
        marker.owner = position
        let source = Source(count: 2, marker: marker)
        collection.dataSource = source
        let host = UIViewController()
        window.rootViewController = host
        host.view.addSubview(collection)
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            previous?.makeKeyAndVisible()
        }
        collection.layoutIfNeeded()
        collection.contentOffset.y = 100
        collection.layoutIfNeeded()
        try #require(marker.window != nil)
        position.register(marker, key: ChatReadingRowKey(before))
        position.olderPageWillPrepend()
        collection.layoutIfNeeded()

        let after = try project("final_answer")
        #expect(before.id == after.id)
        #expect(ChatReadingRowKey(before) != ChatReadingRowKey(after))
        position.register(marker, key: ChatReadingRowKey(after))
        layout.itemSize.height = 124
        collection.layoutIfNeeded()
        #expect(collection.contentSize.height == 248)
        #expect(abs(collection.contentOffset.y - 124) <= 0.5, "Only growth above the answer moves the reader.")
    }

    @Test func `inserted rows move the reader only once their height counts`() async throws {
        let layout = UICollectionViewFlowLayout()
        layout.itemSize = CGSize(width: 393, height: 100)
        layout.minimumLineSpacing = 0
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
        let collection = LateHeightCollection(frame: window.bounds, collectionViewLayout: layout)
        collection.contentInsetAdjustmentBehavior = .never
        collection.register(UICollectionViewCell.self, forCellWithReuseIdentifier: "row")
        let position = ChatReadingPosition()
        position.setMode(nil)
        let marker = ChatReadingPosition.Marker(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
        marker.owner = position
        let source = Source(count: 30, marker: marker)
        collection.dataSource = source
        window.addSubview(collection)
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        let anchor = UIView()
        collection.addSubview(anchor)
        position.attach(from: anchor)
        collection.layoutIfNeeded()
        collection.contentOffset.y = 2100
        collection.layoutIfNeeded()
        try #require(marker.window != nil)
        position.register(marker, key: .cell(.row(UUID())))

        position.holdReadingRow()
        collection.lateHeight = collection.contentSize
        source.count = 60
        UIView.performWithoutAnimation {
            collection.performBatchUpdates {
                collection.insertItems(at: (0..<30).map { IndexPath(item: $0, section: 0) })
            }
        }
        collection.contentOffset.y = 0
        try await Task.sleep(for: .milliseconds(100))
        try #require(collection.contentSize.height == 3000)
        #expect(collection.contentOffset.y == 0)

        let height = try #require(collection.lateHeight)
        collection.lateHeight = nil
        collection.contentSize = height
        collection.layoutIfNeeded()
        #expect(collection.contentSize.height == 6000)
        #expect(abs(collection.contentOffset.y - 5100) <= 0.5)
    }

    @Test func `a reused list stays at the end after layout adjusts only its offset`() async throws {
        let layout = UICollectionViewFlowLayout()
        layout.itemSize = CGSize(width: 393, height: 100)
        layout.minimumLineSpacing = 0
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
        let collection = UICollectionView(frame: window.bounds, collectionViewLayout: layout)
        collection.contentInsetAdjustmentBehavior = .never
        collection.register(UICollectionViewCell.self, forCellWithReuseIdentifier: "row")
        let position = ChatReadingPosition()
        let marker = ChatReadingPosition.Marker(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
        marker.owner = position
        let source = Source(count: 30, marker: marker)
        collection.dataSource = source
        window.addSubview(collection)
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        collection.layoutIfNeeded()
        // Reuse this list for the next session, then let UIKit adjust its offset without resizing it.
        let anchor = UIView()
        collection.addSubview(anchor)
        position.attach(from: anchor)
        position.reset()
        collection.layoutIfNeeded()
        let end = collection.contentSize.height - collection.bounds.height
        #expect(abs(collection.contentOffset.y - end) <= 0.5)
        collection.contentOffset.y = end - 5.333
        collection.layoutIfNeeded()
        #expect(abs(collection.contentOffset.y - end) <= 0.5)
        position.setMode(nil)
        collection.contentOffset.y = end - 100
        collection.layoutIfNeeded()
        #expect(abs(collection.contentOffset.y - (end - 100)) <= 0.5)

        let field = UITextView(frame: CGRect(x: 0, y: 800, width: 393, height: 40))
        field.accessibilityIdentifier = "chat-message-input"
        window.addSubview(field)
        let (sent, turn) = (UUID(), ChatReadingPosition.Marker())
        try #require(collection.cellForItem(at: IndexPath(item: 28, section: 0))).contentView.addSubview(turn)
        position.turnSent(sent, rest: .aboveComposer(reserve: 52), follows: true, travels: true)
        position.register(turn, key: .cell(.row(sent)))
        collection.layoutIfNeeded()
        try await Task.sleep(for: .milliseconds(80))
        collection.layoutIfNeeded()
        position.register(marker, key: .cell(.live))
        try await Task.sleep(for: .milliseconds(700))
        #expect(abs(collection.contentOffset.y - end) <= 0.5, "An early reply must not stop the glide")
    }

    @Test func `lifting a resting finger uncovers the end after a pill arrives`() async throws {
        let layout = UICollectionViewFlowLayout()
        layout.itemSize = CGSize(width: 393, height: 100)
        layout.minimumLineSpacing = 0
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
        let collection = Collection(frame: window.bounds, collectionViewLayout: layout)
        collection.contentInsetAdjustmentBehavior = .never
        collection.register(UICollectionViewCell.self, forCellWithReuseIdentifier: "row")
        let position = ChatReadingPosition()
        let marker = ChatReadingPosition.Marker(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
        marker.owner = position
        let source = Source(count: 30, marker: marker)
        collection.dataSource = source
        window.addSubview(collection)
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        let anchor = UIView()
        collection.addSubview(anchor)
        position.attach(from: anchor)
        collection.layoutIfNeeded()
        let end = collection.contentSize.height - collection.bounds.height
        try #require(abs(collection.contentOffset.y - end) <= 0.5)

        // An earlier drag that ended at the bottom must not count toward this touch.
        collection.isTouched = true
        collection.pull = -30
        collection.contentOffset.y = end + 1
        collection.isTouched = false
        collection.pull = 0
        position.touchEnded()
        collection.contentOffset.y = end

        collection.isTouched = true
        collection.contentInset.bottom = 52
        collection.layoutIfNeeded()
        #expect(abs(collection.contentOffset.y - end) <= 0.5, "The finger holds the transcript")

        collection.isTouched = false
        position.touchEnded()
        for _ in 0..<100 where abs(collection.contentOffset.y - (end + 52)) > 0.5 {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(abs(collection.contentOffset.y - (end + 52)) <= 0.5)

        // A touch that stops a jump over an unchanged layout is the reader's choice.
        collection.contentOffset.y = end - 400
        position.jumpToLatest()
        collection.isTouched = true
        try await Task.sleep(for: .milliseconds(100))
        let stopped = collection.contentOffset.y
        collection.isTouched = false
        position.touchEnded()
        try await Task.sleep(for: .milliseconds(300))
        #expect(abs(collection.contentOffset.y - stopped) <= 0.5)
    }

    @Test func redistribution() throws {
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        let host = UIViewController()
        window.rootViewController = host
        let layout = UICollectionViewFlowLayout()
        layout.minimumLineSpacing = 0
        layout.itemSize = CGSize(width: 300, height: 100)
        layout.sectionInset.bottom = 80
        let list = UICollectionView(frame: CGRect(x: 0, y: 0, width: 300, height: 150), collectionViewLayout: layout)
        list.contentInsetAdjustmentBehavior = .never
        list.register(UICollectionViewCell.self, forCellWithReuseIdentifier: "row")
        let reader = ChatReadingPosition()
        reader.setMode(nil)
        let marker = ChatReadingPosition.Marker()
        marker.owner = reader
        let source = Source(count: 2, marker: marker)
        list.dataSource = source
        host.view.addSubview(list)
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            previous?.makeKeyAndVisible()
        }
        list.layoutIfNeeded()
        try #require(marker.window != nil)
        reader.register(marker, key: .cell(.row(UUID())))
        list.contentOffset.y = 103
        list.layoutIfNeeded()
        reader.readerSettled()
        let height = list.contentSize.height

        layout.sectionInset = UIEdgeInsets(top: 20, left: 0, bottom: 60, right: 0)
        layout.invalidateLayout()
        reader.timelineDidChange()
        list.layoutIfNeeded()
        #expect(list.contentSize.height == height)
        #expect(abs(list.contentOffset.y - 123) <= 0.5)
    }

    @Test func `sent turn placement does not force layout`() {
        let layout = UICollectionViewFlowLayout()
        layout.itemSize = CGSize(width: 393, height: 100)
        layout.minimumLineSpacing = 0
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
        let collection = Collection(frame: window.bounds, collectionViewLayout: layout)
        collection.contentInsetAdjustmentBehavior = .never
        collection.register(UICollectionViewCell.self, forCellWithReuseIdentifier: "row")
        let position = ChatReadingPosition()
        // Reading, so attaching does not follow the bottom on its own.
        position.setMode(nil)
        let marker = ChatReadingPosition.Marker(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
        marker.owner = position
        let source = Source(count: 30, marker: marker)
        collection.dataSource = source
        window.addSubview(collection)
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        collection.layoutIfNeeded()
        // The new last row (2900-3000) reaches just into the viewport, below where it belongs.
        collection.contentOffset.y = 2100
        collection.layoutIfNeeded()
        #expect(marker.window != nil)

        let turnID = UUID()
        position.setMode(.turn(turnID))
        collection.layoutIfNeeded()
        #expect(collection.contentOffset.y == 2100, "\(collection.contentOffset.y)")

        position.register(marker, key: .cell(.row(turnID)))
        let callsBeforePass = collection.layoutCalls
        collection.layoutIfNeeded()
        #expect(collection.layoutCalls - callsBeforePass == 1)
        // Clamped to the end: the whole row sits above the bottom edge.
        #expect(abs(collection.contentOffset.y - (3000 - 852)) < 0.5)
    }

    @Test func ungrouped() throws {
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        let host = UIViewController()
        window.rootViewController = host
        let layout = UICollectionViewFlowLayout()
        layout.minimumLineSpacing = 0
        layout.itemSize = CGSize(width: 300, height: 100)
        let collection = UICollectionView(
            frame: CGRect(x: 0, y: 0, width: 300, height: 150), collectionViewLayout: layout)
        collection.contentInsetAdjustmentBehavior = .never
        collection.register(UICollectionViewCell.self, forCellWithReuseIdentifier: "row")
        let position = ChatReadingPosition()
        position.setMode(nil)
        let working = ChatReadingPosition.Marker()
        working.owner = position
        let source = Source(count: 2, marker: working)
        collection.dataSource = source
        host.view.addSubview(collection)
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            previous?.makeKeyAndVisible()
        }
        collection.layoutIfNeeded()
        let first = try #require(collection.cellForItem(at: IndexPath(item: 0, section: 0)))
        let text = ChatReadingPosition.Marker()
        text.owner = position
        first.contentView.addSubview(text)
        try #require(working.window != nil && text.window != nil)
        position.register(text, key: .cell(.live))
        position.register(working, key: .cell(.live))
        let saved = UUID()
        collection.contentInset.bottom = 80

        // Only half a point of the text remains. Hold Working through the save.
        collection.contentOffset.y = 99.5
        position.readerSettled()
        layout.itemSize.height += 30
        collection.layoutIfNeeded()
        #expect(abs(collection.contentOffset.y - 129.5) <= 0.5)
        position.register(text, key: .cell(.row(saved)))
        position.workingRowOnly = true
        layout.itemSize.height += 10
        collection.layoutIfNeeded()
        #expect(abs(collection.contentOffset.y - 139.5) <= 0.5)

        // With the text in view, its growth and handoff must not follow Working.
        position.workingRowOnly = false
        position.register(text, key: .cell(.live))
        collection.contentInset.bottom = 0
        collection.contentOffset.y = 55
        position.readerSettled()
        layout.itemSize.height += 30
        collection.layoutIfNeeded()
        #expect(collection.contentSize.height == 340)
        #expect(abs(collection.contentOffset.y - 55) <= 0.5)
        position.register(text, key: .cell(.row(saved)))
        position.workingRowOnly = true
        layout.itemSize.height += 10
        collection.layoutIfNeeded()
        #expect(abs(collection.contentOffset.y - 55) <= 0.5)

        position.unregister(text)
        position.readerSettled()
        layout.itemSize.height += 10
        collection.layoutIfNeeded()
        #expect(abs(collection.contentOffset.y - 65) <= 0.5)
    }
}
