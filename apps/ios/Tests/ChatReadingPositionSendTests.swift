import Testing
import UIKit
@testable import OpenClawChatUI

/// Exercise follow and row navigation through the native collection view.
@MainActor
struct ChatReadingPositionSendTests {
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

    private final class RecordingCollection: UICollectionView {
        var largestForwardStep: CGFloat = 0

        override func setContentOffset(_ offset: CGPoint, animated: Bool) {
            self.largestForwardStep = max(self.largestForwardStep, offset.y - self.contentOffset.y)
            super.setContentOffset(offset, animated: animated)
        }
    }

    @Test func `reply growth does not snap to the bottom in one layout pass`() async throws {
        let layout = UICollectionViewFlowLayout()
        layout.itemSize = CGSize(width: 390, height: 80)
        layout.minimumLineSpacing = 0
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 600))
        let collection = RecordingCollection(frame: window.bounds, collectionViewLayout: layout)
        collection.contentInsetAdjustmentBehavior = .never
        collection.register(UICollectionViewCell.self, forCellWithReuseIdentifier: "row")
        let position = ChatReadingPosition()
        let marker = ChatReadingPosition.Marker(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
        marker.owner = position
        let source = Source(count: 12, marker: marker)
        collection.dataSource = source
        window.addSubview(collection)
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        collection.layoutIfNeeded()
        collection.contentOffset.y = collection.contentSize.height - collection.bounds.height
        collection.layoutIfNeeded()
        position.attach(from: marker)
        position.workingRowOnly = true
        collection.layoutIfNeeded()
        position.readerSettled()
        collection.largestForwardStep = 0
        let start = collection.contentOffset.y
        source.count += 5
        collection.insertItems(at: (12..<17).map { IndexPath(item: $0, section: 0) })
        collection.layoutIfNeeded()
        #expect(collection.contentSize.height - collection.bounds.height >= start + 390)
        // The first layout must make room for the live row before the display link can fire.
        #expect(collection.contentOffset.y > start + 1)
        // Even a batch of five rows must not advance a whole line in a refresh.
        #expect(collection.contentOffset.y - start <= 4.5)
        let bottom = collection.contentSize.height - collection.bounds.height
        let deadline = ContinuousClock.now + .seconds(3)
        while collection.contentOffset.y < bottom - 1, deadline > .now {
            try await Task.sleep(for: .milliseconds(20))
        }
        let remaining = bottom - collection.contentOffset.y
        #expect(abs(remaining) <= 1, "Remaining distance: \(remaining) pt")
        #expect(collection.largestForwardStep <= 4.5)
    }

    @Test func `a sent turn whose row registers after the layout pass is placed in the next pass`() {
        let layout = UICollectionViewFlowLayout()
        layout.itemSize = CGSize(width: 393, height: 100)
        layout.minimumLineSpacing = 0
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
        let collection = UICollectionView(frame: window.bounds, collectionViewLayout: layout)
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
        collection.layoutIfNeeded()
        // Clamped to the end: the whole row sits above the bottom edge.
        #expect(abs(collection.contentOffset.y - (3000 - 852)) < 0.5)
    }
}
