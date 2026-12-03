import UIKit

/// The app's type scale for the share extension's UIKit views: Red Hat Display for the
/// title, Inter for everything else, both following Dynamic Type.
enum ShareType {
    static var title: UIFont {
        self.make(.display, weight: 650, size: 17, relativeTo: .headline)
    }

    static var body: UIFont {
        self.make(.body, weight: 400, size: 17, relativeTo: .body)
    }

    static var chip: UIFont {
        self.make(.body, weight: 500, size: 15, relativeTo: .subheadline)
    }

    static var label: UIFont {
        self.make(.body, weight: 400, size: 15, relativeTo: .subheadline)
    }

    static var cardTitle: UIFont {
        self.make(.body, weight: 600, size: 15, relativeTo: .subheadline)
    }

    static var caption: UIFont {
        self.make(.body, weight: 400, size: 13, relativeTo: .footnote)
    }

    /// The app's avatar badge face (`OpenClawType.caption2Bold`), fixed so it fits the 28 pt circle.
    static var badge: UIFont {
        self.make(.display, weight: 750, size: 11, relativeTo: .caption2, scales: false)
    }

    private enum Family { case display, body }

    private enum PostScriptName {
        static let display = "RedHatDisplay-Regular"
        static let body = "Inter-Regular"
    }

    private static let weightAxis = NSNumber(value: 2_003_265_652) // "wght"
    private static let opticalSizeAxis = NSNumber(value: 1_869_640_570) // "opsz"

    private static func make(
        _ family: Family,
        weight: CGFloat,
        size: CGFloat,
        relativeTo style: UIFont.TextStyle,
        scales: Bool = true) -> UIFont
    {
        let name = family == .display ? PostScriptName.display : PostScriptName.body
        let metrics = UIFontMetrics(forTextStyle: style)
        guard UIFont(name: name, size: size) != nil else {
            return metrics.scaledFont(for: .systemFont(ofSize: size))
        }
        var variations = [self.weightAxis: weight]
        if family == .body {
            variations[self.opticalSizeAxis] = min(max(size, 14), 32)
        }
        let descriptor = UIFontDescriptor(fontAttributes: [
            .name: name,
            kCTFontVariationAttribute as UIFontDescriptor.AttributeName: variations,
        ])
        let font = UIFont(descriptor: descriptor, size: size)
        return scales ? metrics.scaledFont(for: font) : font
    }
}
