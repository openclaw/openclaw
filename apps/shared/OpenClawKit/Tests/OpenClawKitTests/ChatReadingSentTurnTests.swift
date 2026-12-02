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

    @Test func `sent turn keeps its position as the reply grows`() throws {
        for height: CGFloat in [48, 72] {
            var turn = Self.turn
            turn.frame.size.height = height
            let bottom: CGFloat = 300
            let start: CGFloat = 400
            let expected = turn.frame.minY - 28
            var policy = ChatReadingPolicy()
            policy.turnSent(Self.id, glides: false)
            let landing = Self.pass(&policy, offset: start, content: 1000, bottom: bottom, turn: turn)
            let write = try #require(landing.write)
            #expect(write.reason == .turn)
            #expect(abs(write.y - expected) < 0.01)
            for height: CGFloat in [1044, 1200, 3000, 3400] {
                let step = Self.pass(&policy, offset: write.y, content: height, bottom: 100, turn: turn)
                #expect(step.write == nil)
            }
            // A list replacement can briefly remove the sent row's marker after it landed.
            // Its absence must not turn a finished send into a new trip to the end.
            for _ in 0...ChatReadingPolicy.Glide.rowPassLimit {
                #expect(policy.layout(
                    Self.geometry(offset: write.y, content: 3400, bottom: bottom),
                    interacting: false,
                    row: { _ in nil },
                    topRow: { nil }) == nil)
            }
            #expect(policy.mode == .turn(Self.id))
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
        let idle = Self.geometry(offset: 920, content: 1178, bottom: 100, floor: drag.floor)
        policy.readerSettled(idle, topRow: Self.turn)
        let held = Self.pass(&policy, offset: 920, content: 1178, bottom: 100, turn: Self.turn)
        #expect(held.floor < drag.floor)
        #expect(held.write == nil)
    }

    @Test func `first text keeps the readers resting point beyond the sent turn`() {
        var policy = ChatReadingPolicy()
        policy.turnSent(Self.id, glides: false)
        let sent = Self.pass(&policy, offset: 400, content: 1000, bottom: 100, turn: Self.turn)
        // A 44-point receipt appeared while dragging. The reader stopped at the new end,
        // 44 points beyond the send's rest. The actual working row counts in both layouts.
        let idle = Self.geometry(offset: 929, content: 1044, bottom: 100, floor: sent.floor)
        #expect(idle.bottomOffset == idle.offsetY)
        policy.readerSettled(idle, topRow: Self.turn)
        for content: CGFloat in [1044, 1068, 1240, 1600] {
            let reply = Self.pass(&policy, offset: 929, content: content, bottom: 100, turn: Self.turn)
            #expect(reply.write == nil)
            #expect(Self.geometry(offset: 929, content: content, bottom: 100, floor: reply.floor).bottomOffset >= 929)
        }
    }

    @Test func `finishing at the readers resting point keeps the final line still`() {
        var policy = ChatReadingPolicy()
        policy.turnSent(Self.id, glides: false)
        _ = Self.pass(&policy, offset: 400, content: 1000, bottom: 100, turn: Self.turn)
        // The reader stopped past the sent bubble's rest while the working row was visible.
        // When it disappears, List may already have clamped the offset to the shorter end.
        let idle = Self.geometry(offset: 929, content: 1429, bottom: 100)
        policy.readerSettled(idle, topRow: Self.turn)
        let before = Self.pass(&policy, offset: 929, content: 1429, bottom: 100, turn: Self.turn)
        #expect(before.floor == 0)
        let final = Self.pass(&policy, offset: 889, content: 1389, bottom: 100, turn: Self.turn)
        #expect(final.floor == 40)
        #expect(final.write == ChatReadingWrite(y: 929, reason: .anchor))
    }

    @Test func `distant send animates only its last 390 points`() {
        var policy = ChatReadingPolicy()
        policy.turnSent(Self.id, glides: true)
        // A normal keyboard dismissal can reveal more than 390 points without crossing
        // a whole screen of history. It must not cut on the first frame.
        #expect(Self.pass(&policy, offset: 400, content: 1000, bottom: 100, turn: Self.turn).write == nil)
        // The outgoing text was 192 points above its row at send. Its whole column must
        // start there, not just the bubble overlaid on the previous answer.
        #expect(policy.glide?.riseDistance(from: 400, to: 885, fieldOffset: -192) == 293)
        policy.turnSent(Self.id, glides: true)
        // A distant reader skips the intervening rows before the first animated frame.
        let first = Self.pass(&policy, offset: 20, content: 1000, bottom: 100, turn: Self.turn)
        #expect(first.write == ChatReadingWrite(y: 495, reason: .turn))
        #expect(policy.glide?.riseDistance(from: 495, to: 885, fieldOffset: -192) == 390)
        let geometry = Self.geometry(offset: 495, content: 1000, bottom: 100, floor: first.floor)
        let row: (ChatReadingRowKey) -> ChatReadingRow? = { $0 == Self.turn.key ? Self.turn : nil }
        policy.commitSendGlide()
        let landed = policy.layout(geometry, interacting: false, row: row, topRow: { nil })
        #expect(landed == ChatReadingWrite(y: 885, reason: .turn))
        #expect(policy.glide == nil)

        // The distant row isn't laid out. Seeking first makes the remaining trip look
        // shorter than a viewport; that must not reclassify it as a nearby send.
        policy.turnSent(Self.id, glides: true)
        var seeking = Self.geometry(offset: 0, content: 2920, bottom: 20)
        for _ in 0...ChatReadingPolicy.Glide.rowPassLimit {
            if let write = policy.layout(seeking, interacting: false, row: { _ in nil }, topRow: { nil }) {
                seeking.offsetY = write.y
            }
        }
        #expect(seeking.offsetY == 2340)
        var measured = Self.turn
        measured.frame.origin.y += 2000
        let realized = Self.pass(&policy, offset: seeking.offsetY, content: 3000, turn: measured)
        #expect(realized.write == ChatReadingWrite(y: 2495, reason: .turn))
        measured.frame.origin.y += 190
        let measuredGeometry = Self.geometry(offset: 2685, content: 3190, floor: realized.floor)
        policy.commitSendGlide()
        let rest = policy.layout(measuredGeometry, interacting: false, row: { _ in measured }, topRow: { nil })
        #expect(rest?.y == measured.frame.minY - 28)
        #expect((rest?.y ?? 0) - measuredGeometry.offsetY == 390)

        #if os(iOS)
        // The render server already has the entire path when List starts measuring the
        // preceding answer. No display-link callback is needed to move the first 310 pt.
        let layer = CALayer()
        ChatSendMotion.rise.animate(layer, keyPath: "bounds.origin.y", key: "rise", from: -390, overshoot: 5)
        let motion = layer.animation(forKey: "rise") as? CAKeyframeAnimation
        let samples = motion?.values as? [NSNumber]
        #expect(motion?.isAdditive == true)
        #expect(motion?.duration == ChatSendMotion.settle)
        #expect(samples?.first?.doubleValue == -390 && samples?.last?.doubleValue == 0)
        let points = (samples ?? []).map(\.doubleValue)
        #expect(points.max() == 5)
        #expect(zip(points, points.dropFirst()).allSatisfy { abs($1 - $0) < 30 })
        #endif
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
