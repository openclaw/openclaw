import SwiftUI
import Synchronization
import UIKit
import XCTest
@testable import OpenClawChatUI

@MainActor
final class ChatComposerPhoneLayoutTests: XCTestCase {
    func testStackedControlsSkipTheDiscardedWidthProposal() {
        var heights: [CGFloat] = []
        for spansRow in [true, false] {
            let proposals = ComposerWidthProposals()
            let controller = UIHostingController(rootView: CleanComposerPhoneLayout(
                expanded: true, trailingControlsSpanRow: spansRow)
            {
                Color.clear.frame(height: 24)
                Color.clear.frame(width: 44, height: 44)
                ComposerWidthProbe(proposals: proposals) { Color.clear }
            })
            let size = controller.sizeThatFits(in: CGSize(width: 390, height: 1000))
            heights.append(size.height)
            XCTAssertEqual(size.width, 390)
            let widths = proposals.widths.withLock { $0 }
            XCTAssertTrue(widths.contains(386))
            XCTAssertEqual(widths.contains(342), !spansRow)
        }
        XCTAssertEqual(heights[0], heights[1])
    }
}

private final class ComposerWidthProposals: Sendable {
    let widths = Mutex<[CGFloat]>([])
}

private struct ComposerWidthProbe: Layout {
    let proposals: ComposerWidthProposals

    func sizeThatFits(proposal: ProposedViewSize, subviews _: Subviews, cache _: inout ()) -> CGSize {
        if let width = proposal.width { self.proposals.widths.withLock { $0.append(width) } }
        return CGSize(width: proposal.width ?? 180, height: 88)
    }

    func placeSubviews(in bounds: CGRect, proposal _: ProposedViewSize, subviews: Subviews, cache _: inout ()) {
        subviews[0].place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
    }
}
