import CoreGraphics
import Foundation
import Testing
#if os(iOS)
import QuartzCore
#endif
@testable import OpenClawChatUI

/// Where a sent turn rests, and when its hold gives way to the reply. Viewport 600 pt, no top inset.
struct ChatReadingSentTurnTests {
    private static func geometry(
        offset: CGFloat,
        content: CGFloat,
        bottom: CGFloat = 0,
        floor: CGFloat = 0) -> ChatReadingGeometry
    {
        ChatReadingGeometry(
            offsetY: offset,
            contentHeight: content,
            viewportHeight: 600,
            insetTop: 0,
            insetBottom: bottom + floor,
            floorInset: floor)
    }

    /// Lays out one pass the way `ChatReadingPosition.reconcile` does: the room first, then the write.
    private static func pass(
        _ policy: inout ChatReadingPolicy,
        offset: CGFloat,
        content: CGFloat,
        bottom: CGFloat = 0,
        turn: ChatReadingRow,
        interacting: Bool = false) -> (floor: CGFloat, write: ChatReadingWrite?)
    {
        let floor = policy.floor(
            Self.geometry(offset: offset, content: content, bottom: bottom),
            interacting: interacting,
            row: { _ in turn })
        let write = policy.layout(
            Self.geometry(offset: offset, content: content, bottom: bottom, floor: floor),
            interacting: interacting,
            row: { $0 == turn.key ? turn : nil },
            topRow: { nil })
        return (floor, write)
    }

    private static let id = UUID()
    /// The sent turn, 80 pt tall, with 7 pt of list padding under it.
    private static let turn = ChatReadingRow(key: .cell(.row(id)), frame: CGRect(x: 0, y: 913, width: 390, height: 80))

    @Test func sentBubbleKeepsItsBaseAboveTheComposerThenFollowsContent() throws {
        for height: CGFloat in [48, 72] {
            var turn = Self.turn
            turn.frame.size.height = height
            let bottom: CGFloat = 100
            var policy = ChatReadingPolicy()
            policy.turnSent(Self.id, glides: false)
            let landing = Self.pass(&policy, offset: 400, content: turn.frame.maxY + 7, bottom: bottom, turn: turn)
            let write = try #require(landing.write)
            // The reserve sits under the bubble, regardless of the number of lines in it.
            #expect(turn.frame.maxY - write.y == 600 - bottom - 96)
            #expect(policy.mode == .latest)
            for content: CGFloat in [1200, 1750, 3020] {
                let step = Self.pass(&policy, offset: write.y, content: content, bottom: bottom, turn: turn)
                #expect(step.floor == 0)
                #expect(step.write == ChatReadingWrite(y: content - 500, reason: .follow))
            }
        }
    }

    @Test func `tool receipt does not change scroll room during drag`() {
        var policy = ChatReadingPolicy()
        policy.turnSent(Self.id, glides: false)
        let sent = Self.pass(&policy, offset: 400, content: 1000, bottom: 100, turn: Self.turn)
        policy.setMode(nil)
        // The receipt and working line arrive below the finger. Neither the offset nor
        // the bottom inset may be written during that drag, even beyond the old bottom.
        let drag = Self.pass(&policy, offset: 920, content: 1178, bottom: 100, turn: Self.turn, interacting: true)
        #expect(drag.floor == sent.floor)
        #expect(drag.write == nil)
        let idle = Self.geometry(offset: 460, content: 1178, bottom: 100, floor: drag.floor)
        policy.readerSettled(idle, topRow: Self.turn)
        let held = Self.pass(&policy, offset: 460, content: 1178, bottom: 100, turn: Self.turn)
        #expect(held.floor < drag.floor)
        #expect(held.write == nil)
    }

    @Test func scrollingUpHoldsTheLineAndTheArrowResumesFollowing() {
        var policy = ChatReadingPolicy()
        policy.turnSent(Self.id, glides: false)
        let reading = Self.geometry(offset: 790, content: 1500, bottom: 100)
        policy.readerSettled(reading, topRow: Self.turn)
        let later = Self.pass(&policy, offset: 790, content: 2400, bottom: 100, turn: Self.turn)
        #expect(later.write == nil)
        let expanded = Self.geometry(offset: 790, content: 2400, bottom: 100)
        #expect(policy.jumpToLatest(expanded, animated: false)?.y == 1900)
        #expect(Self.pass(&policy, offset: 1900, content: 2600, bottom: 100, turn: Self.turn).write ==
            ChatReadingWrite(y: 2100, reason: .follow))
    }

    @Test func `the reader's touch during the glide gives the scroll back to them`() {
        var policy = ChatReadingPolicy()
        policy.turnSent(Self.id, glides: true)
        _ = Self.pass(&policy, offset: 400, content: 1000, bottom: 100, turn: Self.turn)
        #expect(Self.pass(&policy, offset: 450, content: 1000, bottom: 100, turn: Self.turn, interacting: true)
            .write == nil)
        #expect(policy.glide == nil)
    }

    @Test func `the send's springs start still, rise past nine tenths in 0.2 s and end at settle`() {
        #expect(ChatSendMotion.rise.progress(0) == 0)
        #expect(abs(ChatSendMotion.rise.progress(0.30) - 1.015) < 0.002)
        #expect(ChatSendMotion.rise.progress(0.2) > 0.93)
        #expect(ChatSendMotion.slide.progress(0.165) > ChatSendMotion.rise.progress(0.165))
        #expect(ChatSendMotion.rise.progress(ChatSendMotion.settle) == 1)
    }
}
