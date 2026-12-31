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

    @Test func `streaming while following pins the bottom edge in the same pass`() {
        var policy = ChatReadingPolicy()
        #expect(Self.layout(&policy, Self.geometry(offset: 400, content: 1000)) == nil)
        #expect(Self.layout(&policy, Self.geometry(offset: 400, content: 1100)) ==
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

    private typealias Move = (offset: CGFloat, grows: CGFloat, pull: CGFloat, touching: Bool)

    /// The reader holds the end at 2,400 when a pill lowers it to 2,452.
    @Test(arguments: [
        ([], true),
        ([(2420, 0, -20, true), (2400, 0, 20, true)], true),
        ([(2360, 190, 0, true)], true),
        ([(2360, 0, 0, true), (2360, 190, 0, true)], true),
        ([(2380, 0, 20, true)], false),
        ([(2397, 0, 3, true)], false),
        ([(2480, 100, 20, true)], false),
        ([(2440, 0, -40, true), (2410, 0, 30, true), (2100, 0, 0, false)], false),
        ([(2500, 100, 0, false), (2480, 0, 0, false)], false),
        ([(2000, 0, 0, false)], false),
    ] as [([Move], Bool)])
    private func `a pill lowering the end keeps following only for a reader who stays`(
        moves: [Move], follows: Bool)
    {
        var policy = ChatReadingPolicy()
        var geometry = Self.geometry(offset: 2400, content: 3000)
        policy.observe(geometry, pull: 0, touching: true)
        geometry.insetBottom += 52
        policy.observe(geometry, pull: 0, touching: true)
        policy.setMode(nil)
        for move in moves {
            geometry.offsetY = move.offset
            geometry.contentHeight += move.grows
            policy.observe(geometry, pull: move.pull, touching: move.touching)
        }
        let top = Self.row(.answer("run"), y: 2500)
        policy.readerSettled(geometry, topRow: top)
        #expect((policy.mode == .latest) == follows)
        let write = Self.layout(&policy, geometry, rows: [top])
        #expect(write == (follows ? ChatReadingWrite(y: geometry.bottomOffset, reason: .follow) : nil))
    }

    @Test func `a reply that grew before the touch does not pull the reader to its end`() {
        var policy = ChatReadingPolicy()
        var geometry = Self.geometry(offset: 2400, content: 3000)
        policy.observeAtRest(geometry)
        geometry.contentHeight += 600
        policy.observeAtRest(geometry)
        policy.setMode(nil)
        geometry.offsetY = 2450
        policy.observe(geometry, pull: -50, touching: true)
        policy.readerSettled(geometry, topRow: Self.row(.answer("run"), y: 2500))
        #expect(policy.mode == nil)
    }

    @Test func `a pill arriving while the reader pulls past the end keeps following`() {
        var policy = ChatReadingPolicy()
        var geometry = Self.geometry(offset: 2400, content: 3000)
        policy.observe(geometry, pull: 0, touching: true)
        policy.setMode(nil)
        geometry.offsetY = 2410
        policy.observe(geometry, pull: -20, touching: true)
        geometry.insetBottom += 52
        policy.observe(geometry, pull: 0, touching: true)
        geometry.offsetY = 2400
        policy.observe(geometry, pull: 20, touching: true)
        policy.readerSettled(geometry, topRow: Self.row(.answer("run"), y: 2500))
        #expect(policy.mode == .latest)
    }

    @Test func `a short drag away from an unchanged end holds the reader's place`() {
        var policy = ChatReadingPolicy()
        var geometry = Self.geometry(offset: 2400, content: 3000)
        policy.observe(geometry, pull: 0, touching: true)
        policy.setMode(nil)
        geometry.offsetY = 2397
        policy.observe(geometry, pull: 3, touching: true)
        policy.readerSettled(geometry, topRow: Self.row(.answer("run"), y: 2500))
        #expect(policy.mode == nil)
    }

    @Test func `a second answer does not take the reader away from the first`() {
        var policy = ChatReadingPolicy()
        let id = UUID()
        var paragraph = Self.row(.answerBlock(run: "run", block: "opening"), y: 1100)
        paragraph.answerMessageID = id
        paragraph.answerTop = 900
        let geometry = Self.geometry(offset: 1000, content: 3000)
        policy.readerSettled(geometry, topRow: paragraph)
        let original = Self.row(.cell(.row(id)), y: 920)
        let next = Self.row(.answer("run"), y: 1300)
        #expect(Self.layout(&policy, geometry, rows: [original, next]) == ChatReadingWrite(y: 1020, reason: .anchor))
        #expect(policy.anchor?.key == original.key)

        let unrelated = policy.resumeAnswer("run", id: UUID())
        #expect(!unrelated)
        let resumed = policy.resumeAnswer("run", id: id)
        #expect(resumed)
        #expect(policy.anchor?.answerMessageID == id)
        let repeated = policy.resumeAnswer("run", id: id)
        #expect(!repeated)
        let corrected = Self.geometry(offset: 1020, content: 3000)
        var again = Self.row(.answer("run"), y: 940)
        again.answerMessageID = id
        #expect(Self.layout(&policy, corrected, rows: [again]) == ChatReadingWrite(y: 1040, reason: .anchor))

        policy.readerSettled(corrected, topRow: original)
        policy.olderPageWillPrepend(corrected, rows: [original])
        let prepending = policy.resumeAnswer("run", id: id)
        #expect(!prepending)
    }

    @Test func `following never fights the reader's finger or fling`() {
        var policy = ChatReadingPolicy()
        #expect(Self.layout(&policy, Self.geometry(offset: 100, content: 1100), interacting: true) == nil)
    }

    // MARK: Send

    @Test func `send with the keyboard up follows the new message at the bottom`() {
        var policy = ChatReadingPolicy()
        policy.readerSettled(Self.geometry(offset: 0, content: 2000), topRow: nil)
        policy.setMode(.latest)
        #expect(Self.layout(&policy, Self.geometry(offset: 0, content: 2000)) ==
            ChatReadingWrite(y: 1400, reason: .follow))
    }

    @Test func `send with the keyboard down puts the new turn's top at 18 percent`() {
        var policy = ChatReadingPolicy()
        let turnID = UUID()
        let turn = Self.row(.cell(.row(turnID)), y: 1200, height: 100)
        policy.setMode(.turn(turnID))
        // Not laid out yet: wait for the pass that places it.
        #expect(Self.layout(&policy, Self.geometry(offset: 0, content: 2000)) == nil)
        // 1200 - (600 - 100) * 0.18
        #expect(Self.layout(&policy, Self.geometry(offset: 0, content: 2000), rows: [turn]) ==
            ChatReadingWrite(y: 1110, reason: .turn))
        // The reply growing below keeps it there without another write.
        #expect(Self.layout(&policy, Self.geometry(offset: 1110, content: 2400), rows: [turn]) == nil)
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

    @Test func `an older page keeps the keyed row at its captured viewport position`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        let key = Self.key()
        let before = Self.row(key, y: 1250)
        policy.olderPageWillPrepend(Self.geometry(offset: 1173, content: 5000), rows: [before])
        #expect(policy.prepend != nil)
        // List changes both its offset and the row's content Y at insertion.
        let after = Self.row(key, y: 3016)
        let landed = Self.layout(&policy, Self.geometry(offset: 427, content: 6766), rows: [after])
        #expect(landed.map { after.frame.minY - $0.y } == before.frame.minY - 1173)
    }

    @Test(arguments: [44.0, 105.333])
    func cachedLastPageHoldsReadingPositionAtTop(removed: CGFloat) {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        let key = Self.key()
        let before = Self.row(key, y: 300)
        policy.olderPageWillPrepend(Self.geometry(offset: 0, content: 6000), rows: [before], finishesCachedPage: true)
        let after = Self.row(key, y: before.frame.minY - removed)
        let write = Self.layout(&policy, Self.geometry(offset: 0, content: 6000 - removed), rows: [after])
        #expect(abs((write?.y ?? 0) + removed) < 0.001)
        #expect(abs(policy.cachedPageTopRoom - removed) < 0.001)
        var duringDrag = ChatReadingGeometry(offsetY: -removed - 100, contentHeight: 6000 - removed,
                                             viewportHeight: 600, insetTop: 100 + removed, insetBottom: 0,
                                             roomTop: removed)
        let releasedAtRest = policy.releaseCachedPageRoomIfPastTop(duringDrag)
        #expect(!releasedAtRest)
        duringDrag.offsetY = -101
        let releasedInsideRoom = policy.releaseCachedPageRoomIfPastTop(duringDrag)
        #expect(!releasedInsideRoom)
        duringDrag.offsetY = -100
        let releasedAtBoundary = policy.releaseCachedPageRoomIfPastTop(duringDrag)
        #expect(releasedAtBoundary)
        #expect(policy.cachedPageTopRoom == 0)
    }

    @Test func `a rested prepend follows 438 points of late growth above the keyed row`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        let key = Self.key()
        let before = Self.row(key, y: 1182)
        policy.olderPageWillPrepend(Self.geometry(offset: 1000, content: 9000), rows: [before])
        let first = Self.layout(&policy, Self.geometry(offset: 1000, content: 11517),
                                rows: [Self.row(key, y: 5407)])
        #expect(first == ChatReadingWrite(y: 5225, reason: .prepend))
        let relaid = Self.row(key, y: 5845)
        let second = Self.layout(&policy, Self.geometry(offset: 5225, content: 11955), rows: [relaid])
        let viewportY = relaid.frame.minY - (second?.y ?? 5225)
        #expect(abs(viewportY - 182) <= 4)
    }

    @Test func `a page that lands with no captured rows still moves by the growth`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        // Nothing was laid out to capture before the insert.
        policy.olderPageWillPrepend(Self.geometry(offset: 1173, content: 9000), rows: [])
        #expect(policy.prepend != nil)
        #expect(Self.layout(&policy, Self.geometry(offset: 427, content: 13196)) ==
            ChatReadingWrite(y: 5369, reason: .prepend))
        // Later growth above is added on top; there is no row to seek.
        #expect(Self.layout(&policy, Self.geometry(offset: 5369, content: 13396)) ==
            ChatReadingWrite(y: 5569, reason: .prepend))
        #expect(policy.takePrependSeek() == nil)
        for _ in 0..<ChatReadingPolicy.prependSettlePasses {
            #expect(Self.layout(&policy, Self.geometry(offset: 5569, content: 13396)) == nil)
        }
        #expect(policy.takePrependSeek() == nil)
        #expect(policy.prepend == nil)
    }

    @Test func `a large prepend estimates an unmounted row, seeks it by id and then fine corrects`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        let key = Self.key()
        let before = Self.row(key, y: 1250)
        policy.olderPageWillPrepend(Self.geometry(offset: 1173, content: 9000), rows: [before])
        // Unmounted after the insert: first the captured offset plus the growth, no seek yet.
        #expect(Self.layout(&policy, Self.geometry(offset: 427, content: 13196)) ==
            ChatReadingWrite(y: 5369, reason: .prepend))
        #expect(policy.takePrependSeek() == nil)
        // Still unmounted at the estimate: seek once.
        #expect(Self.layout(&policy, Self.geometry(offset: 5369, content: 13196)) == nil)
        #expect(policy.takePrependSeek() == key)
        #expect(Self.layout(&policy, Self.geometry(offset: 5369, content: 13196)) == nil)
        #expect(policy.takePrependSeek() == nil)
        let realized = Self.row(key, y: 5508)
        let correction = Self.layout(&policy, Self.geometry(offset: 5508, content: 13258), rows: [realized])
        #expect(correction.map { realized.frame.minY - $0.y } == 77)
    }

    /// Seen on a device: the keyed row unmounted on the first pass after the insert, List left
    /// the offset at the top of the new page and the seek by id moved nothing.
    @Test func `an unmounted anchor with a no-op seek still lands within 4 points`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        let key = Self.key()
        let neighbor = Self.key()
        policy.olderPageWillPrepend(
            Self.geometry(offset: 0, content: 22752),
            rows: [Self.row(key, y: 182), Self.row(neighbor, y: 300)])
        let grown: CGFloat = 25611.33
        let estimate = Self.layout(&policy, Self.geometry(offset: 0, content: grown))
        #expect(estimate == ChatReadingWrite(y: grown - 22752, reason: .prepend))
        var offset = estimate?.y ?? 0
        // The seek is requested and does nothing; the offset stays at the estimate.
        #expect(Self.layout(&policy, Self.geometry(offset: offset, content: grown)) == nil)
        #expect(policy.takePrependSeek() == key)
        // 438 pt of late growth above it. List lays the row out only near the viewport; one fine
        // correction then holds it.
        let laidOut = Self.row(key, y: 182 + grown - 22752 + 438)
        let content = grown + 438
        for _ in 0...ChatReadingPolicy.prependSettlePasses + 1 {
            let near = laidOut.frame.maxY > offset - 600 && laidOut.frame.minY < offset + 1200
            if let write = Self.layout(
                &policy, Self.geometry(offset: offset, content: content), rows: near ? [laidOut] : [])
            {
                offset = write.y
            }
            _ = policy.takePrependSeek()
        }
        #expect(abs(laidOut.frame.minY - offset - 182) <= 4)
        #expect(policy.prepend == nil)
    }

    @Test func `an anchor that never mounts settles at the height estimate`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        policy.olderPageWillPrepend(Self.geometry(offset: 0, content: 22752), rows: [Self.row(Self.key(), y: 182)])
        #expect(Self.layout(&policy, Self.geometry(offset: 0, content: 25611)) ==
            ChatReadingWrite(y: 2859, reason: .prepend))
        for _ in 0...ChatReadingPolicy.prependSettlePasses + 1 {
            #expect(Self.layout(&policy, Self.geometry(offset: 2859, content: 25611)) == nil)
            _ = policy.takePrependSeek()
        }
        #expect(policy.prepend == nil)
    }

    @Test func `a mounted neighbor holds the page when the reading row is unmounted`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        let neighbor = Self.key()
        policy.olderPageWillPrepend(
            Self.geometry(offset: 0, content: 9000),
            rows: [Self.row(Self.key(), y: 182), Self.row(neighbor, y: 400)])
        let landed = Self.layout(&policy, Self.geometry(offset: 0, content: 12000),
                                 rows: [Self.row(neighbor, y: 3450)])
        #expect(landed == ChatReadingWrite(y: 3050, reason: .prepend))
        #expect(policy.takePrependSeek() == nil)
    }

    @Test func `a row the older page re-identifies is found again by the messages it shows`() {
        let reader = Self.key(), renamed = Self.key(), kept = Self.key(), other = Self.key()
        let renames = ChatPrependIdentity.renames(
            captured: [reader: ["message:a", "call:1"], kept: ["message:k"], other: ["message:x"]],
            current: [
                (key: Self.key(), members: ["message:a"]),
                (key: renamed, members: ["message:z", "message:a", "call:1"]),
                (key: kept, members: ["message:k"]),
            ])
        // The most shared messages win; a surviving key and a row with no shared message stay as they are.
        #expect(renames == [reader: renamed])
    }

    @Test func `a re-identified row that ties on a reused tool call keeps its key`() {
        let reader = Self.key()
        let renames = ChatPrependIdentity.renames(
            captured: [reader: ["message:r", "call:c"]],
            current: [
                (key: Self.key(), members: ["message:p", "call:c"]),
                (key: Self.key(), members: ["message:q", "call:c"]),
            ])
        // Two rows share only the reused call ID: neither is the reader's row.
        #expect(renames.isEmpty)
    }

    @Test func `rows merged into one cell are held by their own former keys`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        let primary = Self.key(), neighbor = Self.key(), merged = Self.key()
        policy.olderPageWillPrepend(
            Self.geometry(offset: 0, content: 5000),
            rows: [Self.row(primary, y: 182, height: 40), Self.row(neighbor, y: 300)])
        policy.renamePrependAnchors([primary: merged, neighbor: merged])
        // Only the neighbor's old cell is still laid out, 1000 pt lower. It holds by its own capture,
        // not by the reader's row 118 pt above it.
        #expect(Self.layout(&policy, Self.geometry(offset: 0, content: 6000), rows: [Self.row(neighbor, y: 1300)]) ==
            ChatReadingWrite(y: 1000, reason: .prepend))
    }

    /// Seen on a device: the reader's row was an activity run. The older page carried
    /// earlier calls of the same run, which renamed the row. Every pass read the captured key as
    /// unmounted, the growth estimate fell short of the real shift and the seek named a row that no
    /// longer existed, so the page settled away from the reader.
    @Test func `a re-identified reading row is sought under its new key and lands within 4 points`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        let captured = Self.key(), renamed = Self.key(), neighbor = Self.key()
        let members: [ChatReadingRowKey: Set<String>] = [captured: ["message:a", "message:b"], neighbor: ["message:n"]]
        policy.olderPageWillPrepend(
            Self.geometry(offset: 0, content: 26422),
            rows: [Self.row(captured, y: 182, height: 300), Self.row(neighbor, y: 482)])
        // List's estimated heights put 7900 pt above the row but report only 6121 pt of growth.
        let content: CGFloat = 32543
        let shift: CGFloat = 7900
        let rows = [Self.row(renamed, y: 182 + shift, height: 300), Self.row(neighbor, y: 482 + shift)]
        let current: [(key: ChatReadingRowKey, members: Set<String>)] = [
            (key: renamed, members: ["message:earlier", "message:a", "message:b"]),
            (key: neighbor, members: ["message:n"]),
        ]
        var offset: CGFloat = 0
        for _ in 0...ChatReadingPolicy.prependPassLimit {
            guard policy.prepend != nil else { break }
            policy.renamePrependAnchors(ChatPrependIdentity.renames(captured: members, current: current))
            // List lays a row out only near the viewport.
            let near = rows.filter { $0.frame.maxY > offset - 600 && $0.frame.minY < offset + 1200 }
            if let write = Self.layout(&policy, Self.geometry(offset: offset, content: content), rows: near) {
                offset = write.y
            }
            // ScrollViewReader finds only a row that exists; the old key names nothing.
            if let seek = policy.takePrependSeek(), let target = rows.first(where: { $0.key == seek }) {
                offset = target.frame.minY
            }
        }
        #expect(abs(182 + shift - offset - 182) <= 4)
        #expect(policy.prepend == nil)
    }

    @Test func `a reading row renamed after its seek is sought again under the new key`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        let captured = Self.key(), renamed = Self.key()
        policy.olderPageWillPrepend(Self.geometry(offset: 0, content: 9000), rows: [Self.row(captured, y: 182)])
        #expect(Self.layout(&policy, Self.geometry(offset: 0, content: 12000)) ==
            ChatReadingWrite(y: 3000, reason: .prepend))
        #expect(Self.layout(&policy, Self.geometry(offset: 3000, content: 12000)) == nil)
        #expect(policy.takePrependSeek() == captured)
        policy.renamePrependAnchors([captured: renamed])
        #expect(Self.layout(&policy, Self.geometry(offset: 3000, content: 12000)) == nil)
        #expect(policy.takePrependSeek() == renamed)
    }

    /// Seen on a device: a neighbor held the page (-132 to 6540) and then read
    /// unmounted for a pass while List re-estimated the new rows smaller than at capture. The estimate
    /// from the capture (-132 plus negative growth) threw the reader back to the top; the seek then
    /// moved List to the row (7728) and a later capture-based estimate pulled it away again (1234).
    @Test func `an estimate after a dropped hold never moves back and keeps where the seek put the row`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        let captured = Self.key(), renamed = Self.key(), neighbor = Self.key()
        policy.olderPageWillPrepend(
            Self.geometry(offset: -132, content: 41014),
            rows: [Self.row(captured, y: 50, height: 300), Self.row(neighbor, y: 400)])
        policy.renamePrependAnchors([captured: renamed])
        // The neighbor holds the page.
        #expect(Self.layout(&policy, Self.geometry(offset: -132, content: 39906),
                            rows: [Self.row(neighbor, y: 7072)]) == ChatReadingWrite(y: 6540, reason: .prepend))
        // It drops out for a pass: estimate from the hold, never above it.
        let estimate = Self.layout(&policy, Self.geometry(offset: 6540, content: 40564))
        #expect(estimate == ChatReadingWrite(y: 7198, reason: .prepend))
        var offset = estimate?.y ?? 0
        #expect(offset >= 6540)
        // Still unmounted at the estimate: seek the renamed row; List puts its top at the viewport top.
        #expect(Self.layout(&policy, Self.geometry(offset: offset, content: 40564)) == nil)
        #expect(policy.takePrependSeek() == renamed)
        offset = 7728
        // List's markers lag the jump for two passes while it compensates 1332 pt sizing above the
        // row, then 484 pt grows below it. Nothing may move the row away.
        #expect(Self.layout(&policy, Self.geometry(offset: offset, content: 40564)) == nil)
        offset = 9060
        #expect(Self.layout(&policy, Self.geometry(offset: offset, content: 41896)) == nil)
        #expect(Self.layout(&policy, Self.geometry(offset: offset, content: 42380)) == nil)
        // The row mounts where List placed it and one fine correction holds it at 182.
        let placed = Self.row(renamed, y: 9060, height: 300)
        for _ in 0...ChatReadingPolicy.prependSettlePasses + 1 {
            guard policy.prepend != nil else { break }
            let near = placed.frame.maxY > offset - 600 && placed.frame.minY < offset + 1200
            let geometry = Self.geometry(offset: offset, content: 42380)
            if let write = Self.layout(&policy, geometry, rows: near ? [placed] : []) {
                #expect(write.y >= 6540)
                offset = write.y
            }
            _ = policy.takePrependSeek()
        }
        #expect(abs(placed.frame.minY - offset - 182) <= 4)
        #expect(policy.prepend == nil)
    }

    /// List re-estimating the new rows smaller than at capture is not the reader's row moving up.
    @Test func `an estimate never goes above the captured offset when content height shrinks`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        policy.olderPageWillPrepend(Self.geometry(offset: 1000, content: 20000), rows: [Self.row(Self.key(), y: 1182)])
        #expect(Self.layout(&policy, Self.geometry(offset: 1400, content: 19500)) ==
            ChatReadingWrite(y: 1000, reason: .prepend))
    }

    /// A touch on the first frame after the insert began on the screen from before it: the frame
    /// still gets its correction, then the finger owns the offset.
    @Test func `a new gesture owns the offset after the first corrected frame of a landing`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        let key = Self.key()
        policy.olderPageWillPrepend(
            Self.geometry(offset: 1173, content: 5000), rows: [Self.row(key, y: 1250)])
        #expect(Self.layout(&policy, Self.geometry(offset: 427, content: 6766), interacting: true) ==
            ChatReadingWrite(y: 2939, reason: .prepend))
        #expect(policy.prepend == nil)
    }

    /// Seen on a device: a neighbor held the page during a stall with no display
    /// frames, estimates followed, and the primary first mounted 742.7 pt low (897.7 against 155) in
    /// the first shown frame. The finger had come down during the stall, and that pass canceled
    /// without correcting to the primary.
    @Test func `the primary is corrected in the first shown frame even under a stall touch`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        let primary = Self.key(), neighbor = Self.key()
        policy.olderPageWillPrepend(
            Self.geometry(offset: -105, content: 9804),
            rows: [Self.row(primary, y: 50, height: 300), Self.row(neighbor, y: 350)])
        func pass(
            _ offset: CGFloat,
            _ content: CGFloat,
            touch: Bool,
            frame: Bool,
            _ rows: [ChatReadingRow]) -> ChatReadingWrite?
        {
            policy.layout(Self.geometry(offset: offset, content: content), interacting: touch, observedFrame: frame,
                          row: { key in rows.first { $0.key == key } }, topRow: { nil })
        }
        // Layout passes inside the stall, no frame shown: neighbor hold, then estimates.
        #expect(pass(-105, 18478, touch: false, frame: false, [Self.row(neighbor, y: 9023.67)]) ==
            ChatReadingWrite(y: 8568.67, reason: .prepend))
        #expect(pass(8568.67, 19814.67, touch: false, frame: false, []).map { abs($0.y - 9905.34) < 0.01 } == true)
        #expect(pass(9905.34, 20703.33, touch: false, frame: false, []).map { abs($0.y - 10794) < 0.01 } == true)
        // First shown frame: the finger is already down and the primary has mounted at 897.7.
        let write = pass(10794, 21084.67, touch: true, frame: true, [Self.row(primary, y: 10794 + 897.67, height: 300)])
        #expect(write.map { abs(10794 + 897.67 - $0.y - 155) < 0.01 } == true)
        // From here the finger owns the scroll.
        #expect(policy.prepend == nil)
    }

    /// Seen on a device: the older page brought the reader's turn
    /// start, so their row joined a run as its answer and was re-keyed. For three passes the row only
    /// answered to its former key (its cell still carried the old marker); the policy held a
    /// neighbor instead, whose distance to the row's text had changed (the cell grew 46 pt below the
    /// text and lost 12 pt of spacing above it), then estimated, then snapped the cell top to 182
    /// when the new key mounted. The text moved a few lines. Held by its content under the
    /// former key, the text never leaves its screen Y.
    @Test func `a re-keyed row is held by its content under its former key`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        let captured = Self.key(), renamed = Self.key(), neighbor = Self.key()
        var before = Self.row(captured, y: 50, height: 300)
        before.contentTop = 62
        var below = Self.row(neighbor, y: 354)
        below.contentTop = 354
        policy.olderPageWillPrepend(Self.geometry(offset: -132, content: 17680), rows: [before, below])
        policy.renamePrependAnchors([captured: renamed])
        // All growth is above the row; its text now starts at the cell top and the neighbor sits
        // 338 pt below the text (292 before the page).
        func rows(_ content: CGFloat, key: ChatReadingRowKey) -> [ChatReadingRow] {
            let text = 62 + content - 17680
            var row = Self.row(key, y: text, height: 334)
            row.contentTop = text
            var next = Self.row(neighbor, y: text + 338)
            next.contentTop = text + 338
            return [row, next]
        }
        var offset: CGFloat = -132
        let passes: [(CGFloat, ChatReadingRowKey)] = [
            (23123, captured), (23929, captured), (24247.67, captured), (24713.67, renamed),
        ]
        for (content, key) in passes {
            if let write = Self.layout(&policy, Self.geometry(offset: offset, content: content),
                                       rows: rows(content, key: key))
            {
                offset = write.y
            }
            // Every pass leaves the reader's text where they saw it.
            #expect(abs(62 + content - 17680 - offset - 194) <= 4)
        }
        for _ in 0...ChatReadingPolicy.prependSettlePasses + 1 where policy.prepend != nil {
            if let write = Self.layout(&policy, Self.geometry(offset: offset, content: 24713.67),
                                       rows: rows(24713.67, key: renamed))
            {
                offset = write.y
            }
        }
        #expect(abs(62 + 24713.67 - 17680 - offset - 194) <= 4)
        #expect(policy.prepend == nil)
    }

    /// The renamed answer's cell lost the spacing above the text: its content, not its top, returns.
    @Test func `a landing holds the row's content when its cell chrome changes`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        let key = Self.key()
        var before = Self.row(key, y: 182)
        before.contentTop = 194
        policy.olderPageWillPrepend(Self.geometry(offset: 0, content: 9000), rows: [before])
        var after = Self.row(key, y: 3182)
        after.contentTop = 3182
        #expect(Self.layout(&policy, Self.geometry(offset: 0, content: 12000), rows: [after]) ==
            ChatReadingWrite(y: 2988, reason: .prepend))
    }

    /// Seen on a device: the reader's row and the two rows below it merged into one
    /// answer cell. The first pass could only hold a further neighbor, and List then sized the new
    /// rows above (content 6358 -> 9251 -> 9799) inside the same commit, so the merged cell first
    /// measured 1018 pt low and then 141 pt low. Those writes are never drawn; the cell's content,
    /// which starts with the reader's row because the reader's row was the topmost captured row,
    /// lands back where the reader's text was (screen 188 = 182 + 6).
    @Test func `rows that merge into the reader's cell land on the reader's text`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        let primary = Self.key(), below = Self.key(), lower = Self.key(), further = Self.key()
        let merged = ChatReadingRowKey.answer("run")
        func captured(_ key: ChatReadingRowKey, screen: CGFloat, height: CGFloat, inset: CGFloat) -> ChatReadingRow {
            var row = Self.row(key, y: screen - 132, height: height)
            row.contentTop = screen - 132 + inset
            return row
        }
        let start = Self.geometry(offset: -132, content: 6357.67)
        policy.olderPageWillPrepend(start, rows: [
            captured(primary, screen: 182, height: 40, inset: 6),
            captured(below, screen: 222, height: 120, inset: 6),
            captured(lower, screen: 342, height: 120, inset: 6),
            captured(further, screen: 500, height: 100, inset: 6),
        ])
        let renames = ChatPrependIdentity.renames(
            captured: [
                primary: ["message:M", "call:c1"],
                below: ["message:R1", "call:c1"],
                lower: ["message:R2", "call:c2"],
                further: ["message:X"],
            ],
            current: [
                (key: merged, members: ["message:M", "call:c1", "call:c2"]),
                (key: further, members: ["message:X"]),
            ])
        #expect(renames == [primary: merged, below: merged, lower: merged])
        policy.renamePrependAnchors(renames)
        func cell(_ screen: CGFloat, offset: CGFloat) -> ChatReadingRow {
            var row = Self.row(merged, y: screen + offset, height: 65)
            row.contentTop = screen + offset + 10
            return row
        }
        // Pass 1: only the further neighbor is laid out.
        var further1 = Self.row(further, y: 4515 + 500, height: 100)
        further1.contentTop = 4515 + 506
        #expect(Self.layout(&policy, Self.geometry(offset: -132, content: 6357.67), rows: [further1]) ==
            ChatReadingWrite(y: 4515, reason: .prepend))
        // Pass 2: the merged cell mounts 1018 pt below the reader's place.
        let pass2 = Self.layout(&policy, Self.geometry(offset: 4515, content: 9250.67),
                                rows: [cell(1199.67, offset: 4515)])
        #expect(pass2.map { abs($0.y - 5536.67) <= 0.01 } == true)
        // Pass 3: List sized more rows above; 141 pt low.
        let pass3 = Self.layout(&policy, Self.geometry(offset: 5536.67, content: 9799),
                                rows: [cell(323, offset: 5536.67)])
        #expect(pass3.map { abs($0.y - 5681.67) <= 0.01 } == true)
        let offset: CGFloat = 5681.67
        for _ in 0...ChatReadingPolicy.prependSettlePasses + 1 where policy.prepend != nil {
            #expect(Self.layout(&policy, Self.geometry(offset: offset, content: 9799),
                                rows: [cell(178, offset: offset)]) == nil)
        }
        #expect(policy.prepend == nil)
        // The reader's text: captured at 188 on screen, now at 178 + 10.
        #expect(abs(cell(178, offset: offset).contentTop! - offset - 188) <= 0.01)
    }

    @Test func `the nearest mounted neighbor holds the page`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        let near = Self.key(), far = Self.key()
        policy.olderPageWillPrepend(
            Self.geometry(offset: 0, content: 9000),
            rows: [Self.row(Self.key(), y: 182), Self.row(far, y: 500), Self.row(near, y: 300)])
        // The rows between them grew 200 pt: the far one's frame says 3200, the near one's 3000.
        #expect(Self.layout(&policy, Self.geometry(offset: 0, content: 12000),
                            rows: [Self.row(far, y: 3700), Self.row(near, y: 3300)]) ==
            ChatReadingWrite(y: 3000, reason: .prepend))
    }

    /// Seen on a device: the insert blocked the main thread for 210 ms and the reader
    /// touched down during it (tracking true on the first frame, not the pull's tail: dragging and
    /// decelerating were false at publish). The first pass saw the touch and canceled with no write,
    /// although the reader's row was laid out 7350 pt down; the reader was left at the top.
    @Test func `a touch during the insert stall still gets the one landing write`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        let key = Self.key()
        policy.olderPageWillPrepend(Self.geometry(offset: -105, content: 12165), rows: [Self.row(key, y: 50)])
        let landed = Self.layout(&policy, Self.geometry(offset: -105, content: 12165), interacting: true,
                                 rows: [Self.row(key, y: 7400)])
        #expect(landed == ChatReadingWrite(y: 7245, reason: .prepend))
        // The finger owns the scroll from here.
        #expect(policy.prepend == nil)
        #expect(Self.layout(&policy, Self.geometry(offset: 7245, content: 17377), interacting: true,
                            rows: [Self.row(key, y: 7400)]) == nil)
    }

    @Test func `a touch after the landing write only cancels`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        let key = Self.key()
        policy.olderPageWillPrepend(Self.geometry(offset: 0, content: 9000), rows: [Self.row(key, y: 182)])
        #expect(Self.layout(&policy, Self.geometry(offset: 0, content: 12000), rows: [Self.row(key, y: 3182)]) ==
            ChatReadingWrite(y: 3000, reason: .prepend))
        #expect(Self.layout(&policy, Self.geometry(offset: 3000, content: 12300), interacting: true,
                            rows: [Self.row(key, y: 3482)]) == nil)
        #expect(policy.prepend == nil)
    }

    @Test func `a settled prepend leaves later content changes alone`() {
        var policy = ChatReadingPolicy()
        policy.setMode(nil)
        let key = Self.key()
        policy.olderPageWillPrepend(Self.geometry(offset: 1000, content: 5000), rows: [Self.row(key, y: 1050)])
        #expect(Self.layout(&policy, Self.geometry(offset: 1000, content: 7000), rows: [Self.row(key, y: 3050)]) ==
            ChatReadingWrite(y: 3000, reason: .prepend))
        #expect(policy.prepend != nil)
        for _ in 0..<ChatReadingPolicy.prependSettlePasses {
            #expect(Self.layout(&policy, Self.geometry(offset: 3000, content: 7000),
                                rows: [Self.row(key, y: 3050)]) == nil)
        }
        #expect(policy.prepend == nil)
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

    @Test(arguments: [false, true])
    func `a lone Working row does not take the reader to the end`(holdsParagraph: Bool) {
        var policy = ChatReadingPolicy()
        let key: ChatReadingRowKey = holdsParagraph ? .answerBlock(run: "run", block: "paragraph") : .answer("run")
        let geometry = Self.geometry(offset: 1000, content: 3000)
        var reading = Self.row(key, y: holdsParagraph ? 1100 : 900)
        if holdsParagraph { reading.answerTop = 900 }
        policy.readerSettled(geometry, topRow: reading)
        var working = Self.row(.answer("run"), y: 2950, height: 44)
        working.showsOnlyWorking = true
        #expect(Self.layout(&policy, geometry, rows: [working], top: working) == nil)
        #expect(policy.anchor?.key == key)
        let final = Self.row(key, y: holdsParagraph ? 720 : 520)
        #expect(Self.layout(&policy, Self.geometry(offset: 1000, content: 2620), rows: [final]) ==
            ChatReadingWrite(y: 620, reason: .anchor))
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

    @Test func `the same saved message becomes the answer without moving the reader`() {
        let id = UUID()
        let geometry = Self.geometry(offset: 400, content: 2000)
        let original = Self.row(.cell(.row(id)), y: 510)
        var policy = ChatReadingPolicy()
        policy.readerSettled(geometry, topRow: original)
        let unrelated = policy.resumeAnswer("run", id: UUID())
        #expect(!unrelated)
        let resumed = policy.resumeAnswer("run", id: id)
        #expect(resumed)
        let repeated = policy.resumeAnswer("run", id: id)
        #expect(!repeated)
        let moved = Self.row(.answer("run"), y: 635)
        #expect(Self.layout(&policy, geometry, rows: [moved]) == ChatReadingWrite(y: 525, reason: .anchor))

        policy.readerSettled(geometry, topRow: original)
        policy.olderPageWillPrepend(geometry, rows: [original])
        let prepending = policy.resumeAnswer("run", id: id)
        #expect(!prepending)
    }

    @Test func `a held row that leaves the List re-anchors without moving`() {
        var policy = ChatReadingPolicy()
        policy.readerSettled(Self.geometry(offset: 0, content: 2000), topRow: Self.row(Self.key(), y: 0))
        let next = Self.row(Self.key(), y: 120)
        #expect(Self.layout(&policy, Self.geometry(offset: 0, content: 2100), top: next) == nil)
        #expect(policy.anchor?.key == next.key)
    }

    @Test func `a reply's unmounted original is brought under the header from a held place`() {
        var policy = ChatReadingPolicy()
        let held = Self.row(Self.key(), y: 1500)
        policy.readerSettled(Self.geometry(offset: 1500, content: 3000), topRow: held)
        let original = Self.row(Self.key(), y: 700)
        policy.seek(original.key)
        // The list scrolls to the original while the row the reader left is still mounted.
        #expect(Self.layout(&policy, Self.geometry(offset: 1500, content: 3000), rows: [held], top: held) == nil)
        #expect(Self.layout(&policy, Self.geometry(offset: 900, content: 3000), rows: [held, original], top: held) ==
            ChatReadingWrite(y: 692, reason: .jump))
        #expect(Self.layout(&policy, Self.geometry(offset: 692, content: 3000), rows: [held, original]) == nil)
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
        let midway = policy.jumpFrame(Self.geometry(offset: 1000, content: 2000), elapsed: duration / 2)
        #expect(midway == ChatReadingWrite(y: 1350, reason: .jump))
        // The reply grew 100 pt mid-glide: the glide lands on the new end.
        #expect(policy.jumpFrame(Self.geometry(offset: 1350, content: 2100), elapsed: duration) ==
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
