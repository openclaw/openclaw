import CoreText
import UIKit
import XCTest
@testable import OpenClaw

final class OpenClawTypeSmallTextTests: XCTestCase {
    func testSubheadNamesGrowOnlyBelowTheDefaultTextSize() {
        let weightAxis = NSNumber(value: 2_003_265_652) // "wght"
        let categories: [UIContentSizeCategory] = [
            .extraSmall, .small, .medium, .large, .extraExtraExtraLarge, .accessibilityMedium,
        ]
        let defaultSize = UITraitCollection(preferredContentSizeCategory: .large).performAsCurrentReturning {
            OpenClawType.subheadSemiBoldUIFont(growingBelowDefaultBy: 0).pointSize
        }
        for points: CGFloat in [1, 2] {
            var previous: CGFloat = 0
            for category in categories {
                let (base, grown) = UITraitCollection(preferredContentSizeCategory: category)
                    .performAsCurrentReturning {
                        (
                            OpenClawType.subheadSemiBoldUIFont(growingBelowDefaultBy: 0),
                            OpenClawType.subheadSemiBoldUIFont(growingBelowDefaultBy: points))
                    }
                let expected = base.pointSize < defaultSize ? min(base.pointSize + points, defaultSize) : base.pointSize
                XCTAssertEqual(grown.pointSize, expected, accuracy: 0.01, "\(category.rawValue) +\(points)")
                XCTAssertGreaterThanOrEqual(grown.pointSize, previous, "\(category.rawValue) +\(points) shrank")
                previous = grown.pointSize
                let variations = grown.fontDescriptor.object(
                    forKey: kCTFontVariationAttribute as UIFontDescriptor.AttributeName) as? [NSNumber: Any]
                XCTAssertEqual((variations?[weightAxis] as? NSNumber)?.doubleValue, 650)
            }
        }
    }
}

extension UITraitCollection {
    fileprivate func performAsCurrentReturning<T>(_ body: () -> T) -> T {
        var result: T?
        self.performAsCurrent { result = body() }
        return result!
    }
}
