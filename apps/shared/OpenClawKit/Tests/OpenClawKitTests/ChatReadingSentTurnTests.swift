import CoreGraphics
import Foundation
import Testing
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
        let floor = policy.floor(Self.geometry(offset: offset, content: content, bottom: bottom), row: { _ in turn })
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

    @Test("sent turn keeps its position as the reply grows") func sentTurnKeepsItsPositionAsTheReplyGrows() throws {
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
                    interacting: false, row: { _ in nil }, topRow: { nil }) == nil)
            }
            #expect(policy.mode == .turn(Self.id))
        }
    }

    @Test("working row under finished reply does not move turn") func workingRowUnderFinishedReplyDoesNotMoveTurn() {
        var policy = ChatReadingPolicy()
        policy.turnSent(Self.id, glides: false)
        _ = Self.pass(&policy, offset: 700, content: 1000, bottom: 300, turn: Self.turn)
        // A finished reply lands while the run has not cleared: the working row is still under it.
        let reply = ChatReadingRow(key: .cell(.row(UUID())), frame: CGRect(x: 0, y: 993, width: 390, height: 140))
        let working = ChatReadingRow(key: .answer("run"), frame: CGRect(x: 0, y: 1133, width: 390, height: 50))
        let rows = [Self.turn, reply, working]
        let tail = ChatReadingPolicy.settlingTail(turn: Self.turn, rows: rows, workingRowOnly: true)
        #expect(tail == 50)
        let both = Self.pass(&policy, offset: 885, content: 1190 - tail, bottom: 300, turn: Self.turn)
        #expect(both.write == nil)
        // The run clears and the working row goes: nothing moves.
        #expect(Self.pass(&policy, offset: 885, content: 1140, bottom: 300, turn: Self.turn).write == nil)
        // The reply row's marker can register a pass late: the gap above the working row is the reply.
        #expect(ChatReadingPolicy.settlingTail(turn: Self.turn, rows: [Self.turn, working], workingRowOnly: true) == 50)
        // Words in the live cell, or the working row straight under the turn: the live cell counts.
        #expect(ChatReadingPolicy.settlingTail(turn: Self.turn, rows: rows, workingRowOnly: false) == 0)
        let waiting = ChatReadingRow(key: .answer("run"), frame: CGRect(x: 0, y: 993, width: 390, height: 50))
        #expect(ChatReadingPolicy.settlingTail(turn: Self.turn, rows: [Self.turn, waiting], workingRowOnly: true) == 0)
    }

    @Test("distant send animates only its last 390 points") func distantSendAnimatesOnlyItsLast390Points() {
        var policy = ChatReadingPolicy()
        policy.turnSent(Self.id, glides: true)
        // A normal keyboard dismissal can reveal more than 390 points without crossing
        // a whole screen of history. It must not cut on the first frame.
        #expect(Self.pass(&policy, offset: 400, content: 1000, bottom: 100, turn: Self.turn).write == nil)
        policy.turnSent(Self.id, glides: true)
        // A distant reader skips the intervening rows before the first animated frame.
        let first = Self.pass(&policy, offset: 20, content: 1000, bottom: 100, turn: Self.turn)
        #expect(first.write == ChatReadingWrite(y: 495, reason: .turn))
        let geometry = Self.geometry(offset: 495, content: 1000, bottom: 100, floor: first.floor)
        let row: (ChatReadingRowKey) -> ChatReadingRow? = { $0 == Self.turn.key ? Self.turn : nil }
        let early = policy.glideFrame(geometry, elapsed: 0.1, interacting: false, row: row)
        #expect(abs((early?.y ?? 0) - (495 + 390 * ChatSendMotion.rise.progress(0.1))) < 0.01)
        let peak = policy.glideFrame(geometry, elapsed: 0.30, interacting: false, row: row)
        #expect((peak?.y ?? 0) > 889)
        let landed = policy.glideFrame(geometry, elapsed: ChatSendMotion.settle, interacting: false, row: row)
        #expect(landed == ChatReadingWrite(y: 885, reason: .turn))
        #expect(policy.glide == nil)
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
