import CoreGraphics
import Foundation
#if os(iOS)
import SwiftUI
import UIKit
#endif

/// A transcript List row the reading position can hold.
enum ChatReadingRowKey: Hashable {
    case cell(ChatAssistantListCell.ID)
    case livePart(ObjectIdentifier)
    /// A run's answer: the live cell while it streams, then the final answer row replacing it.
    /// Finalization is a delete plus an insert, so only this shared key keeps the reader on it.
    case answer(String)
    case answerBlock(run: String, block: String)

    var canShowWorking: Bool {
        switch self {
        case .cell(.live), .livePart, .answer: true
        default: false
        }
    }

    var answerRun: String? {
        if case let .answer(run) = self { return run }
        return nil
    }

    init(_ cell: ChatAssistantListCell) {
        if let runID = cell.group.runID, !cell.hasLaterAnswer {
            if cell.part == nil {
                self = .answer(runID)
                return
            }
            // While the run is live its earlier replies keep their own keys; the live cell is the answer.
            if !cell.group.includesLive, case let .row(row) = cell.part, row.id == cell.group.answerID {
                self = .answer(runID)
                return
            }
        }
        self = .cell(cell.id)
    }
}

/// The transcript scroller as the policy sees it, in content coordinates.
struct ChatReadingGeometry: Equatable {
    var offsetY: CGFloat
    var contentHeight: CGFloat
    var viewportHeight: CGFloat
    var insetTop: CGFloat
    /// The scroller's whole bottom inset, including `floorInset`.
    var insetBottom: CGFloat
    /// Room under the content kept for a sent turn's reply (`ChatReadingPolicy.floor`); part of
    /// `insetBottom` but not of the visible area.
    var floorInset: CGFloat = 0
    var roomTop: CGFloat = 0

    var topOffset: CGFloat {
        -self.insetTop
    }

    var bottomOffset: CGFloat {
        max(self.topOffset, self.contentHeight - self.viewportHeight + self.insetBottom)
    }

    /// Use the same half-point tolerance as offset writes, including the composer's adjusted inset.
    var isAtBottom: Bool {
        self.offsetY >= self.bottomOffset - 0.5
    }

    /// The composer, keyboard and safe area: the bottom inset the reader cannot see through.
    var baseInsetBottom: CGFloat {
        self.insetBottom - self.floorInset
    }

    var visibleMinY: CGFloat {
        self.offsetY + self.insetTop
    }

    var visibleMaxY: CGFloat {
        self.offsetY + self.viewportHeight - self.baseInsetBottom
    }

    func clamped(_ y: CGFloat) -> CGFloat {
        min(max(y, self.topOffset), self.bottomOffset)
    }
}

/// One laid-out List row: its key and its committed layout frame.
struct ChatReadingRow: Equatable {
    var key: ChatReadingRowKey
    var frame: CGRect
    var answerMessageID: UUID?
    var answerTop: CGFloat?
    var liveAnswerWidth: CGFloat?
    var showsOnlyWorking = false
    /// Top of the row's own content in content coordinates, inside the cell's spacing and run frame.
    /// A row joining a run on an older page changes that chrome but not where its text sits.
    var contentTop: CGFloat?
}

/// Where a sent turn rests while its reply begins.
enum ChatSentTurnRest: Equatable {
    /// Keyboard down: the turn's top at `ChatReadingPolicy.turnAnchor` of the visible height, with
    /// the rest of the screen kept for the reply.
    case anchor
    /// Keyboard up: the turn's bottom `reserve` above the composer, room for the reply's first row.
    case aboveComposer(reserve: CGFloat)
}

/// The send's springs. `rise` moves the offset and the bubble's height; `slide` the bubble's
/// sideways move, faster, so the path bends to the trailing side first like the reference.
struct ChatSendMotion: Equatable {
    static let rise = ChatSendMotion(response: 0.34, dampingFraction: 0.88)
    static let slide = ChatSendMotion(response: 0.24, dampingFraction: 1)
    /// Past this the spring is within a tenth of a point on any phone travel; it ends exactly there.
    static let settle: TimeInterval = 0.55

    var response: TimeInterval
    var dampingFraction: Double

    /// 0 at rest, 1 at the target, starting with no velocity.
    func progress(_ elapsed: TimeInterval) -> CGFloat {
        guard elapsed > 0 else { return 0 }
        guard elapsed < Self.settle else { return 1 }
        let omega = 2 * Double.pi / self.response
        let zeta = self.dampingFraction
        let decay = exp(-zeta * omega * elapsed)
        if zeta >= 1 { return CGFloat(1 - (1 + omega * elapsed) * decay) }
        let damped = omega * (1 - zeta * zeta).squareRoot()
        return CGFloat(1 - decay * (cos(damped * elapsed) + zeta * omega / damped * sin(damped * elapsed)))
    }
}

struct ChatReadingWrite: Equatable {
    enum Reason: Equatable {
        case follow
        case turn
        case anchor
        case prepend
        case jump
    }

    var y: CGFloat
    var reason: Reason
}

/// Where the transcript's reading position goes for each event (event + state -> target offset).
/// The only producer of transcript offsets on iOS; `ChatReadingPosition` applies its writes.
///
/// Modes (`ScrollFollowTarget?`): `.latest` follows the bottom edge, `.turn(id)` holds a sent
/// turn's top at 18% of the viewport, `nil` reads: the row at the top of the viewport stays at
/// its screen Y.
///
/// List itself writes the offset too: it compensates rows that self-size above the viewport, and
/// around a prepend it re-estimates the rows above and compensates that (a -746 then +744 pt pair
/// in the harness). So every correction is measured in screen space or from the end of the
/// content, both of which List's compensation leaves unchanged, never from a row's content
/// position alone, which would count List's compensation twice.
struct ChatReadingPolicy {
    static let turnAnchor: CGFloat = 0.18
    /// Space between the top inset and a row brought into view.
    static let revealGap: CGFloat = 8
    /// Layout passes a prepend may wait for its rows before it is abandoned.
    static let prependPassLimit = 30
    /// Passes after the rows land that still hold the position while List settles their sizes.
    static let prependSettlePasses = 18

    struct Anchor: Equatable {
        var key: ChatReadingRowKey
        /// Row top in content coordinates.
        var top: CGFloat
        var answerMessageID: UUID?
        var answerTop: CGFloat?
        var liveAnswerWidth: CGFloat?
        var contentTop: CGFloat?
        /// Offset when `top` was measured: `top - offsetY` is the row's screen Y.
        var offsetY: CGFloat
        /// The key this anchor was captured under, once an older page renamed its row. The laid-out
        /// cell can still carry that key for a few passes; that cell is still this anchor's row.
        var formerKey: ChatReadingRowKey?

        init(_ row: ChatReadingRow, offsetY: CGFloat) {
            self.key = row.key
            self.top = row.frame.minY
            self.answerMessageID = row.answerMessageID
            self.answerTop = row.answerTop
            self.liveAnswerWidth = row.liveAnswerWidth
            self.contentTop = row.contentTop
            self.offsetY = offsetY
        }

        /// The offset that puts `row` back where this anchor was on screen: its content top when
        /// both measured one (the cell's chrome can change around the same text), else its top.
        func target(for row: ChatReadingRow) -> CGFloat {
            if let before = self.contentTop, let now = row.contentTop {
                return now - (before - self.offsetY)
            }
            return row.frame.minY - (self.top - self.offsetY)
        }
    }

    /// A disclosure toggle in flight: its layout change keeps the tapped header's screen Y.
    struct Disclosure: Equatable {
        var resumesFollowing: Bool
    }

    /// Keeps a visible row at its viewport position as older rows are inserted.
    struct Prepend: Equatable {
        var contentHeight: CGFloat
        var anchors: [Anchor]
        /// The last position known to show the reader's rows: the capture, a measured hold, or
        /// where List put the sought row. Estimates add only the growth since it and never go above it.
        var baseY: CGFloat
        var baseHeight: CGFloat
        var finishesCachedPage: Bool
        /// The offset when the row was sought; List moving away from it is List placing the row.
        var seekFromY: CGFloat?
        /// List placed the sought row; from then on it, not the height estimate, owns an unmounted row.
        var listPlaced = false
        /// Display frames shown since the page landed. A touch before the first of them began on the
        /// screen from before the insert, so it does not cancel the first correction.
        var shownFrames = 0
        var soughtVirtualizedAnchor = false
        var pendingSeek: ChatReadingRowKey?
        var passes = 0
        var passesSinceLanding: Int?
    }

    /// The jump button's glide to the live edge, held as a distance from the end of the content:
    /// List's compensation and a growing reply both move the end, and the glide lands wherever it is.
    struct Jump: Equatable {
        /// From farther away the glide starts this many viewports above the end, so List does not
        /// realize every row in between.
        static let maxViewports: CGFloat = 1.5
        var distance: CGFloat
        var duration: TimeInterval
    }

    /// The latest sent turn. Its room under the content lasts until the next send or session reset,
    /// shrinking as the reply fills it, so neither the reply's first row nor its words move the turn.
    struct SentTurn: Equatable {
        var key: ChatReadingRowKey
        var rest: ChatSentTurnRest
        /// The last room computed; kept while the turn's row is not laid out.
        var floor: CGFloat = 0
        /// A keyboard-up send places unused viewport space above a short transcript, not below it.
        var alignsAtBottom: Bool
        /// Passes without the turn's row: sent while reading far up, it is not in the list yet.
        var missingPasses = 0
    }

    /// A send's glide from where the transcript was to the turn's rest, on `ChatSendMotion.rise`.
    struct Glide: Equatable {
        /// Passes the glide waits for the turn's row before following goes on without it.
        static let rowPassLimit = 4
        /// From farther away the glide starts this many viewports from the rest (as `Jump`).
        static let maxViewports: CGFloat = 1.5
        /// Rest minus the offset when the turn's row first laid out; nil until then.
        var distance: CGFloat?
        var elapsed: TimeInterval = 0
        var rowPasses = 0
    }

    private(set) var mode: ScrollFollowTarget? = .latest
    private(set) var anchor: Anchor?
    private(set) var disclosure: Disclosure?
    private(set) var prepend: Prepend?
    private(set) var cachedPageTopRoom: CGFloat = 0
    private var observed: ChatReadingGeometry?
    /// Where the reader held the end when it moved below them; nil while the end has not moved.
    private var leftEnd: CGFloat?
    private var pulledAway: CGFloat = 0
    private(set) var jump: Jump?
    private(set) var sentTurn: SentTurn?
    private(set) var glide: Glide?
    /// A row the reader asked for that the list has not laid out yet. Nothing is held meanwhile:
    /// holding the row they left would undo the scroll there.
    private(set) var sought: ChatReadingRowKey?

    mutating func seek(_ key: ChatReadingRowKey) {
        self.setMode(nil)
        self.anchor = nil
        self.disclosure = nil
        self.prepend = nil
        self.sought = key
    }

    /// Send, session open, a turn leaving the transcript, the reader's scroll starting.
    mutating func setMode(_ mode: ScrollFollowTarget?) {
        guard mode != self.mode else { return }
        self.mode = mode
        if mode != nil { self.cachedPageTopRoom = 0 }
        self.anchor = nil
        self.disclosure = nil
        self.prepend = nil
        self.jump = nil
        self.glide = nil
        self.sought = nil
    }

    /// A send: the turn rests at once (`glides` false) or glides there, and keeps the reply's room
    /// under it, which holds it still until the reply outgrows the room. Then `follows` (keyboard
    /// up) keeps the reply's end in view; otherwise the turn rises with the reply only up to the
    /// turn anchor and stays there, so the reply reads from its start with Jump to latest below.
    mutating func turnSent(_ id: UUID, rest: ChatSentTurnRest, follows: Bool, glides: Bool) {
        self.setMode(follows ? .latest : .turn(id))
        self.jump = nil
        self.sentTurn = SentTurn(key: .cell(.row(id)), rest: rest, alignsAtBottom: follows && rest != .anchor)
        self.glide = glides ? Glide() : nil
    }

    /// The room under the content that lets the sent turn reach its rest; zero once the reply fills
    /// it. Computed before each layout write; the caller adds it to the scroller's bottom inset.
    mutating func floor(_ geometry: ChatReadingGeometry, row: (ChatReadingRowKey) -> ChatReadingRow?) -> CGFloat {
        guard var sent = self.sentTurn else { return 0 }
        guard let turn = row(sent.key) else { return sent.floor }
        let rest = Self.restOffset(sent.rest, turn: turn.frame, geometry: geometry)
        let end = geometry.contentHeight - geometry.viewportHeight + geometry.baseInsetBottom
        sent.floor = max(0, (rest - end).rounded(.up))
        self.sentTurn = sent
        return sent.floor
    }

    /// A working row still under the sent turn's finished reply, in the passes before the run clears:
    /// its height, which the transcript does not count, so it neither rises for the row nor falls
    /// back when it goes. Only the reply row (whose marker can register a pass late) and the
    /// working row may sit under the turn, and the working row no longer directly under it.
    static func settlingTail(turn: ChatReadingRow, rows: [ChatReadingRow], workingRowOnly: Bool) -> CGFloat {
        guard workingRowOnly else { return 0 }
        let below = rows.filter { $0.key != turn.key && $0.frame.minY >= turn.frame.maxY - 0.5 }
            .sorted { $0.frame.minY < $1.frame.minY }
        guard let live = below.last, below.count <= 2,
              live.key.canShowWorking,
              live.frame.minY > turn.frame.maxY + 1 else { return 0 }
        for row in below.dropLast() {
            guard case .cell(.row) = row.key else { return 0 }
        }
        return live.frame.height
    }

    /// The offset that puts a sent turn at its rest. Rows already below it count toward the reserve.
    static func restOffset(
        _ rest: ChatSentTurnRest,
        turn: CGRect,
        geometry: ChatReadingGeometry) -> CGFloat
    {
        switch rest {
        case .anchor:
            let visible = geometry.viewportHeight - geometry.insetTop - geometry.baseInsetBottom
            return turn.minY - (visible - turn.height) * Self.turnAnchor - geometry.insetTop
        case let .aboveComposer(reserve):
            return turn.maxY + reserve - geometry.viewportHeight + geometry.baseInsetBottom
        }
    }

    /// One display frame of the send's glide.
    mutating func glideFrame(
        _ geometry: ChatReadingGeometry,
        elapsed: TimeInterval,
        interacting: Bool,
        row: (ChatReadingRowKey) -> ChatReadingRow?) -> ChatReadingWrite?
    {
        guard self.glide != nil else { return nil }
        self.glide?.elapsed = elapsed
        return self.layout(geometry, interacting: interacting, row: row, topRow: { nil })
    }

    /// Only reaching the actual bottom resumes following. A short drag away is still a reading position.
    mutating func readerSettled(_ geometry: ChatReadingGeometry, topRow: @autoclosure () -> ChatReadingRow?) {
        if self.takeLeftEnd() || geometry.isAtBottom {
            self.setMode(.latest)
        } else {
            self.mode = nil
            self.disclosure = nil
            self.sought = nil
            self.anchor = topRow().map { Anchor($0, offsetY: geometry.offsetY) }
        }
    }

    mutating func resumeAnswer(_ run: String, id: UUID) -> Bool {
        guard self.prepend == nil, self.anchor?.key == .cell(.row(id)) else { return false }
        self.anchor?.key = .answer(run)
        self.anchor?.answerMessageID = id
        return true
    }

    /// A disclosure is a user content edit: the rows above the tapped header, and so the header,
    /// stay put while its row grows or shrinks below it, even while following.
    mutating func disclosureWillToggle(_ geometry: ChatReadingGeometry, topRow: ChatReadingRow?) {
        let resumesFollowing = self.mode == .latest || self.disclosure?.resumesFollowing == true
        self.mode = nil
        self.anchor = topRow.map { Anchor($0, offsetY: geometry.offsetY) }
        self.disclosure = Disclosure(resumesFollowing: resumesFollowing)
    }

    /// The toggle's animation finished. Following resumes only if the reader was following and
    /// the bottom edge is still visible; resuming writes nothing, so the header stays.
    mutating func disclosureDidSettle(_ geometry: ChatReadingGeometry) {
        guard let disclosure, self.mode == nil else { return }
        self.disclosure = nil
        if disclosure.resumesFollowing, geometry.isAtBottom {
            self.mode = .latest
            self.anchor = nil
        }
    }

    /// Runs synchronously before older rows are published, while List still shows the old rows.
    mutating func olderPageWillPrepend(
        _ geometry: ChatReadingGeometry,
        rows: [ChatReadingRow] = [],
        finishesCachedPage: Bool = false)
    {
        guard self.mode == nil else { return }
        self.prepend = Prepend(
            contentHeight: geometry.contentHeight,
            anchors: Self.nearestFirst(rows).map { Anchor($0, offsetY: geometry.offsetY) },
            baseY: geometry.offsetY,
            baseHeight: geometry.contentHeight,
            finishesCachedPage: finishesCachedPage)
    }

    /// The reader's row, then its neighbors nearest first: fewer rows in between can change height.
    private static func nearestFirst(_ rows: [ChatReadingRow]) -> [ChatReadingRow] {
        guard let primary = rows.first else { return rows }
        let y = primary.frame.minY
        return [primary] + rows.dropFirst().sorted { abs($0.frame.minY - y) < abs($1.frame.minY - y) }
    }

    /// Re-keys captured anchors whose rows the older page re-identified (`ChatPrependIdentity`).
    /// A renamed reading row may be sought again under its new identity.
    mutating func renamePrependAnchors(_ renames: [ChatReadingRowKey: ChatReadingRowKey]) {
        guard var prepend, !renames.isEmpty else { return }
        for index in prepend.anchors.indices {
            let old = prepend.anchors[index].key
            guard let renamed = renames[old] else { continue }
            prepend.anchors[index].key = renamed
            // Per anchor: rows that merge into one cell keep their own former keys.
            prepend.anchors[index].formerKey = prepend.anchors[index].formerKey ?? old
            if index == 0 { prepend.soughtVirtualizedAnchor = false }
        }
        if let seek = prepend.pendingSeek, let renamed = renames[seek] { prepend.pendingSeek = renamed }
        self.prepend = prepend
    }

    mutating func takePrependSeek() -> ChatReadingRowKey? {
        let key = self.prepend?.pendingSeek
        self.prepend?.pendingSeek = nil
        return key
    }

    /// Unanimated, one write to the bottom. Animated, the write is where the glide starts and
    /// `jumpFrame` moves it from there.
    mutating func jumpToLatest(_ geometry: ChatReadingGeometry, animated: Bool) -> ChatReadingWrite? {
        self.setMode(.latest)
        self.jump = nil
        guard animated else { return Self.write(geometry.bottomOffset, .jump, from: geometry) }
        let viewport = geometry.viewportHeight - geometry.insetTop - geometry.baseInsetBottom
        let limit = max(0, viewport) * Jump.maxViewports
        let distance = min(geometry.bottomOffset - geometry.offsetY, limit)
        guard distance > 0.5 else { return nil }
        self.jump = Jump(distance: distance, duration: 0.26 + 0.16 * Double(distance / limit))
        return Self.write(geometry.bottomOffset - distance, .jump, from: geometry)
    }

    /// One display frame of the glide, eased out. The last frame ends it and following takes over.
    mutating func jumpFrame(_ geometry: ChatReadingGeometry, elapsed: TimeInterval) -> ChatReadingWrite? {
        guard let jump else { return nil }
        let progress = min(1, max(0, elapsed / jump.duration))
        if progress >= 1 { self.jump = nil }
        let remaining = pow(1 - progress, 3)
        return Self.write(geometry.bottomOffset - jump.distance * remaining, .jump, from: geometry)
    }

    mutating func cancelPrepend() {
        self.prepend = nil
    }

    /// The reader touched the transcript mid-glide: their scroll owns the offset from here.
    mutating func cancelJump() {
        self.jump = nil
    }

    /// True when rows or the dock moved the end below a reader who did not leave it.
    mutating func takeLeftEnd() -> Bool {
        defer {
            self.leftEnd = nil
            self.pulledAway = 0
        }
        return self.leftEnd != nil && self.pulledAway <= 0.5
    }

    mutating func observeAtRest(_ geometry: ChatReadingGeometry) {
        self.observed = geometry
        _ = self.takeLeftEnd()
    }

    mutating func observe(_ geometry: ChatReadingGeometry, pull: CGFloat, touching: Bool) {
        let previous = self.observed
        self.observed = geometry
        self.pulledAway += pull
        guard let previous else { return }
        if geometry.bottomOffset != previous.bottomOffset {
            if let leftEnd {
                self.leftEnd = leftEnd + geometry.offsetY - previous.offsetY
            } else if previous.isAtBottom, geometry.bottomOffset > previous.bottomOffset {
                self.leftEnd = geometry.offsetY
            }
        } else if !touching, let leftEnd, geometry.offsetY < leftEnd - 0.5 {
            self.leftEnd = nil
        }
        if geometry.isAtBottom, !touching || pull < 0 {
            self.leftEnd = nil
            // A pull past the end is undone by the same movement back.
            self.pulledAway = touching && previous.isAtBottom ? min(0, self.pulledAway) : 0
        }
    }

    /// A content size, viewport size, inset or keyboard change, after List has laid out its cells.
    /// `interacting`: the reader's finger, fling or system scroll (until SwiftUI reports idle).
    mutating func layout(
        _ geometry: ChatReadingGeometry,
        interacting: Bool,
        observedFrame: Bool = true,
        row: (ChatReadingRowKey) -> ChatReadingRow?,
        topRow: () -> ChatReadingRow?) -> ChatReadingWrite?
    {
        switch self.mode {
        case .latest:
            if interacting { self.glide = nil }
            // The glide owns the offset until it lands; a follow write would cut it short.
            guard !interacting, self.jump == nil else { return nil }
            // A send's glide starts from where the reader was once the turn's row and room exist.
            if var glide = self.glide, glide.distance == nil, let sent = self.sentTurn, row(sent.key) == nil {
                glide.rowPasses += 1
                guard glide.rowPasses > Glide.rowPassLimit else {
                    self.glide = glide
                    return nil
                }
                self.glide = nil
            }
            return self.glided(geometry.bottomOffset, .follow, from: geometry)
        case let .turn(id):
            if interacting { self.glide = nil }
            guard !interacting else { return nil }
            guard let turn = row(.cell(.row(id))) else {
                // Sent from far up: its row comes into the list at the end, where the turn is.
                guard var sent = self.sentTurn, sent.key == .cell(.row(id)) else { return nil }
                sent.missingPasses += 1
                self.sentTurn = sent
                guard sent.missingPasses > Glide.rowPassLimit else { return nil }
                self.glide = nil
                return Self.write(geometry.bottomOffset, .turn, from: geometry)
            }
            let desired = Self.restOffset(.anchor, turn: turn.frame, geometry: geometry)
            return self.glided(geometry.clamped(desired), .turn, from: geometry)
        case nil:
            if interacting {
                self.disclosure = nil
                self.sought = nil
            }
            if let prepend = self.prepend {
                // The insert can block the main thread for a few hundred ms; a finger that comes down
                // meanwhile was aimed at the rows the reader saw. Until the first corrected frame is
                // shown, a touch does not cancel: the passes go on correcting (to the primary as soon as
                // it mounts). From the next frame on, the finger owns the scroll.
                if interacting, prepend.shownFrames > 0 {
                    self.cancelPrepend()
                    return nil
                }
                let write = self.holdPrepend(geometry, observedFrame: observedFrame, row: row)
                if interacting, (self.prepend?.shownFrames ?? 0) > 0 { self.cancelPrepend() }
                return write
            }
            // The reader's own scroll owns the offset; List compensates rows sizing above it.
            guard !interacting else { return nil }
            return self.holdAnchor(geometry, row: row, topRow: topRow)
        }
    }

    private mutating func holdPrepend(
        _ geometry: ChatReadingGeometry,
        observedFrame: Bool,
        row: (ChatReadingRowKey) -> ChatReadingRow?) -> ChatReadingWrite?
    {
        guard var prepend = self.prepend else { return nil }
        if observedFrame { prepend.passes += 1 }
        // The first captured row that List has laid out; the reader's row first, then its neighbors.
        // A renamed row whose cell still carries its former key is found under that key.
        var mounted: (Anchor, ChatReadingRow)?
        for candidate in prepend.anchors {
            if let current = row(candidate.key) {
                mounted = (candidate, current)
                break
            }
            if let former = candidate.formerKey, let current = row(former) {
                mounted = (candidate, current)
                break
            }
        }
        let anchor = mounted?.0 ?? prepend.anchors.first
        let frame = mounted?.1.frame
        let heightChanged = abs(geometry.contentHeight - prepend.contentHeight) > 0.5
        let anchorMoved = anchor.flatMap { anchor in frame.map { abs(anchor.top - $0.minY) > 0.5 } } ?? false
        if heightChanged || (prepend.passesSinceLanding == nil && anchorMoved) {
            prepend.contentHeight = geometry.contentHeight
            prepend.passesSinceLanding = 0
        }

        var write: ChatReadingWrite?
        if let stableFrames = prepend.passesSinceLanding {
            if let anchor, let held = mounted?.1 {
                let target = anchor.target(for: held)
                prepend.pendingSeek = nil
                prepend.soughtVirtualizedAnchor = false
                prepend.seekFromY = nil
                prepend.listPlaced = false
                let landing = prepend.finishesCachedPage
                    ? self.cachedPageLanding(target, geometry: geometry) : geometry.clamped(target)
                prepend.baseY = landing
                prepend.baseHeight = geometry.contentHeight
                write = Self.write(landing, .prepend, from: geometry)
                if abs(landing - geometry.offsetY) > 0.5 || heightChanged {
                    prepend.passesSinceLanding = 0
                } else if observedFrame {
                    prepend.passesSinceLanding = stableFrames + 1
                }
            } else if let from = prepend.seekFromY, abs(geometry.offsetY - from) > 0.5 {
                // List moved the offset after the seek: it placed the sought row (or compensated
                // rows sizing above it). Its position is newer than any estimate; keep it.
                prepend.seekFromY = nil
                prepend.baseY = geometry.offsetY
                prepend.baseHeight = geometry.contentHeight
                prepend.listPlaced = true
                prepend.passesSinceLanding = 0
            } else if prepend.listPlaced {
                // List compensates rows sizing above the row it placed and knows where growth below
                // it went; an estimate from total growth would only move the row away again.
                if observedFrame { prepend.passesSinceLanding = stableFrames + 1 }
            } else {
                // No captured row is laid out. The page went in above the reader, so the growth
                // since the last known position (the capture, a hold or List's seek) estimates how
                // far the reader's row moved. Never above that position: a hold that drops out for
                // a pass, or List re-estimating the new rows smaller, must not throw the reader
                // back toward the top. Once a row mounts, the branch above fine-corrects to it.
                let growth = max(0, geometry.contentHeight - prepend.baseHeight)
                let estimate = geometry.clamped(prepend.baseY + growth)
                if abs(estimate - geometry.offsetY) > 0.5 {
                    write = Self.write(estimate, .prepend, from: geometry)
                    prepend.passesSinceLanding = 0
                    if prepend.seekFromY != nil { prepend.seekFromY = estimate }
                } else if let anchor, !prepend.soughtVirtualizedAnchor {
                    // At the estimate and still not laid out: ask List for the row once.
                    prepend.passesSinceLanding = 0
                    prepend.soughtVirtualizedAnchor = true
                    prepend.seekFromY = geometry.offsetY
                    if case let .answerBlock(run, _) = anchor.key {
                        prepend.pendingSeek = .answer(run)
                    } else {
                        prepend.pendingSeek = anchor.key
                    }
                } else if observedFrame {
                    prepend.passesSinceLanding = stableFrames + 1
                }
            }
        }
        if observedFrame, prepend.passesSinceLanding != nil { prepend.shownFrames += 1 }
        // With nothing captured, the growth estimate alone places the reader; it settles the same way.
        let settled = (prepend.passesSinceLanding ?? 0) >= Self.prependSettlePasses ||
            (prepend.passesSinceLanding == nil && prepend.passes >= Self.prependPassLimit)
        self.prepend = settled ? nil : prepend
        // The rows that held the position may be gone; hold the new top row from the next pass.
        if settled { self.anchor = nil }
        return write
    }

    mutating func releaseCachedPageRoomIfPastTop(_ geometry: ChatReadingGeometry) -> Bool {
        guard self.cachedPageTopRoom > 0,
              geometry.offsetY >= geometry.topOffset + geometry.roomTop else { return false }
        self.cachedPageTopRoom = 0
        return true
    }

    private mutating func cachedPageLanding(_ target: CGFloat, geometry: ChatReadingGeometry) -> CGFloat {
        guard target.isFinite else { return geometry.clamped(target) }
        let needed = max(0, geometry.topOffset + geometry.roomTop - target)
        if abs(needed - self.cachedPageTopRoom) > 0.5 { self.cachedPageTopRoom = needed }
        var bounds = geometry
        bounds.insetTop += max(0, self.cachedPageTopRoom - geometry.roomTop)
        return bounds.clamped(target)
    }

    private mutating func holdAnchor(
        _ geometry: ChatReadingGeometry,
        row: (ChatReadingRowKey) -> ChatReadingRow?,
        topRow: () -> ChatReadingRow?) -> ChatReadingWrite?
    {
        guard var anchor else {
            if let sought {
                guard let target = row(sought) else { return nil }
                self.sought = nil
                let y = geometry.clamped(target.frame.minY - geometry.insetTop - Self.revealGap)
                let write = Self.write(y, .jump, from: geometry)
                self.anchor = Anchor(target, offsetY: write?.y ?? geometry.offsetY)
                return write
            }
            self.anchor = topRow().map { Anchor($0, offsetY: geometry.offsetY) }
            return nil
        }
        var current = row(anchor.key)
        if let id = anchor.answerMessageID, current?.answerMessageID != id, let earlier = row(.cell(.row(id))) {
            anchor.top = anchor.answerTop ?? anchor.top
            current = earlier
        }
        guard let current else {
            if case let .answerBlock(run, _) = anchor.key {
                // The block can be absent during replacement or change text. Keep the owning
                // answer in place while waiting for a matching laid-out block.
                guard let priorTop = anchor.answerTop, let answer = row(.answer(run)), !answer.showsOnlyWorking
                else { return nil }
                let target = answer.frame.minY - (priorTop - anchor.offsetY)
                return Self.write(geometry.clamped(target), .anchor, from: geometry)
            }
            self.anchor = topRow().map { Anchor($0, offsetY: geometry.offsetY) }
            return nil
        }
        if current.showsOnlyWorking { return nil }
        // A live paragraph's intermediate layout can move as more text arrives below it. Hold the
        // answer cell instead, retaining the paragraph's original position for a rewrap or final row.
        if let width = anchor.liveAnswerWidth, current.liveAnswerWidth == width, self.disclosure == nil,
           let before = anchor.answerTop, let now = current.answerTop
        {
            return Self.write(geometry.clamped(now - (before - anchor.offsetY)), .anchor, from: geometry)
        }
        // Screen space: the held row returns to where the reader last saw it.
        let target = current.frame.minY - (anchor.top - anchor.offsetY)
        // A collapsing disclosure keeps its header even if blank space opens below the content;
        // only content shorter than the viewport pins it back to the top.
        let fits = geometry.bottomOffset <= geometry.topOffset
        let y = self.disclosure == nil || fits ? geometry.clamped(target) : max(target, geometry.topOffset)
        let write = Self.write(y, .anchor, from: geometry)
        self.anchor = Anchor(current, offsetY: write?.y ?? geometry.offsetY)
        return write
    }

    /// The target, or the glide's way to it: the distance left shrinks on the spring while the
    /// target itself may move (rows sizing, the keyboard), so the glide lands wherever the rest is.
    private mutating func glided(
        _ target: CGFloat,
        _ reason: ChatReadingWrite.Reason,
        from geometry: ChatReadingGeometry) -> ChatReadingWrite?
    {
        guard var glide = self.glide else { return Self.write(target, reason, from: geometry) }
        let visible = geometry.viewportHeight - geometry.insetTop - geometry.baseInsetBottom
        let limit = max(0, visible) * Glide.maxViewports
        let distance = glide.distance ?? min(max(target - geometry.offsetY, -limit), limit)
        glide.distance = distance
        let progress = ChatSendMotion.rise.progress(glide.elapsed)
        self.glide = progress >= 1 ? nil : glide
        return Self.write(target - distance * (1 - progress), reason, from: geometry)
    }

    private static func write(
        _ y: CGFloat,
        _ reason: ChatReadingWrite.Reason,
        from geometry: ChatReadingGeometry) -> ChatReadingWrite?
    {
        guard y.isFinite, abs(y - geometry.offsetY) > 0.5 else { return nil }
        return ChatReadingWrite(y: y, reason: reason)
    }
}

/// Finds the rows an older page re-identified. Captured anchors whose key no longer names a row
/// take the key of the row that now shows the most of the same messages and tool calls.
enum ChatPrependIdentity {
    static func renames(
        captured: [ChatReadingRowKey: Set<String>],
        current: [(key: ChatReadingRowKey, members: Set<String>)]) -> [ChatReadingRowKey: ChatReadingRowKey]
    {
        let present = Set(current.map(\.key))
        var renames: [ChatReadingRowKey: ChatReadingRowKey] = [:]
        for (key, members) in captured where !members.isEmpty && !present.contains(key) {
            var best: (key: ChatReadingRowKey, shared: Int)?
            var tied = false
            for row in current {
                let shared = row.members.intersection(members).count
                guard shared > 0 else { continue }
                if shared > (best?.shared ?? 0) {
                    best = (row.key, shared)
                    tied = false
                } else if shared == best?.shared, row.key != best?.key {
                    tied = true
                }
            }
            // A tie (two rows sharing only a reused tool call ID) names no row; the hold falls back
            // to the neighbors and the estimate instead of guessing.
            if let best, !tied { renames[key] = best.key }
        }
        return renames
    }
}

#if os(iOS)
/// The one writer of the iOS transcript's content offset. Attached once to the List's
/// UICollectionView, it applies `ChatReadingPolicy` in the layout pass that changed the content,
/// after List has placed its cells and before the frame renders.
///
/// Triggers: content size changes, viewport size changes (a full-size autoresizing sentinel, so
/// scrolling never runs it), content inset changes, keyboard frame changes, and explicit events.
/// Nothing runs per scroll frame, except during the bounded older-page restoration window.
@MainActor
final class ChatReadingPosition {
    private var policy = ChatReadingPolicy()
    /// Reader-scroll state between SwiftUI's interacting and idle phases.
    weak var follow: ChatScrollFollowState?
    private weak var scroller: UICollectionView?
    private weak var sentinel: Sentinel?
    private var observations: [NSKeyValueObservation] = []
    private var rows: [ChatReadingRowKey: WeakMarker] = [:]
    private var blocks: [ObjectIdentifier: WeakMarker] = [:]
    private var reconciling = false
    private var lastLayoutInput: LayoutInput?

    private struct LayoutInput: Equatable {
        var geometry: ChatReadingGeometry
        var mode: ScrollFollowTarget?
        var interacting: Bool
        var roomTop: CGFloat
        var sent: ChatReadingRowKey?
        var sentRow: ChatReadingRow?
        var reference: ChatReadingRowKey?
        var referenceRow: ChatReadingRow?
    }

    private var jumpClock: JumpClock?
    private var prependClock: JumpClock?
    /// Scrolls List to a row by its ForEach identity.
    var seekPrependRow: ((ChatAssistantListCell.ID) -> Void)?
    /// ForEach identities of the captured prepend anchors, read while they were laid out.
    private var prependListIDs: [ChatReadingRowKey: ChatAssistantListCell.ID] = [:]
    var listHistory: ChatAssistantListCell.History?
    /// What each captured anchor showed (`ChatAssistantListCell.readingMembers`).
    private var prependMembers: [ChatReadingRowKey: Set<String>] = [:]
    private var prependRevision: UInt64?
    private var prependSignpost = ChatScrollSignpostInterval("OlderPagePrepend")
    /// Space owned by the sent turn. SwiftUI owns the rest of each inset (header, keyboard and dock).
    private var room = UIEdgeInsets.zero
    private var writtenInsets: UIEdgeInsets?
    private var entrance: Entrance?
    private var sendClock: JumpClock?
    /// The run's live cell shows only the working row, no words.
    var workingRowOnly = false

    private struct WeakMarker {
        weak var marker: Marker?
    }

    /// The sent message's way in. `travels`: from the composer field to its row, drawn by moving
    /// the row's cell layer (render only; the row's layout and accessibility frame are at rest).
    /// Otherwise a short fade in place.
    private struct Entrance {
        var key: ChatReadingRowKey
        var travels: Bool
        /// The cell's offset from its row at the start, in screen points; the spring takes it to zero.
        var start: CGPoint = .zero
        weak var layer: CALayer?
        /// The working row under the slot, hidden while the message rises past it.
        weak var working: CALayer?
    }

    private var lastPull: CGFloat = 0

    var viewportHeight: CGFloat? {
        self.scroller?.bounds.height
    }

    var mode: ScrollFollowTarget? {
        self.policy.mode
    }

    func setMode(_ mode: ScrollFollowTarget?) {
        self.policy.setMode(mode)
        self.sentinel?.setNeedsLayout()
    }

    func readerSettled() {
        self.lastPull = 0
        guard let collection = self.scroller, let geometry = self.geometry(collection) else {
            self.policy.setMode(nil)
            return
        }
        self.policy.readerSettled(geometry, topRow: self.topRow(in: collection, geometry))
        if self.policy.mode == .latest, !geometry.isAtBottom { self.jumpToLatest() }
    }

    func touchEnded() {
        self.lastPull = 0
        guard let collection = self.scroller, !self.readerOwnsScroll(collection) else { return }
        guard self.policy.takeLeftEnd(), self.policy.mode == .latest, self.policy.jump == nil,
              let geometry = self.geometry(collection), !geometry.isAtBottom else { return }
        self.jumpToLatest()
    }

    private func observe(_ collection: UICollectionView) {
        guard let geometry = self.geometry(collection) else { return }
        guard self.readerOwnsScroll(collection) else {
            self.lastPull = 0
            self.policy.observeAtRest(geometry)
            return
        }
        let touching = collection.isTracking
        let pull = touching ? collection.panGestureRecognizer.translation(in: collection).y : 0
        self.policy.observe(geometry, pull: touching ? pull - self.lastPull : 0, touching: touching)
        self.lastPull = pull
    }

    func timelineDidChange() {
        guard self.policy.anchor != nil, self.policy.prepend == nil,
              let collection = self.scroller, !self.readerOwnsScroll(collection) else { return }
        self.sentinel?.setNeedsLayout()
    }

    func imageWillResize() {
        guard self.mode == nil, self.policy.prepend == nil, self.policy.disclosure == nil,
              let collection = self.scroller, !self.readerOwnsScroll(collection),
              let geometry = self.geometry(collection), !geometry.isAtBottom else { return }
        let visible = self.rows.compactMap { key, entry -> ChatReadingRow? in
            guard let marker = entry.marker, let row = Self.row(of: marker, key: key, in: collection),
                  row.frame.minY >= geometry.visibleMinY, row.frame.maxY <= geometry.visibleMaxY else { return nil }
            return row
        }.min { $0.frame.minY < $1.frame.minY }
        if let visible { self.policy.readerSettled(geometry, topRow: visible) }
    }

    func disclosureWillToggle() {
        guard let collection = self.scroller, let geometry = self.geometry(collection) else { return }
        self.policy.disclosureWillToggle(geometry, topRow: self.topRow(in: collection, geometry))
    }

    func disclosureDidSettle() {
        guard let collection = self.scroller, let geometry = self.geometry(collection) else { return }
        self.policy.disclosureDidSettle(geometry)
    }

    /// An older page waits while the reader's finger or fling moves the transcript. Only UIKit's own
    /// scroll state closes the gate, and a transcript off screen never does, so a missed scroll-phase
    /// callback or a dismissed chat cannot hold a loaded page back.
    var canPublishOlderHistory: Bool {
        guard let scroller = self.scroller, scroller.window != nil else { return true }
        return !(scroller.isTracking || scroller.isDragging || scroller.isDecelerating)
    }

    private func readerOwnsScroll(_ scroller: UICollectionView) -> Bool {
        scroller.isTracking || scroller.isDragging || scroller.isDecelerating ||
            self.follow?.isUserScrolling == true
    }

    func olderPageWillPrepend(finishesCachedPage: Bool = false) {
        ChatBehaviorProbe.mark("older-prepend")
        self.holdReadingRow(finishesCachedPage: finishesCachedPage)
    }

    func holdReadingRow(finishesCachedPage: Bool = false) {
        guard let collection = self.scroller, let capture = self.geometry(collection) else { return }
        let visible = self.rows.keys.compactMap { self.row($0, in: collection) }.filter {
            $0.frame.maxY > capture.visibleMinY + 0.5 && $0.frame.minY < capture.visibleMaxY
        }
        let primary: ChatReadingRow?
        if finishesCachedPage, capture.visibleMinY <= 0.5 {
            let middle = (capture.visibleMinY + capture.visibleMaxY) / 2
            primary = visible.min { abs($0.frame.midY - middle) < abs($1.frame.midY - middle) }
        } else {
            primary = self.topRow(in: collection, capture)
        }
        let neighbors = visible.filter { $0.key != primary?.key }.sorted {
            if let primary, finishesCachedPage {
                return abs($0.frame.midY - primary.frame.midY) < abs($1.frame.midY - primary.frame.midY)
            }
            return $0.frame.minY < $1.frame.minY
        }
        let anchors = ((primary.map { [$0] } ?? []) + Array(neighbors.prefix(5)))
            .map { self.withContentTop($0, in: collection) }
        self.policy.olderPageWillPrepend(capture, rows: anchors, finishesCachedPage: finishesCachedPage)
        guard self.policy.prepend != nil else { return }
        self.prependListIDs = [:]
        self.prependMembers = [:]
        self.prependRevision = nil
        var wanted = Set<ChatReadingRowKey>()
        for anchor in anchors {
            var key = anchor.key
            if case let .answerBlock(run, _) = key {
                key = .answer(run)
            } else {
                wanted.insert(key)
            }
            if let id = self.rows[key]?.marker?.listID { self.prependListIDs[key] = id }
        }
        for cell in self.listHistory?.cells ?? [] {
            if wanted.isEmpty { break }
            if let key = Self.takeKey(for: cell, from: &wanted) {
                self.prependMembers[key] = cell.readingMembers
            }
        }
        self.prependSignpost.begin()
        self.prependClock?.stop()
        let rows = Self.rowCount(collection)
        let height = collection.contentSize.height
        self.prependClock = JumpClock { [weak self, weak collection] elapsed in
            guard let self else { return false }
            if self.policy.prepend != nil {
                if elapsed < 1.5 {
                    if let collection, collection.contentSize.height == height, Self.rowCount(collection) != rows {
                        return true
                    }
                    self.reconcileIfNeeded(observedPrependFrame: true)
                    if let key = self.policy.takePrependSeek() { self.seekPrependAnchor(key) }
                } else {
                    self.policy.cancelPrepend()
                    self.prependSignpost.end()
                }
            }
            return self.policy.prepend != nil && elapsed < 1.5
        }
        self.sentinel?.setNeedsLayout()
    }

    private static func rowCount(_ collection: UICollectionView) -> Int {
        (0..<collection.numberOfSections).reduce(0) { $0 + collection.numberOfItems(inSection: $1) }
    }

    private static func takeKey(
        for cell: ChatAssistantListCell,
        from wanted: inout Set<ChatReadingRowKey>) -> ChatReadingRowKey?
    {
        if !wanted.contains(.cell(cell.id)) {
            guard let runID = cell.group.runID, wanted.contains(.answer(runID)) else { return nil }
        }
        return wanted.remove(ChatReadingRowKey(cell))
    }

    /// The older page can give a captured row a new identity (an activity run named by its first
    /// call gains earlier calls). Re-key such anchors before the pass reads their frames, so the
    /// hold and the seek follow the row the reader was on.
    private func renameReidentifiedAnchors() {
        guard self.policy.prepend != nil, let history = self.listHistory,
              history.revision != self.prependRevision else { return }
        self.prependRevision = history.revision
        var missing = Set(self.prependListIDs.keys).union(self.prependMembers.keys)
        guard !missing.isEmpty else { return }
        let cells = history.cells
        for cell in cells {
            guard let key = Self.takeKey(for: cell, from: &missing) else { continue }
            if self.prependListIDs[key] != nil { self.prependListIDs[key] = cell.id }
            if missing.isEmpty { return }
        }
        let pending = self.prependMembers.filter { missing.contains($0.key) && !$0.value.isEmpty }
        guard !pending.isEmpty else { return }
        let sought = Set(pending.values.joined())
        let current = cells.compactMap { cell -> (key: ChatReadingRowKey, members: Set<String>)? in
            let members = cell.readingMembers
            guard !sought.isDisjoint(with: members) else { return nil }
            return (ChatReadingRowKey(cell), members)
        }
        let renames = ChatPrependIdentity.renames(captured: pending, current: current)
        guard !renames.isEmpty else { return }
        for (old, new) in renames {
            if let members = self.prependMembers.removeValue(forKey: old) { self.prependMembers[new] = members }
            self.prependListIDs.removeValue(forKey: old)
            if let cell = cells.first(where: { ChatReadingRowKey($0) == new }) { self.prependListIDs[new] = cell.id }
        }
        self.policy.renamePrependAnchors(renames)
    }

    private func seekPrependAnchor(_ key: ChatReadingRowKey) {
        // The seek is a scroll command; it never moves the transcript under the reader's finger.
        if let scroller = self.scroller, self.readerOwnsScroll(scroller) { return }
        guard let id = self.prependListIDs[key] else { return }
        self.seekPrependRow?(id)
    }

    func jumpToLatest() {
        self.jumpClock?.stop()
        self.jumpClock = nil
        guard let collection = self.scroller, let geometry = self.geometry(collection) else {
            self.policy.setMode(.latest)
            return
        }
        self.apply(
            self.policy.jumpToLatest(geometry, animated: !UIAccessibility.isReduceMotionEnabled),
            to: collection)
        guard self.policy.jump != nil else { return }
        self.jumpClock = JumpClock { [weak self] elapsed in self?.jumpFrame(elapsed) ?? false }
    }

    /// Shows a loaded message just under the top inset, for a reply line's original. False when
    /// its cell is not realized; the list then scrolls to it by identity.
    func reveal(_ id: UUID) -> Bool {
        self.jumpClock?.stop()
        self.jumpClock = nil
        let key = self.rowKey(id)
        guard let collection = self.scroller, let geometry = self.geometry(collection),
              let row = self.row(key, in: collection)
        else {
            self.policy.seek(key)
            return false
        }
        self.policy.setMode(nil)
        let top = -geometry.insetTop
        let bottom = max(top, geometry.contentHeight + geometry.insetBottom - geometry.viewportHeight)
        let y = min(max(row.frame.minY - geometry.insetTop - ChatReadingPolicy.revealGap, top), bottom)
        collection.setContentOffset(
            CGPoint(x: collection.contentOffset.x, y: y),
            animated: !UIAccessibility.isReduceMotionEnabled)
        return true
    }

    /// Returns false once the glide has landed or the reader took the scroll back.
    private func jumpFrame(_ elapsed: TimeInterval) -> Bool {
        guard let collection = self.scroller, let geometry = self.geometry(collection),
              !collection.isTracking, !collection.isDragging
        else {
            self.policy.cancelJump()
            return false
        }
        self.apply(self.policy.jumpFrame(geometry, elapsed: elapsed), to: collection)
        guard self.policy.jump == nil else { return true }
        // Landed: following settles the exact end in the next layout pass.
        self.sentinel?.setNeedsLayout()
        return false
    }

    /// A notice or keyboard can shift the visible rows without changing the content size.
    func safeAreaChanged() {
        self.sentinel?.setNeedsLayout()
    }

    /// Stops an older page's landing window: the transcript left the screen or the session reset.
    func endOlderPageLanding() {
        self.prependClock?.stop()
        self.prependClock = nil
        self.policy.cancelPrepend()
        self.prependSignpost.end()
    }

    func reset() {
        self.jumpClock?.stop()
        self.jumpClock = nil
        self.prependClock?.stop()
        self.prependClock = nil
        self.finishEntrance()
        self.policy = ChatReadingPolicy()
        self.lastLayoutInput = nil
        self.setRoom(.zero)
        self.prependSignpost.end()
        self.sentinel?.setNeedsLayout()
    }

    // MARK: Send

    /// A message was sent: it rests in the next layout pass, the transcript glides there, and the
    /// message travels from the composer field (`travels`, a touch on Send) or fades in place.
    /// Reduce Motion: nothing moves or fades; the message is simply there.
    /// A sent message rests this far above the composer: the reply's first row (the working row,
    /// then its first line) fits under it without moving it.
    static let replyRoom: CGFloat = 52

    /// The sent turn is the last user message; finding it needs no presentation pass.
    func turnSent(in messages: [OpenClawChatMessage], keyboardUp: Bool) {
        guard let index = messages.lastIndex(where: { $0.role.lowercased() == "user" }) else {
            self.setMode(.latest)
            return
        }
        let isFirstMessage = index == messages.startIndex
        self.turnSent(
            messages[index].presentationID,
            rest: isFirstMessage ? .anchor : .aboveComposer(reserve: Self.replyRoom),
            follows: keyboardUp,
            travels: ChatSendEntrance.takeComposerSend() && !isFirstMessage)
    }

    func turnSent(_ id: UUID, rest: ChatSentTurnRest, follows: Bool, travels: Bool) {
        self.jumpClock?.stop()
        self.jumpClock = nil
        self.finishEntrance()
        let reduceMotion = UIAccessibility.isReduceMotionEnabled
        self.policy.turnSent(id, rest: rest, follows: follows, glides: !reduceMotion)
        self.entrance = reduceMotion ? nil : Entrance(key: .cell(.row(id)), travels: travels)
        self.sentinel?.setNeedsLayout()
    }

    /// The sent row laid out: put its cell at the composer field (or start its fade) in this pass,
    /// before the frame renders, and run the spring from the next frame.
    private func beginEntrance(in collection: UICollectionView) {
        guard var entrance = self.entrance, entrance.layer == nil,
              let cell = self.cell(for: entrance.key, in: collection) else { return }
        entrance.layer = cell.layer
        // A reply already under the turn: no travel across it, the message is simply in place.
        if entrance.travels, self.hasRow(below: entrance.key, in: collection) {
            self.entrance = nil
            self.startSendClock()
            return
        }
        if entrance.travels, let start = Self.travelStart(of: cell, in: collection) {
            entrance.start = start
            Self.translate(cell.layer, by: start)
            self.entrance = entrance
            self.holdWorkingRow(in: collection)
        } else {
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = 0
            fade.toValue = 1
            fade.duration = 0.2
            fade.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1, 0.32, 1)
            cell.layer.add(fade, forKey: "openclaw.sendArrival")
            self.entrance = nil
        }
        self.startSendClock()
    }

    private func startSendClock() {
        guard self.sendClock == nil, self.policy.glide != nil || self.entrance != nil else { return }
        self.sendClock = JumpClock { [weak self] elapsed in self?.sendFrame(elapsed) ?? false }
    }

    /// One display frame of the send: the glide's offset, then the cell's remaining travel.
    private func sendFrame(_ elapsed: TimeInterval) -> Bool {
        guard let collection = self.scroller, let geometry = self.geometry(collection) else {
            self.finishEntrance()
            return false
        }
        if self.policy.glide != nil {
            let interacting = collection.isTracking || collection.isDragging || collection.isDecelerating
            self.apply(
                self.policy.glideFrame(
                    geometry,
                    elapsed: elapsed,
                    interacting: interacting,
                    row: { self.row($0, in: collection) }),
                to: collection)
        }
        if var entrance = self.entrance {
            // A recycled cell gives the travel to the row's current cell.
            if let cell = self.cell(for: entrance.key, in: collection), cell.layer !== entrance.layer {
                entrance.layer.map { Self.translate($0, by: .zero) }
                entrance.layer = cell.layer
                self.entrance = entrance
            }
            let x = 1 - ChatSendMotion.slide.progress(elapsed)
            let y = 1 - ChatSendMotion.rise.progress(elapsed)
            // A reply that starts during the rise: the message lands at once rather than cross it.
            if x <= 0 && y <= 0 || self.hasRow(below: entrance.key, in: collection) {
                self.finishEntrance()
            } else if let layer = entrance.layer {
                self.holdWorkingRow(in: collection)
                Self.translate(layer, by: CGPoint(x: entrance.start.x * x, y: entrance.start.y * y))
            }
        }
        let running = self.policy.glide != nil || self.entrance != nil
        if !running { self.sendClock = nil }
        return running
    }

    private func finishEntrance() {
        self.sendClock?.stop()
        self.sendClock = nil
        if let layer = self.entrance?.layer { Self.translate(layer, by: .zero) }
        if let working = self.entrance?.working {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            working.opacity = 1
            CATransaction.commit()
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = 0
            fade.toValue = 1
            fade.duration = 0.2
            working.add(fade, forKey: "openclaw.workingArrival")
        }
        self.entrance = nil
    }

    /// Like the reference's thinking mark, the working row appears once the message has landed.
    private func holdWorkingRow(in collection: UICollectionView) {
        guard var entrance = self.entrance, self.workingRowOnly,
              let turn = self.row(entrance.key, in: collection),
              let key = self.rows.keys.first(where: { key in
                  key.canShowWorking &&
                      (self.row(key, in: collection)?.frame.minY ?? 0) >= turn.frame.maxY - 0.5
              }),
              let layer = self.cell(for: key, in: collection)?.layer else { return }
        if entrance.working !== layer { entrance.working?.opacity = 1 }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layer.opacity = 0
        CATransaction.commit()
        entrance.working = layer
        self.entrance = entrance
    }

    private static func translate(_ layer: CALayer, by offset: CGPoint) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layer.sublayerTransform = offset == .zero
            ? CATransform3DIdentity
            : CATransform3DMakeTranslation(offset.x, offset.y, 0)
        CATransaction.commit()
    }

    /// Where the sent cell starts, relative to where it rests: its bubble's first text line on the
    /// field's first line (a message taller than the field: last lines together, so it rises out of
    /// the field). Nil when the field is not on screen.
    private static func travelStart(of cell: UICollectionViewCell, in collection: UICollectionView) -> CGPoint? {
        guard let window = collection.window,
              let field = composerField(in: window, excluding: collection), field.window != nil,
              !field.isHidden, field.alpha > 0.01 else { return nil }
        let inset = field.textContainerInset
        let padding = field.textContainer.lineFragmentPadding
        let box = field.convert(field.bounds, to: window)
        let text = CGRect(
            x: box.minX + inset.left + padding,
            y: box.minY + inset.top,
            width: box.width,
            height: max(0, box.height - inset.top - inset.bottom))
        guard let bubble = bubbleMarker(in: cell) else {
            // Photos alone: the row rises from the field's top.
            return CGPoint(x: 0, y: text.minY - cell.convert(cell.bounds, to: window).minY)
        }
        let frame = bubble.convert(bubble.bounds, to: window)
        let lines = CGRect(
            x: frame.minX + bubble.textInset.left,
            y: frame.minY + bubble.textInset.top,
            width: frame.width,
            height: frame.height - bubble.textInset.top - bubble.textInset.bottom)
        let dy = lines.height > text.height + 1 ? text.maxY - lines.maxY : text.minY - lines.minY
        return CGPoint(x: text.minX - lines.minX, y: dy)
    }

    /// The composer's text view, outside the transcript.
    private static func composerField(in view: UIView, excluding transcript: UIView) -> UITextView? {
        for subview in view.subviews where subview !== transcript {
            if let field = subview as? UITextView,
               field.accessibilityIdentifier == "chat-message-input" { return field }
            if let field = composerField(in: subview, excluding: transcript) { return field }
        }
        return nil
    }

    /// The row's content top (`ChatReadingContentMarker`) from its committed cell frame plus the
    /// marker's place inside that cell, so a cell mid-reconfigure still reads from its layout.
    private func withContentTop(_ row: ChatReadingRow, in collection: UICollectionView) -> ChatReadingRow {
        if case .answerBlock = row.key { return row }
        guard let marker = self.rows[row.key]?.marker else { return row }
        var view: UIView? = marker
        while let current = view, current !== collection, !(current is UICollectionViewCell) {
            view = current.superview
        }
        guard let cell = view as? UICollectionViewCell, let content = Self.contentMarker(in: cell) else { return row }
        let inset = content.convert(content.bounds, to: cell).minY
        guard inset.isFinite, inset >= -0.5, inset < row.frame.height else { return row }
        var measured = row
        measured.contentTop = row.frame.minY + inset
        return measured
    }

    private static func contentMarker(in view: UIView) -> ContentMarker? {
        for subview in view.subviews {
            if let marker = subview as? ContentMarker { return marker }
            if let marker = contentMarker(in: subview) { return marker }
        }
        return nil
    }

    private static func bubbleMarker(in view: UIView) -> BubbleMarker? {
        for subview in view.subviews {
            if let marker = subview as? BubbleMarker { return marker }
            if let marker = bubbleMarker(in: subview) { return marker }
        }
        return nil
    }

    private func settlingTail(in collection: UICollectionView) -> CGFloat {
        guard self.workingRowOnly, let key = self.policy.sentTurn?.key,
              let turn = self.row(key, in: collection) else { return 0 }
        let rows = self.rows.compactMap { key, entry in
            entry.marker.flatMap { Self.row(of: $0, key: key, in: collection) }
        }
        return ChatReadingPolicy.settlingTail(turn: turn, rows: rows, workingRowOnly: true)
    }

    /// A laid-out row under this one (the reply's first row).
    private func hasRow(below key: ChatReadingRowKey, in collection: UICollectionView) -> Bool {
        guard let turn = self.row(key, in: collection) else { return false }
        return self.rows.contains { other, entry in
            // The working row alone is not a reply: the message rises past it, hidden meanwhile.
            if self.workingRowOnly, other.canShowWorking { return false }
            guard other != key, let marker = entry.marker,
                  let row = Self.row(of: marker, key: other, in: collection) else { return false }
            return row.frame.minY >= turn.frame.maxY - 0.5
        }
    }

    private func cell(for key: ChatReadingRowKey, in collection: UICollectionView) -> UICollectionViewCell? {
        guard let marker = self.rows[key]?.marker, marker.window != nil else { return nil }
        var view: UIView? = marker
        while let current = view, current !== collection, !(current is UICollectionViewCell) {
            view = current.superview
        }
        guard let cell = view as? UICollectionViewCell, let index = collection.indexPath(for: cell),
              collection.cellForItem(at: index) === cell else { return nil }
        return cell
    }

    private func setRoom(_ room: UIEdgeInsets) {
        guard let collection = self.scroller, room != self.room else { return }
        var insets = collection.contentInset
        insets.top += room.top - self.room.top
        insets.bottom += room.bottom - self.room.bottom
        self.room = room
        self.writtenInsets = insets
        collection.contentInset = insets
    }

    // MARK: Rows

    func register(_ marker: Marker, key: ChatReadingRowKey) {
        if let old = marker.key, old != key { self.unregister(marker) }
        if case .answerBlock = key {
            let changed = marker.key != key || self.blocks[ObjectIdentifier(marker)] == nil
            marker.key = key
            self.blocks[ObjectIdentifier(marker)] = WeakMarker(marker: marker)
            if changed, self.policy.anchor?.key == key { self.sentinel?.setNeedsLayout() }
            return
        }
        marker.key = key
        self.rows[marker.readingKey(for: key)] = WeakMarker(marker: marker)
        // A sent turn's row registers after the layout pass that added it; that pass found no
        // row to place, so place it now instead of leaving it under the composer.
        var awaited = key == self.policy.sentTurn?.key
        if case let .answer(run) = key, case let .row(id)? = marker.listID,
           self.policy.resumeAnswer(run, id: id)
        {
            awaited = true
        }
        if case let .turn(id) = self.policy.mode, key == .cell(.row(id)) { awaited = true }
        if key == self.policy.sought { awaited = true }
        if awaited { self.sentinel?.setNeedsLayout() }
    }

    func unregister(_ marker: Marker) {
        self.blocks.removeValue(forKey: ObjectIdentifier(marker))
        if let key = marker.key.map(marker.readingKey), self.rows[key]?.marker === marker {
            self.rows[key] = nil
        }
        marker.key = nil
    }

    func isTurnRealized(_ id: UUID) -> Bool {
        guard let collection = self.scroller else { return false }
        return self.row(self.rowKey(id), in: collection) != nil
    }

    /// A run's answer is laid out under the run's key, not its own.
    private func rowKey(_ id: UUID) -> ChatReadingRowKey {
        self.listHistory?.cells.first { $0.id == .row(id) }.map(ChatReadingRowKey.init) ?? .cell(.row(id))
    }

    private func row(_ key: ChatReadingRowKey, in collection: UICollectionView) -> ChatReadingRow? {
        if case let .answerBlock(run, oldBlock) = key {
            let blocks = self.answerBlocks(run: run, in: collection)
            let exact = blocks.filter { $0.key == key }
            if !exact.isEmpty { return exact.count == 1 ? exact.first : nil }
            // A short streaming block changes its key while its text prefix grows. The key
            // starts with the block position, so this never adopts another block's prefix.
            let extended = blocks.filter {
                if case let .answerBlock(_, newBlock) = $0.key { return newBlock.hasPrefix(oldBlock) }
                return false
            }
            return extended.count == 1 ? extended.first : nil
        }
        guard let marker = self.rows[key]?.marker else { return nil }
        return Self.row(of: marker, key: key, in: collection)
    }

    /// Only the collection's current cell for an item and its committed layout frame count: a
    /// replacement cell can still carry its sizing origin while it is mounted.
    private static func row(of marker: Marker, key: ChatReadingRowKey, in collection: UICollectionView)
        -> ChatReadingRow?
    {
        guard marker.window != nil else { return nil }
        var view: UIView? = marker
        while let current = view, current !== collection, !(current is UICollectionViewCell) {
            view = current.superview
        }
        guard let cell = view as? UICollectionViewCell,
              let index = collection.indexPath(for: cell),
              collection.cellForItem(at: index) === cell,
              let frame = collection.layoutAttributesForItem(at: index)?.frame,
              !frame.isEmpty else { return nil }
        var row = ChatReadingRow(key: key, frame: frame)
        if case .answer = key, case let .row(id)? = marker.listID { row.answerMessageID = id }
        row.showsOnlyWorking = marker.showsOnlyWorking
        return row
    }

    /// The topmost keyed row reaching into the viewport. Unkeyed rows (the older-history
    /// boundary, cards) never hold the position: rows are inserted below the boundary.
    private func topRow(in collection: UICollectionView, _ geometry: ChatReadingGeometry) -> ChatReadingRow? {
        var best: ChatReadingRow?
        for (key, entry) in self.rows {
            guard let marker = entry.marker, let row = Self.row(of: marker, key: key, in: collection),
                  row.frame.maxY > geometry.visibleMinY + 0.5, row.frame.minY < geometry.visibleMaxY
            else { continue }
            if best.map({ row.frame.minY < $0.frame.minY }) ?? true { best = row }
        }
        guard let best, let run = best.key.answerRun, best.frame.minY < geometry.visibleMinY else { return best }
        let visibleBlocks = self.answerBlocks(run: run, in: collection)
        let counts = Dictionary(grouping: visibleBlocks, by: \.key)
        return visibleBlocks.filter {
            counts[$0.key]?.count == 1 &&
                $0.frame.minY >= geometry.visibleMinY && $0.frame.minY < geometry.visibleMaxY
        }.min { $0.frame.minY < $1.frame.minY } ?? best
    }

    private func answerBlocks(run: String, in collection: UICollectionView) -> [ChatReadingRow] {
        guard let marker = self.rows[.answer(run)]?.marker,
              let answer = Self.row(of: marker, key: .answer(run), in: collection) else { return [] }
        return self.blocks.values.compactMap { entry in
            guard let view = entry.marker,
                  let key = view.key,
                  case let .answerBlock(markerRun, _) = key,
                  markerRun == run,
                  let ownerRow = Self.row(of: view, key: key, in: collection),
                  ownerRow.frame == answer.frame
            else { return nil }
            let frame = view.convert(view.bounds, to: collection)
            guard !frame.isEmpty, frame.minY.isFinite, answer.frame.insetBy(dx: -1, dy: -1).contains(frame.origin)
            else { return nil }
            return ChatReadingRow(
                key: key,
                frame: frame,
                answerMessageID: answer.answerMessageID,
                answerTop: answer.frame.minY,
                liveAnswerWidth: marker.isLiveAnswer ? answer.frame.width : nil)
        }
    }

    // MARK: Scroller

    func attach(from view: UIView) {
        var parent = view.superview
        while let current = parent, !(current is UICollectionView) {
            parent = current.superview
        }
        guard let collection = parent as? UICollectionView, collection !== self.scroller else { return }
        self.setRoom(.zero)
        ChatScrollWriter.watch(collection)
        self.scroller = collection
        self.lastLayoutInput = nil
        // A horizontal-dominant swipe (drawer, back-swipe, sideways) must not scroll the transcript vertically.
        collection.isDirectionalLockEnabled = true
        self.sentinel?.removeFromSuperview()
        let sentinel = Sentinel(frame: CGRect(origin: .zero, size: collection.bounds.size))
        sentinel.owner = self
        collection.addSubview(sentinel)
        self.sentinel = sentinel
        self.observations = [
            // A reused List can adjust its offset after laying out the new session, without
            // changing its size or insets. Keep the initial live edge pinned, not a reader's swipe.
            collection.observe(\.contentOffset) { [weak self] collection, _ in
                MainActor.assumeIsolated {
                    guard let self, !self.reconciling else { return }
                    if self.policy.cachedPageTopRoom > 0, self.readerOwnsScroll(collection),
                       let geometry = self.geometry(collection), self.policy.releaseCachedPageRoomIfPastTop(geometry)
                    {
                        self.lastLayoutInput = nil
                        self.sentinel?.setNeedsLayout()
                        return
                    }
                    self.observe(collection)
                    guard self.policy.mode == .latest,
                          self.policy.sentTurn == nil, self.policy.jump == nil, !self.readerOwnsScroll(collection),
                          let geometry = self.geometry(collection), !geometry.isAtBottom else { return }
                    self.sentinel?.setNeedsLayout()
                }
            },
            collection.observe(\.contentSize, options: [.old, .new]) { [weak self] collection, change in
                guard let old = change.oldValue, old != change.newValue else { return }
                MainActor.assumeIsolated {
                    self?.sentinel?.setNeedsLayout()
                    let wasPastEnd = collection.contentOffset.y > old.height
                    if wasPastEnd { collection.setNeedsLayout() }
                }
            },
            collection.observe(\.contentInset, options: [.old, .new]) { [weak self] _, change in
                guard change.oldValue != change.newValue else { return }
                MainActor.assumeIsolated {
                    guard let self else { return }
                    // Another writer replaced the inset, and the reply's room with it.
                    if let written = self.writtenInsets, let next = change.newValue {
                        if next.top != written.top { self.room.top = 0 }
                        if next.bottom != written.bottom { self.room.bottom = 0 }
                    }
                    self.sentinel?.setNeedsLayout()
                }
            },
        ]
        sentinel.setNeedsLayout()
    }

    private func geometry(_ scroll: UIScrollView) -> ChatReadingGeometry? {
        guard scroll.window != nil, scroll.bounds.height > 0 else { return nil }
        return ChatReadingGeometry(
            offsetY: scroll.contentOffset.y,
            contentHeight: scroll.contentSize.height,
            viewportHeight: scroll.bounds.height,
            insetTop: scroll.adjustedContentInset.top,
            insetBottom: scroll.adjustedContentInset.bottom,
            floorInset: self.room.bottom,
            roomTop: self.room.top)
    }

    /// The sentinel already coalesces invalidations in UIKit's layout pass. Skip a
    /// repeat notification when neither the viewport nor the rows the policy reads moved.
    private func reconcileIfNeeded(observedPrependFrame: Bool = false) {
        guard !self.reconciling, let collection = self.scroller,
              var geometry = self.geometry(collection) else { return }
        self.observe(collection)
        let tail = self.settlingTail(in: collection)
        geometry.contentHeight -= tail
        let interacting = self.readerOwnsScroll(collection)
        let sentKey = self.policy.sentTurn?.key
        let sentRow = sentKey.flatMap { self.row($0, in: collection) }
        let reference: ChatReadingRowKey? = if case let .turn(id) = self.mode {
            .cell(.row(id))
        } else {
            self.policy.anchor?.key
        }
        let referenceRow: ChatReadingRow? = if interacting || self.policy.prepend != nil {
            nil
        } else if reference == sentKey {
            sentRow
        } else if let reference, let row = self.row(reference, in: collection) {
            row
        } else if case let .answerBlock(run, _)? = reference {
            self.row(.answer(run), in: collection)
        } else {
            nil
        }
        let input = LayoutInput(
            geometry: geometry,
            mode: self.mode,
            interacting: interacting,
            roomTop: self.room.top,
            sent: sentKey,
            sentRow: sentRow,
            reference: reference,
            referenceRow: referenceRow)
        // Prepend counts shown frames even while still. A send waiting for a virtualized row
        // counts attempts until it can fall back to the end, and retains its entrance work.
        let waitingForSend = sentKey != nil && sentRow == nil &&
            (reference == sentKey || self.policy.glide?.distance == nil && self.policy.glide != nil)
        // A reader without an anchor still needs its first mounted top row, even when the
        // collection publishes the same content size before that row becomes available.
        let findingAnchor = self.mode == nil && self.policy.anchor == nil && !interacting
        if self.policy.prepend == nil, !waitingForSend, !findingAnchor, self.entrance == nil {
            guard input != self.lastLayoutInput else { return }
            self.lastLayoutInput = input
        } else {
            self.lastLayoutInput = nil
        }
        self.reconcile(
            collection,
            geometry: geometry,
            tail: tail,
            sentRow: sentRow,
            interacting: interacting,
            observedPrependFrame: observedPrependFrame)
    }

    /// One reconciliation of the committed collection layout. Any new layout dirtied by an
    /// inset or offset write belongs to UIKit, not to a recursive pass under the sentinel.
    private func reconcile(
        _ collection: UICollectionView,
        geometry: ChatReadingGeometry,
        tail: CGFloat,
        sentRow: ChatReadingRow?,
        interacting: Bool,
        observedPrependFrame: Bool)
    {
        self.reconciling = true
        defer {
            self.beginEntrance(in: collection)
            self.reconciling = false
            if self.policy.prepend?.passesSinceLanding != nil || self.policy.prepend == nil {
                self.prependSignpost.end()
            }
        }
        var geometry = geometry
        let floor = self.policy.floor(geometry, row: { _ in sentRow })
        let baseTop = geometry.insetTop - self.room.top
        let available = geometry.viewportHeight - baseTop - geometry.baseInsetBottom
        let sendRoom = self.policy.sentTurn?.alignsAtBottom == true
            ? max(0, available - geometry.contentHeight - floor) : 0
        let headroom = max(sendRoom, self.policy.cachedPageTopRoom)
        if abs(floor - self.room.bottom) > 0.5 || abs(headroom - self.room.top) > 0.5 {
            self.setRoom(UIEdgeInsets(top: headroom, left: 0, bottom: floor, right: 0))
            // UIScrollView updates its insets immediately. Use them for this offset; UIKit can
            // lay out any newly visible cells on the next natural pass.
            guard let adjusted = self.geometry(collection) else { return }
            geometry = adjusted
            geometry.contentHeight -= tail
        }
        self.renameReidentifiedAnchors()
        // Read before the call: layout holds mutable access to policy through its row closure.
        let landing = self.policy.prepend != nil
        let write = self.policy.layout(
            geometry,
            interacting: interacting,
            observedFrame: observedPrependFrame,
            row: { key in
                let found = self.row(key, in: collection)
                // A landing holds the row's content, not its cell chrome; measure it only then.
                guard landing else { return found }
                return found.map { self.withContentTop($0, in: collection) }
            },
            topRow: { self.topRow(in: collection, geometry) })
        let updatedHeadroom = max(sendRoom, self.policy.cachedPageTopRoom)
        if abs(updatedHeadroom - self.room.top) > 0.5 {
            self.setRoom(UIEdgeInsets(top: updatedHeadroom, left: 0, bottom: floor, right: 0))
        }
        self.apply(write, to: collection)
        if !interacting { self.observe(collection) }
    }

    private func apply(_ write: ChatReadingWrite?, to scroll: UIScrollView) {
        guard let write else { return }
        let point = CGPoint(x: scroll.contentOffset.x, y: write.y)
        switch write.reason {
        case .follow:
            ChatScrollWriter.perform("ReadingPosition.follow") { scroll.setContentOffset(point, animated: false) }
        case .turn:
            ChatScrollWriter.perform("ReadingPosition.turn") { scroll.setContentOffset(point, animated: false) }
        case .jump:
            // Unanimated, also for each frame of the glide: UIKit's own animated write reports
            // `.animating`, which releases following.
            ChatScrollWriter.perform("ReadingPosition.jump") { scroll.setContentOffset(point, animated: false) }
        case .anchor:
            // Assign rather than `setContentOffset(_:animated:)`, so an active fling continues.
            ChatScrollSignpost.interval("ReadingRestore") {
                ChatScrollWriter.perform("ReadingPosition.anchor") { scroll.contentOffset = point }
            }
        case .prepend:
            ChatScrollSignpost.interval("ReadingRestore") {
                ChatScrollWriter.perform("ReadingPosition.prepend") { scroll.contentOffset = point }
            }
        }
    }

    /// Full-size and autoresizing: its layout runs after the collection view's in the same pass
    /// whenever it is marked, and viewport size changes mark it. Scrolling never does.
    private final class Sentinel: UIView {
        weak var owner: ChatReadingPosition?

        override init(frame: CGRect) {
            super.init(frame: frame)
            self.isUserInteractionEnabled = false
            self.accessibilityElementsHidden = true
            self.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) {
            fatalError("init(coder:) is not supported")
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            self.owner?.reconcileIfNeeded()
        }
    }

    /// Calls `frame` with the elapsed time once per display frame until it returns false.
    @MainActor
    private final class JumpClock: NSObject {
        private var link: CADisplayLink?
        private var start: CFTimeInterval?
        private let frame: @MainActor (TimeInterval) -> Bool

        init(frame: @escaping @MainActor (TimeInterval) -> Bool) {
            self.frame = frame
            super.init()
            let link = CADisplayLink(target: self, selector: #selector(self.tick(_:)))
            link.add(to: .main, forMode: .common)
            self.link = link
        }

        func stop() {
            self.link?.invalidate()
            self.link = nil
        }

        @objc private func tick(_ link: CADisplayLink) {
            let start = self.start ?? link.timestamp
            self.start = start
            if !self.frame(link.targetTimestamp - start) { self.stop() }
        }
    }

    /// Names one List cell for the owner. No layout callbacks and no geometry work.
    final class Marker: UIView {
        weak var owner: ChatReadingPosition?
        fileprivate(set) var key: ChatReadingRowKey?
        fileprivate var isLiveAnswer = false
        fileprivate var showsOnlyWorking = false
        /// The List row's ForEach identity. List resolves `scrollTo` for rows it has not laid out
        /// only by this identity, not by a reading key or an `.id` inside the row.
        fileprivate var listID: ChatAssistantListCell.ID?

        /// Ungrouped text and Working share a List ID but occupy different native rows.
        fileprivate func readingKey(for key: ChatReadingRowKey) -> ChatReadingRowKey {
            key == .cell(.live) ? .livePart(ObjectIdentifier(self)) : key
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard self.window != nil else { return }
            self.owner?.attach(from: self)
        }
    }
}

/// The composer notes a send it starts with a touch on Send; that message travels from the field.
/// Sends from a hardware key or a Shortcut leave no note and fade in place. One note for the app:
/// a touch and the send it starts are one person's action, consumed by the next sent turn.
@MainActor
enum ChatSendEntrance {
    private static var notedAt: CFTimeInterval?

    static func composerWillSend() {
        self.notedAt = CACurrentMediaTime()
    }

    /// True once per noted send. A send waits for at most a health check or an outbox write.
    static func takeComposerSend() -> Bool {
        defer { self.notedAt = nil }
        guard let notedAt else { return false }
        return CACurrentMediaTime() - notedAt < 5
    }
}

extension ChatReadingPosition {
    /// Names a user bubble and its text inset, so a send's travel lines its text up with the field.
    final class BubbleMarker: UIView {
        var textInset: UIEdgeInsets = .zero
    }

    final class ContentMarker: UIView {}
}

/// Marks a transcript cell's own content inside its spacing and run frame (`ChatReadingRow.contentTop`).
struct ChatReadingContentMarker: UIViewRepresentable {
    func makeUIView(context: Context) -> ChatReadingPosition.ContentMarker {
        let marker = ChatReadingPosition.ContentMarker()
        marker.isUserInteractionEnabled = false
        marker.accessibilityElementsHidden = true
        return marker
    }

    func updateUIView(_ marker: ChatReadingPosition.ContentMarker, context: Context) {}
}

struct ChatReadingBubbleMarker: UIViewRepresentable {
    let textInset: EdgeInsets

    func makeUIView(context: Context) -> ChatReadingPosition.BubbleMarker {
        let marker = ChatReadingPosition.BubbleMarker()
        marker.isUserInteractionEnabled = false
        marker.accessibilityElementsHidden = true
        return marker
    }

    func updateUIView(_ marker: ChatReadingPosition.BubbleMarker, context: Context) {
        marker.textInset = UIEdgeInsets(
            top: self.textInset.top,
            left: self.textInset.leading,
            bottom: self.textInset.bottom,
            right: self.textInset.trailing)
    }
}

struct ChatReadingRowMarker: UIViewRepresentable {
    let key: ChatReadingRowKey
    let owner: ChatReadingPosition
    var isLiveAnswer = false
    var showsOnlyWorking = false
    var listID: ChatAssistantListCell.ID?

    func makeUIView(context: Context) -> ChatReadingPosition.Marker {
        let marker = ChatReadingPosition.Marker()
        marker.isUserInteractionEnabled = false
        marker.accessibilityElementsHidden = true
        marker.owner = self.owner
        return marker
    }

    func updateUIView(_ marker: ChatReadingPosition.Marker, context: Context) {
        marker.owner = self.owner
        marker.isLiveAnswer = self.isLiveAnswer
        marker.showsOnlyWorking = self.showsOnlyWorking
        marker.listID = self.listID
        self.owner.register(marker, key: self.key)
    }

    static func dismantleUIView(_ marker: ChatReadingPosition.Marker, coordinator: ()) {
        marker.owner?.unregister(marker)
        marker.owner = nil
    }
}

extension EnvironmentValues {
    @Entry var openClawReadingPosition: ChatReadingPosition?
    @Entry var openClawReadingAnswerRun: String?
}
#endif
