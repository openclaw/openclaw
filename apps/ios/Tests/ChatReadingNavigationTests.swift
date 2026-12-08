import UIKit
import XCTest
@testable import OpenClawChatUI

final class ChatReadingNavigationTests: XCTestCase {
    func testRestorationWaitsForItsRowAndYieldsToNewNavigation() {
        let key = ChatReadingRowKey.cell(.row(UUID()))
        let captured = ChatReadingRow(key: key, frame: CGRect(x: 0, y: 1200, width: 390, height: 100))
        let bookmark = ChatReadingPolicy.Anchor(captured, offsetY: 1100)
        let geometry = ChatReadingGeometry(
            offsetY: 0, contentHeight: 3000, viewportHeight: 600, insetTop: 0, insetBottom: 0)
        var policy = ChatReadingPolicy()
        policy.restore(bookmark)
        let unrelated = ChatReadingRow(
            key: .cell(.row(UUID())), frame: CGRect(x: 0, y: 0, width: 390, height: 100))
        XCTAssertNil(policy.layout(geometry, interacting: false, row: { _ in nil }, topRow: { unrelated }))
        XCTAssertEqual(policy.anchor, bookmark)
        var remounted = captured
        remounted.frame.origin.y = 1700
        XCTAssertEqual(
            policy.layout(geometry, interacting: false, row: { _ in remounted }, topRow: { unrelated }),
            ChatReadingWrite(y: 1600, reason: .anchor))
        XCTAssertFalse(policy.isRestoring)

        policy.restore(bookmark)
        policy.setMode(nil)
        XCTAssertNil(policy.layout(geometry, interacting: true, row: { _ in remounted }, topRow: { unrelated }))
        XCTAssertFalse(policy.isRestoring)
        XCTAssertNil(policy.anchor)

        policy.restore(bookmark)
        policy.setMode(.latest)
        XCTAssertEqual(
            policy.layout(geometry, interacting: false, row: { _ in remounted }, topRow: { unrelated }),
            ChatReadingWrite(y: 2400, reason: .follow))
    }
}
