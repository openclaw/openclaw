import SwiftUI
import UIKit
import XCTest
@testable import OpenClawChatUI

@MainActor
final class ChatMarkdownRemountRenderingTests: XCTestCase {
    private static let markdown = #"""
    ## Trail notes

    Compare **north**, *west*, and `east` on the [route map](https://example.invalid/map). The ratio is \(\frac{1}{2}\).

    - First marker
    - Second marker

    ```swift
    let count = 17
    let caption = "Follow the river east until you reach the second bridge by the old mill."
    ```

    ```python
    return 2  # distance
    ```
    """#

    private struct Appearance {
        var scheme: ColorScheme = .light
        var type: DynamicTypeSize = .large
        var width: CGFloat = 360
        var wraps = false
    }

    func testWarmCompletedMarkdownMatchesUncachedRemountInCurrentAppearance() throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let container = UIViewController()
        let window = UIWindow(windowScene: scene)
        window.rootViewController = container
        window.isHidden = false
        defer { window.isHidden = true }

        let cache = ChatCompletedMarkdownCache()
        func check(_ appearance: Appearance) throws -> Data {
            let reference = try self.draw(Self.markdown, in: container, appearance: appearance, cache: nil)
            let remounted = try self.draw(Self.markdown, in: container, appearance: appearance, cache: cache)
            XCTAssertEqual(remounted, reference, "Different pixels after remount: \(appearance)")
            return reference
        }

        let light = Appearance()
        _ = try self.draw(Self.markdown, in: container, appearance: light, cache: cache)
        let original = try check(light)
        // A same-size change to visible monospace glyphs must change the bytes, not just the row height.
        let edited = try self.draw(
            Self.markdown.replacingOccurrences(of: "17", with: "42"),
            in: container,
            appearance: light,
            cache: cache)
        XCTAssertEqual(edited.count, original.count)
        XCTAssertNotEqual(edited, original)

        var appearance = light
        appearance.scheme = .dark
        let dark = try check(appearance)
        XCTAssertNotEqual(dark, original)
        appearance.type = .accessibility1
        XCTAssertGreaterThan(try check(appearance).count, dark.count, "Larger text must occupy more height")
        appearance.width = 300
        let narrow = try check(appearance)
        appearance.wraps = true
        XCTAssertGreaterThan(try check(appearance).count, narrow.count, "The long code line must wrap")
    }

    private func draw(
        _ markdown: String, in container: UIViewController, appearance: Appearance, cache: ChatCompletedMarkdownCache?)
        throws -> Data
    {
        let row = ChatMarkdownRenderer(
            text: markdown,
            context: .assistant,
            variant: .standard,
            typography: .response,
            textColor: OpenClawChatTheme.assistantText)
            .environment(\.openClawCompletedMarkdownCache, cache)
            .environment(\.openClawChatWrapCodeLines, appearance.wraps)
            .environment(\.openClawChatMarkdownFileLinks, true)
            .environment(\.colorScheme, appearance.scheme)
            .environment(\.dynamicTypeSize, appearance.type)
            .frame(width: appearance.width, alignment: .leading)
        let host = UIHostingController(rootView: row)
        host.safeAreaRegions = []
        host.overrideUserInterfaceStyle = appearance.scheme == .dark ? .dark : .light
        container.addChild(host)
        container.view.addSubview(host.view)
        host.didMove(toParent: container)
        defer {
            host.willMove(toParent: nil)
            host.view.removeFromSuperview()
            host.removeFromParent()
        }
        let height = host.sizeThatFits(in: CGSize(width: appearance.width, height: .greatestFiniteMagnitude)).height
        let size = CGSize(width: appearance.width, height: ceil(height))
        host.view.frame = CGRect(origin: .zero, size: size)
        host.view.backgroundColor = .systemBackground
        host.view.layoutIfNeeded()

        // Compare tightly packed RGBA from the native hierarchy, not encoded PNG metadata or an OS-specific golden.
        let bitmap = try XCTUnwrap(CGContext(
            data: nil,
            width: Int(size.width),
            height: Int(size.height),
            bitsPerComponent: 8,
            bytesPerRow: Int(size.width) * 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        bitmap.translateBy(x: 0, y: size.height)
        bitmap.scaleBy(x: 1, y: -1)
        UIGraphicsPushContext(bitmap)
        defer { UIGraphicsPopContext() }
        XCTAssertTrue(host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true))
        return try Data(bytes: XCTUnwrap(bitmap.data), count: bitmap.bytesPerRow * bitmap.height)
    }
}
