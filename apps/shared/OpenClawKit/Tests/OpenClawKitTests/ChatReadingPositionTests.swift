import CoreGraphics
import Foundation
import Testing
@testable import OpenClawChatUI

/// One test per distinct reading-position rule; the viewport is 600 pt with no insets.
struct ChatReadingPositionTests {
    private static func geometry(offset: CGFloat, content: CGFloat) -> ChatReadingGeometry {
        ChatReadingGeometry(offsetY: offset, contentHeight: content, viewportHeight: 600, insetTop: 0, insetBottom: 0)
    }

    private static func row(_ key: ChatReadingRowKey, y: CGFloat, height: CGFloat = 100) -> ChatReadingRow {
        ChatReadingRow(key: key, frame: CGRect(x: 0, y: y, width: 390, height: height))
    }

    private static func layout(
        _ policy: inout ChatReadingPolicy,
        _ geometry: ChatReadingGeometry,
        interacting: Bool = false,
        rows: [ChatReadingRow] = [],
        top: ChatReadingRow? = nil) -> ChatReadingWrite?
    {
        policy.layout(
            geometry,
            interacting: interacting,
            row: { key in rows.first { $0.key == key } },
            topRow: { top })
    }

    private static func key() -> ChatReadingRowKey {
        .cell(.row(UUID()))
    }

    // MARK: Streaming

    @Test func `opening history at the bottom follows the next reply`() {
        var policy = ChatReadingPolicy()
        let row = Self.row(Self.key(), y: 400)
        #expect(Self.layout(&policy, Self.geometry(offset: 400, content: 1000), top: row) == nil)
        #expect(Self.layout(&policy, Self.geometry(offset: 400, content: 1100), rows: [row]) ==
            ChatReadingWrite(y: 500, reason: .follow))
    }

    @Test func `streaming while reading moves nothing`() {
        var policy = ChatReadingPolicy()
        let held = Self.row(Self.key(), y: 150, height: 200)
        policy.readerSettled(Self.geometry(offset: 200, content: 1000), topRow: held)
        #expect(Self.layout(&policy, Self.geometry(offset: 200, content: 1300), rows: [held]) == nil)
        #expect(policy.mode == nil)
    }

    @Test func `a growing answer leaves the paragraph still until it is replaced or rewraps`() {
        for final in [false, true] {
            var policy = ChatReadingPolicy()
            let key = ChatReadingRowKey.answerBlock(run: "run", block: "heading")
            var block = Self.row(key, y: 1100)
            block.answerTop = 900
            block.liveAnswerWidth = 390
            policy.readerSettled(Self.geometry(offset: 1000, content: 3000), topRow: block)
            block.frame.origin.y += 10
            let geometry = Self.geometry(offset: 1000, content: 3100)
            #expect(Self.layout(&policy, geometry, rows: [block]) == nil)
            // The final cell or a changed column width can genuinely rewrap the preceding text.
            block.liveAnswerWidth = final ? nil : 320
            #expect(Self.layout(&policy, geometry, rows: [block]) == ChatReadingWrite(y: 1010, reason: .anchor))
        }
    }

    @Test func `following never fights the reader's finger or fling`() {
        var policy = ChatReadingPolicy()
        #expect(Self.layout(&policy, Self.geometry(offset: 100, content: 1100), interacting: true) == nil)
    }

    // MARK: Send

    @Test func `explicit navigation to latest reaches the bottom`() {
        var policy = ChatReadingPolicy()
        policy.readerSettled(Self.geometry(offset: 0, content: 2000), topRow: nil)
        policy.setMode(.latest)
        #expect(Self.layout(&policy, Self.geometry(offset: 0, content: 2000)) ==
            ChatReadingWrite(y: 1400, reason: .follow))
    }

    @Test func `an explicit turn target sits above the composer`() {
        var policy = ChatReadingPolicy()
        let turnID = UUID()
        let turn = Self.row(.cell(.row(turnID)), y: 1200, height: 100)
        policy.setMode(.turn(turnID))
        // Not laid out yet: wait for the pass that places it.
        #expect(Self.layout(&policy, Self.geometry(offset: 0, content: 2000)) == nil)
        // Row bottom plus space for activity, less viewport height.
        #expect(Self.layout(&policy, Self.geometry(offset: 0, content: 2000), rows: [turn]) ==
            ChatReadingWrite(y: 796, reason: .turn))
        // The reply growing below keeps it there without another write.
        #expect(Self.layout(&policy, Self.geometry(offset: 796, content: 2400), rows: [turn]) == nil)
    }

    @Test func `a turn near the end is clamped to the bottom until the reply fills in`() {
        var policy = ChatReadingPolicy()
        let turnID = UUID()
        let turn = Self.row(.cell(.row(turnID)), y: 1200, height: 100)
        policy.setMode(.turn(turnID))
        #expect(Self.layout(&policy, Self.geometry(offset: 0, content: 1300), rows: [turn]) ==
            ChatReadingWrite(y: 700, reason: .turn))
    }

    // MARK: Disclosure

    @Test func `expanding a disclosure at the bottom while following holds the header`() {
        var policy = ChatReadingPolicy()
        let header = Self.row(Self.key(), y: 500)
        policy.disclosureWillToggle(Self.geometry(offset: 400, content: 1000), topRow: header)
        #expect(policy.mode == nil)
        // The row grows below the header across the animation: offset delta 0 on every pass.
        for content: CGFloat in [1080, 1200, 1300] {
            #expect(Self.layout(&policy, Self.geometry(offset: 400, content: content), rows: [header]) == nil)
        }
        // The bottom edge left the viewport: following does not resume.
        policy.disclosureDidSettle(Self.geometry(offset: 400, content: 1300))
        #expect(policy.mode == nil)
        #expect(Self.layout(&policy, Self.geometry(offset: 400, content: 1400), rows: [header]) == nil)
    }

    @Test func `collapsing a disclosure at the bottom holds the header and resumes following`() {
        var policy = ChatReadingPolicy()
        let header = Self.row(Self.key(), y: 500)
        policy.disclosureWillToggle(Self.geometry(offset: 400, content: 1000), topRow: header)
        // Content still taller than the viewport: no clamp, even with blank space below.
        #expect(Self.layout(&policy, Self.geometry(offset: 400, content: 900), rows: [header]) == nil)
        // The bottom edge is visible: following resumes, with no write of its own.
        policy.disclosureDidSettle(Self.geometry(offset: 400, content: 900))
        #expect(policy.mode == .latest)
    }

    @Test func `a disclosure collapsing below the viewport height clamps only to the top`() {
        var policy = ChatReadingPolicy()
        let header = Self.row(Self.key(), y: 450)
        policy.disclosureWillToggle(Self.geometry(offset: 400, content: 1000), topRow: header)
        #expect(Self.layout(&policy, Self.geometry(offset: 400, content: 560), rows: [header]) ==
            ChatReadingWrite(y: 0, reason: .anchor))
    }

    @Test func `a disclosure toggled while reading holds the header and does not resume following`() {
        var policy = ChatReadingPolicy()
        let header = Self.row(Self.key(), y: 300)
        policy.readerSettled(Self.geometry(offset: 200, content: 2000), topRow: header)
        policy.disclosureWillToggle(Self.geometry(offset: 200, content: 2000), topRow: header)
        #expect(Self.layout(&policy, Self.geometry(offset: 200, content: 2400), rows: [header]) == nil)
        policy.disclosureDidSettle(Self.geometry(offset: 1800, content: 2400))
        #expect(policy.mode == nil)
    }

    // MARK: Older page

    /// The harness's landing: List re-estimates rows above and compensates (-746 pt on offset and
    /// content) in the same pass the 2512 pt page arrives, mid-fling.
    @Test func `an older page landing mid-fling keeps the rows on screen still`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        policy.olderPageWillPrepend(Self.geometry(offset: 1177, content: 5000))
        #expect(policy.needsNextPass)
        // A frame of the fling before the rows land is the reader's.
        #expect(Self.layout(&policy, Self.geometry(offset: 1173, content: 5000), interacting: true) == nil)
        // A row at content y T was at screen T - 1173; it lands at T + 2512 - 746 and must stay.
        let landed = Self.layout(&policy, Self.geometry(offset: 427, content: 6766), interacting: true)
        #expect(landed == ChatReadingWrite(y: 1173 + 2512 - 746, reason: .prepend))
        // List compensating a row that self-sizes after the landing is not corrected again.
        #expect(Self.layout(&policy, Self.geometry(offset: 2939 + 744, content: 6766 + 744), interacting: true) ==
            nil)
    }

    @Test func `a settled prepend leaves later content changes alone`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        policy.olderPageWillPrepend(Self.geometry(offset: 1000, content: 5000))
        #expect(Self.layout(&policy, Self.geometry(offset: 1000, content: 7000)) ==
            ChatReadingWrite(y: 3000, reason: .prepend))
        for _ in 0..<ChatReadingPolicy.prependSettlePasses {
            #expect(Self.layout(&policy, Self.geometry(offset: 3000, content: 7000)) == nil)
        }
        #expect(policy.prepend == nil)
        #expect(!policy.needsNextPass)
        // A reply streaming in at the bottom afterwards moves nothing.
        let top = Self.row(Self.key(), y: 3050)
        #expect(Self.layout(&policy, Self.geometry(offset: 3000, content: 7400), rows: [top], top: top) == nil)
        #expect(Self.layout(&policy, Self.geometry(offset: 3000, content: 7800), rows: [top], top: top) == nil)
    }

    @Test func `a prepend that never lands is abandoned`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        policy.olderPageWillPrepend(Self.geometry(offset: 1000, content: 5000))
        for _ in 0..<ChatReadingPolicy.prependPassLimit {
            _ = Self.layout(&policy, Self.geometry(offset: 1000, content: 5000))
        }
        #expect(policy.prepend == nil)
    }

    @Test func `an older page while following holds nothing`() {
        var policy = ChatReadingPolicy()
        policy.olderPageWillPrepend(Self.geometry(offset: 0, content: 500))
        #expect(policy.prepend == nil)
        #expect(policy.mode == .latest)
    }

    // MARK: Width changes

    @Test func `a split sidebar or rotation keeps the top row at its screen Y`() {
        var policy = ChatReadingPolicy()
        let key = Self.key()
        policy.readerSettled(Self.geometry(offset: 1000, content: 4000), topRow: Self.row(key, y: 1100))
        // Narrower rows above it grew 400 pt.
        let relaid = Self.row(key, y: 1500, height: 140)
        #expect(Self.layout(&policy, Self.geometry(offset: 1000, content: 5000), rows: [relaid]) ==
            ChatReadingWrite(y: 1400, reason: .anchor))
    }

    // MARK: Finalization

    @Test(arguments: [false, true])
    func `finalization keeps the answer where the reader left it`(holdsParagraph: Bool) {
        var policy = ChatReadingPolicy()
        let key: ChatReadingRowKey = holdsParagraph ? .answerBlock(run: "run", block: "paragraph") : .answer("run")
        let before = Self.geometry(offset: 1000, content: 3000)
        var original = Self.row(key, y: holdsParagraph ? 1100 : 900)
        if holdsParagraph { original.answerTop = 900 }
        policy.readerSettled(before, topRow: original)
        // Tool rows settled above the answer. During the live/final swap the block may be absent.
        let finalGeometry = Self.geometry(offset: 1000, content: 2620)
        if holdsParagraph {
            let answer = Self.row(.answer("run"), y: 500)
            #expect(Self.layout(&policy, finalGeometry, rows: [answer]) == ChatReadingWrite(y: 600, reason: .anchor))
        }
        // A paragraph above the one being read wraps one more line (20 pt) in the final answer.
        let final = Self.row(key, y: holdsParagraph ? 720 : 500)
        #expect(Self.layout(&policy, finalGeometry, rows: [final]) ==
            ChatReadingWrite(y: holdsParagraph ? 620 : 600, reason: .anchor))
    }

    @Test func `rows changing during the reader's fling are left to List`() {
        var policy = ChatReadingPolicy()
        policy.readerSettled(
            Self.geometry(offset: 1000, content: 3000),
            topRow: Self.row(.answer("run"), y: 900, height: 1500))
        let final = Self.row(.answer("run"), y: 500, height: 1520)
        #expect(Self.layout(
            &policy,
            Self.geometry(offset: 1100, content: 2620),
            interacting: true,
            rows: [final]) == nil)
    }

    @Test func `a held row that leaves the List re-anchors without moving`() {
        var policy = ChatReadingPolicy()
        policy.readerSettled(Self.geometry(offset: 0, content: 2000), topRow: Self.row(Self.key(), y: 0))
        let next = Self.row(Self.key(), y: 120)
        #expect(Self.layout(&policy, Self.geometry(offset: 0, content: 2100), top: next) == nil)
        #expect(policy.anchor?.key == next.key)
    }

    // MARK: Jump, reader scroll

    @Test func `jump to latest is one unanimated write to the bottom`() {
        var policy = ChatReadingPolicy()
        policy.readerSettled(Self.geometry(offset: 0, content: 2000), topRow: Self.row(Self.key(), y: 0))
        #expect(policy.jumpToLatest(Self.geometry(offset: 0, content: 2000), animated: false) ==
            ChatReadingWrite(y: 1400, reason: .jump))
        #expect(policy.mode == .latest)
        #expect(policy.anchor == nil)
        #expect(policy.jump == nil)
    }

    @Test func `an animated jump glides to the end and following waits for it to land`() {
        var policy = ChatReadingPolicy()
        policy.readerSettled(Self.geometry(offset: 1000, content: 2000), topRow: Self.row(Self.key(), y: 1000))
        // 400 pt from the end, inside the glide's reach: it starts where the reader is.
        #expect(policy.jumpToLatest(Self.geometry(offset: 1000, content: 2000), animated: true) == nil)
        #expect(policy.mode == .latest)
        #expect(Self.layout(&policy, Self.geometry(offset: 1000, content: 2000)) == nil)
        let duration = policy.jump?.duration ?? 0
        // A first display tick cannot teleport by a line. Halfway, smoothstep has covered half the distance.
        let first = policy.jumpFrame(Self.geometry(offset: 1000, content: 2000), elapsed: duration / 20)
        let firstY = first?.y ?? 1000
        #expect(firstY > 1000 && firstY < 1004)
        let midway = policy.jumpFrame(Self.geometry(offset: firstY, content: 2000), elapsed: duration / 2)
        #expect(abs((midway?.y ?? 0) - 1200) < 0.01)
        // The reply grew 100 pt mid-glide: the glide lands on the new end.
        #expect(policy.jumpFrame(Self.geometry(offset: 1200, content: 2100), elapsed: duration) ==
            ChatReadingWrite(y: 1500, reason: .jump))
        #expect(policy.jump == nil)
        #expect(Self.layout(&policy, Self.geometry(offset: 1490, content: 2100)) ==
            ChatReadingWrite(y: 1500, reason: .follow))
    }

    @Test func `a far jump starts one and a half viewports above the end`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        #expect(policy.jumpToLatest(Self.geometry(offset: 0, content: 20000), animated: true) ==
            ChatReadingWrite(y: 18500, reason: .jump))
        #expect(policy.jump?.distance == 900)
    }

    @Test func `the reader's scroll ends a glide`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        _ = policy.jumpToLatest(Self.geometry(offset: 1000, content: 2000), animated: true)
        policy.setMode(nil)
        #expect(policy.jump == nil)
        #expect(policy.jumpFrame(Self.geometry(offset: 1000, content: 2000), elapsed: 0.1) == nil)
    }

    @Test func `the reader's scroll releases following and its end holds the top row`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        #expect(Self.layout(&policy, Self.geometry(offset: 900, content: 2000), interacting: true) == nil)
        let top = Self.row(Self.key(), y: 880)
        policy.readerSettled(Self.geometry(offset: 900, content: 2000), topRow: top)
        #expect(policy.mode == nil)
        #expect(policy.anchor == ChatReadingPolicy.Anchor(top, offsetY: 900))
    }

    // MARK: Row keys

    @Test func `the live cell and the final answer row share one key`() {
        let user = OpenClawChatMessage(
            role: "user",
            content: [.init(type: "text", text: "Request")],
            timestamp: 1,
            transcriptRunID: "run")
        let answer = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "Answer")],
            timestamp: 2,
            transcriptRunID: "run",
            phase: "final_answer")
        let live = ChatAssistantListCell.cells([ChatAssistantRunGroup(
            id: .run("run", user.id, 0),
            runID: "run",
            parts: [.row(.message(answer))],
            includesLive: true)][...])
        let final = ChatAssistantListCell.cells([ChatAssistantRunGroup(
            id: .run("run", user.id, 0),
            runID: "run",
            parts: [.row(.message(answer))])][...])
        // While live, an earlier reply keeps its own key and the live cell is the answer.
        #expect(ChatReadingRowKey(live[0]) == .cell(.row(answer.id)))
        #expect(ChatReadingRowKey(live[1]) == .answer("run"))
        #expect(ChatReadingRowKey(final[0]) == .answer("run"))
        let userCells = ChatAssistantListCell.cells(ChatAssistantRunGroup.build(
            ChatTranscriptRow.build(from: [user]),
            liveRunID: nil,
            hasLiveContent: false,
            searchActive: false)[...])
        #expect(userCells.map(ChatReadingRowKey.init) == [.cell(.row(user.id))])
    }
}
