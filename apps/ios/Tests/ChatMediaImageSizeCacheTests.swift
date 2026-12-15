import Foundation
import UIKit
import XCTest
@testable import OpenClawChatUI

@MainActor
final class ChatMediaImageSizeCacheTests: XCTestCase {
    func testDimensionHintsEvictInInsertionOrderAcrossMultipleLaps() {
        var sizes = ChatMediaImageSizes(capacity: 3)
        let portrait = CGSize(width: 240, height: 480)
        let landscape = CGSize(width: 480, height: 240)
        sizes.store(portrait, for: "sent:old.jpg:412")
        sizes.store(landscape, for: "artifact-1")
        sizes.store(portrait, for: "artifact-2")
        sizes.store(landscape, for: "sent:old.jpg:412")
        XCTAssertEqual(sizes["sent:old.jpg:412"], landscape)
        sizes.store(portrait, for: "artifact-3")
        XCTAssertNil(sizes["sent:old.jpg:412"])
        XCTAssertEqual(sizes["artifact-1"], landscape)
        for index in 4...10 {
            sizes.store(portrait, for: "artifact-\(index)")
        }
        XCTAssertTrue((1...7).allSatisfy { sizes["artifact-\($0)"] == nil })
        XCTAssertTrue((8...10).allSatisfy { sizes["artifact-\($0)"] == portrait })
    }
}
