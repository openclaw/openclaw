import CoreGraphics
import Testing
@testable import OpenClawChatUI

struct ChatEndPullTests {
    @Test func `a pull that starts at the end tracks the distance and opens past the threshold`() {
        var pull = ChatEndPull()
        pull.dragBegan(overscroll: 0)
        pull.scrolled(overscroll: 44)
        #expect(pull.progress == 0)
        pull.scrolled(overscroll: 45)
        #expect(pull.progress > 0 && pull.progress < 0.03)
        pull.scrolled(overscroll: 70)
        #expect(abs(pull.progress - 0.5) < 0.001)
        #expect(!pull.hasReachedThreshold)
        pull.scrolled(overscroll: 95)
        #expect(!pull.hasReachedThreshold)
        pull.scrolled(overscroll: 96)
        #expect(pull.progress == 1)
        #expect(pull.hasReachedThreshold)
        let opened = pull.dragEnded()
        #expect(opened)
        #expect(pull.progress == 0)
    }

    @Test func `a drag that starts above the end never arms, even when it runs past it`() {
        var pull = ChatEndPull()
        pull.dragBegan(overscroll: -240)
        pull.scrolled(overscroll: 0)
        pull.scrolled(overscroll: 140)
        #expect(pull.progress == 0)
        #expect(!pull.hasReachedThreshold)
        let opened = pull.dragEnded()
        #expect(!opened)
    }

    @Test func `an early release opens nothing and the ring settles with the transcript`() {
        var pull = ChatEndPull()
        pull.dragBegan(overscroll: 0)
        pull.scrolled(overscroll: 70)
        let opened = pull.dragEnded()
        #expect(!opened)
        #expect(abs(pull.progress - 0.5) < 0.001)
        pull.scrolled(overscroll: 130) // Momentum after release cannot arm it.
        #expect(!pull.hasReachedThreshold)
        pull.scrolled(overscroll: 44)
        #expect(pull.progress == 0)
        pull.scrolled(overscroll: 50)
        #expect(pull.progress == 0)
    }

    @Test func `pulling back under the threshold before release cancels`() {
        var pull = ChatEndPull()
        pull.dragBegan(overscroll: 0)
        pull.scrolled(overscroll: ChatEndPull.threshold + 10)
        #expect(pull.hasReachedThreshold)
        pull.scrolled(overscroll: 20)
        #expect(pull.progress == 0)
        let opened = pull.dragEnded()
        #expect(!opened)
        pull.scrolled(overscroll: 55)
        #expect(pull.progress == 0)
    }

    @Test func `the keyboard coming up mid-pull cancels it`() {
        var pull = ChatEndPull()
        pull.dragBegan(overscroll: 0)
        pull.scrolled(overscroll: ChatEndPull.threshold + 10)
        pull.cancel()
        #expect(pull.progress == 0)
        let opened = pull.dragEnded()
        #expect(!opened)
    }

    @Test func `the end includes the bottom inset, and a short transcript ends at its top`() {
        // Long transcript: the end is content minus viewport plus the composer's inset.
        #expect(ChatEndPull.overscroll(
            offsetY: 1340, contentHeight: 2000, containerHeight: 800, insetTop: 100, insetBottom: 120) == 20)
        #expect(ChatEndPull.overscroll(
            offsetY: 1200, contentHeight: 2000, containerHeight: 800, insetTop: 100, insetBottom: 120) == -120)
        // Empty or short transcript: resting at the top is already the end.
        #expect(ChatEndPull.overscroll(
            offsetY: -100, contentHeight: 200, containerHeight: 800, insetTop: 100, insetBottom: 120) == 0)
        #expect(ChatEndPull.overscroll(
            offsetY: -40, contentHeight: 200, containerHeight: 800, insetTop: 100, insetBottom: 120) == 60)
    }
}
