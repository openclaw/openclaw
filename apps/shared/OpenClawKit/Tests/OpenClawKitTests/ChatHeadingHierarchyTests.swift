#if os(iOS)
import Testing
@testable import OpenClawChatUI

struct ChatHeadingHierarchyTests {
    @Test func `transcript headings down to level three are larger than the prose`() {
        let sizes = (1...3).map { OpenClawChatTypography.headingSpec(level: $0, transcript: true).size }

        #expect(sizes[0] > sizes[1])
        #expect(sizes[1] > sizes[2])
        #expect(sizes[2] > OpenClawChatTypography.transcriptBodySize)
    }
}
#endif
