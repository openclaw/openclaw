import Foundation
import Testing
@testable import OpenClawChatUI

struct ChatContentBlockTests {
    @Test func `a line that fits fades neither edge`() {
        let edges = ChatContentBlockMetrics.hiddenEdges(contentOffset: 0, containerWidth: 340, contentWidth: 340)
        #expect(!edges.leading)
        #expect(!edges.trailing)
    }

    @Test func `a long line at rest fades only the trailing edge`() {
        let edges = ChatContentBlockMetrics.hiddenEdges(contentOffset: 0, containerWidth: 340, contentWidth: 620)
        #expect(!edges.leading)
        #expect(edges.trailing)
    }

    @Test func `a long line scrolled to its end fades only the leading edge`() {
        let edges = ChatContentBlockMetrics.hiddenEdges(contentOffset: 280, containerWidth: 340, contentWidth: 620)
        #expect(edges.leading)
        #expect(!edges.trailing)
    }
}
