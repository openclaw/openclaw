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

    func testRetainedBitmapSuppliesDimensionsAfterHintEviction() {
        let key = "dimension-cache-test-\(UUID().uuidString)"
        let size = CGSize(width: 18, height: 36)
        let image = UIGraphicsImageRenderer(size: size).image { context in
            UIColor.systemBlue.setFill()
            context.fill(CGRect(origin: .zero, size: size))
        }
        let pixels = CGSize(width: size.width * image.scale, height: size.height * image.scale)
        let headerOnly = "\(key)-sent-alias"
        ChatMediaImageMemory.store(image, for: key)
        ChatMediaImageMemory.storeSize(pixels, for: headerOnly)
        for index in 0..<512 {
            ChatMediaImageMemory.storeSize(pixels, for: "\(key)-\(index)")
        }
        XCTAssertNil(ChatMediaImageMemory.size(for: headerOnly))
        XCTAssertEqual(ChatMediaImageMemory.size(for: "\(key)-511"), pixels)
        XCTAssertTrue(ChatMediaImageMemory.image(for: key) === image)
        XCTAssertEqual(ChatMediaImageMemory.size(for: key), pixels)
    }
}
