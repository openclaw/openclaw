#if os(iOS)
import SwiftUI
import Testing
import UIKit
@testable import OpenClawChatUI

@MainActor
struct ChatDecisionCardAccessibilityTests {
    private final class Frames {
        var values: [String: CGRect] = [:]
    }

    @Test(arguments: [DynamicTypeSize.large, .accessibility5])
    func `footer buttons stay inside the card and stack at accessibility sizes`(size: DynamicTypeSize) async throws {
        let frames = Frames()
        func button(_ title: String, style: OpenClawDecisionButtonStyle) -> some View {
            Button(title) {}
                .buttonStyle(style)
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: {
                    frames.values[title] = $0
                }
        }
        let card = OpenClawDecisionCard(
            Text(verbatim: "Run this command?"),
            trailing: { EmptyView() },
            content: { Text(verbatim: "printf 'synthetic check'") },
            footer: {
                button("Deny", style: .quiet)
                button("Allow once", style: .prominent)
            })
        let host = UIHostingController(rootView: card.frame(width: 320).environment(\.dynamicTypeSize, size))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 402, height: 800))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        window.layoutIfNeeded()
        for _ in 0..<500 where frames.values.count < 2 {
            try await Task.sleep(for: .milliseconds(10))
            window.layoutIfNeeded()
        }

        let deny = try #require(frames.values["Deny"])
        let allow = try #require(frames.values["Allow once"])
        #expect(!deny.intersects(allow))
        #expect(max(deny.width, allow.width) <= 320)
        if size.isAccessibilitySize {
            #expect(allow.minY >= deny.maxY)
        } else {
            #expect(allow.minX >= deny.maxX)
        }
    }
}
#endif
