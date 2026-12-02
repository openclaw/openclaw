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

    @Test func sentTurnKeepsItsPositionAsTheReplyGrows() throws {
        for (keyboardUp, bottom, start, expected) in [
            (false, CGFloat(100), CGFloat(400), CGFloat(545)),
            (true, 300, 700, 745),
        ] {
            var policy = ChatReadingPolicy()
            policy.turnSent(Self.id, rest: .aboveComposer(reserve: 52), alignsAtBottom: keyboardUp, glides: false)
            let landing = Self.pass(&policy, offset: start, content: 1000, bottom: bottom, turn: Self.turn)
            let write = try #require(landing.write)
            #expect(write.reason == .turn)
            #expect(abs(write.y - expected) < 0.01)
            for height: CGFloat in [1044, 1200, 3000, 3400] {
                let step = Self.pass(&policy, offset: write.y, content: height, bottom: bottom, turn: Self.turn)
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

    @Test func `keyboard up, a working row left under the finished reply neither lifts nor drops the turn`() {
        var policy = ChatReadingPolicy()
        policy.turnSent(Self.id, rest: .aboveComposer(reserve: 52), alignsAtBottom: true, glides: false)
        _ = Self.pass(&policy, offset: 700, content: 1000, bottom: 300, turn: Self.turn)
        // A finished reply lands while the run has not cleared: the working row is still under it.
        let reply = ChatReadingRow(key: .cell(.row(UUID())), frame: CGRect(x: 0, y: 993, width: 390, height: 140))
        let working = ChatReadingRow(key: .answer("run"), frame: CGRect(x: 0, y: 1133, width: 390, height: 50))
        let rows = [Self.turn, reply, working]
        let tail = ChatReadingPolicy.settlingTail(turn: Self.turn, rows: rows, workingRowOnly: true)
        #expect(tail == 50)
        let both = Self.pass(&policy, offset: 745, content: 1190 - tail, bottom: 300, turn: Self.turn)
        #expect(both.write == nil)
        // The run clears and the working row goes: nothing moves.
        #expect(Self.pass(&policy, offset: 745, content: 1140, bottom: 300, turn: Self.turn).write == nil)
        // The reply row's marker can register a pass late: the gap above the working row is the reply.
        #expect(ChatReadingPolicy.settlingTail(turn: Self.turn, rows: [Self.turn, working], workingRowOnly: true) == 50)
        // Words in the live cell, or the working row straight under the turn: the live cell counts.
        #expect(ChatReadingPolicy.settlingTail(turn: Self.turn, rows: rows, workingRowOnly: false) == 0)
        let waiting = ChatReadingRow(key: .answer("run"), frame: CGRect(x: 0, y: 993, width: 390, height: 50))
        #expect(ChatReadingPolicy.settlingTail(turn: Self.turn, rows: [Self.turn, waiting], workingRowOnly: true) == 0)
    }

    @Test func `the glide leaves from where the transcript was and lands on the rest on the spring`() {
        var policy = ChatReadingPolicy()
        policy.turnSent(Self.id, rest: .aboveComposer(reserve: 52), alignsAtBottom: true, glides: true)
        // The pass that lays the turn out keeps the old offset; the frames carry it to the rest.
        #expect(Self.pass(&policy, offset: 400, content: 1000, bottom: 100, turn: Self.turn).write == nil)
        let geometry = Self.geometry(offset: 400, content: 1000, bottom: 100, floor: 45)
        let row: (ChatReadingRowKey) -> ChatReadingRow? = { $0 == Self.turn.key ? Self.turn : nil }
        let early = policy.glideFrame(geometry, elapsed: 0.1, interacting: false, row: row)
        #expect(abs((early?.y ?? 0) - (400 + 145 * ChatSendMotion.rise.progress(0.1))) < 0.01)
        let landed = policy.glideFrame(geometry, elapsed: ChatSendMotion.settle, interacting: false, row: row)
        #expect(landed == ChatReadingWrite(y: 545, reason: .turn))
        #expect(policy.glide == nil)
    }

    @Test func `the reader's touch during the glide gives the scroll back to them`() {
        var policy = ChatReadingPolicy()
        policy.turnSent(Self.id, rest: .aboveComposer(reserve: 52), alignsAtBottom: true, glides: true)
        _ = Self.pass(&policy, offset: 400, content: 1000, bottom: 100, turn: Self.turn)
        #expect(Self.pass(&policy, offset: 450, content: 1000, bottom: 100, turn: Self.turn, interacting: true)
            .write == nil)
        #expect(policy.glide == nil)
    }

    @Test func `the send's springs start still, rise past nine tenths in 0.2 s and end at settle`() {
        #expect(ChatSendMotion.rise.progress(0) == 0)
        #expect(abs(ChatSendMotion.rise.progress(0.1) - 0.594) < 0.005)
        #expect(ChatSendMotion.rise.progress(0.2) > 0.93)
        #expect(ChatSendMotion.slide.progress(0.165) > ChatSendMotion.rise.progress(0.165))
        #expect(ChatSendMotion.rise.progress(ChatSendMotion.settle) == 1)
    }
}
