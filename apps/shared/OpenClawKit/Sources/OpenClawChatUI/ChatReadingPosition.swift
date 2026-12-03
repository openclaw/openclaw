import CoreGraphics
import Foundation
#if os(iOS)
import SwiftUI
import UIKit
#endif

/// A transcript List row the reading position can hold.
enum ChatReadingRowKey: Hashable {
    case cell(ChatAssistantListCell.ID)
    /// A run's answer: the live cell while it streams, then the final answer row replacing it.
    /// Finalization is a delete plus an insert, so only this shared key keeps the reader on it.
    case answer(String)
    case answerBlock(run: String, block: String)

    var answerRun: String? {
        if case let .answer(run) = self { return run }
        return nil
    }

    init(_ cell: ChatAssistantListCell) {
        if let runID = cell.group.runID {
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
    var answerTop: CGFloat?
    var liveAnswerWidth: CGFloat?
}

/// The send's springs. `rise` moves the transcript as a unit; `slide` the bubble's
/// sideways move, faster, so the path bends to the trailing side first like the reference.
struct ChatSendMotion: Equatable {
    static let rise = ChatSendMotion(response: 0.36, dampingFraction: 0.80)
    static let slide = ChatSendMotion(response: 0.24, dampingFraction: 1)
    /// Past this the spring is within a tenth of a point on any phone travel; it ends exactly there.
    static let settle: TimeInterval = 0.44

    #if os(iOS)
    /// Additive so a row remeasurement carries both the rest and the visible path with it.
    func animate(_ layer: CALayer, keyPath: String, key: String, from distance: CGFloat, overshoot: CGFloat = 0) {
        guard abs(distance) > 0.5 else { return }
        let animation = CAKeyframeAnimation(keyPath: keyPath)
        animation.isAdditive = true
        animation.duration = Self.settle
        animation.values = (0...52).map { step -> NSNumber in
            let remaining = 1 - self.progress(Self.settle * Double(step) / 52)
            let value = distance * remaining
            return NSNumber(value: Double(remaining < 0 ? min(overshoot, max(-overshoot, value)) : value))
        }
        layer.add(animation, forKey: key)
    }
    #endif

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
/// turn above the composer, `nil` reads: the row at the top of the viewport stays at
/// its screen Y.
///
/// List itself writes the offset too: it compensates rows that self-size above the viewport, and
/// around a prepend it re-estimates the rows above and compensates that (a -746 then +744 pt pair
/// in the harness). So every correction is measured in screen space or from the end of the
/// content, both of which List's compensation leaves unchanged, never from a row's content
/// position alone, which would count List's compensation twice.
struct ChatReadingPolicy {
    /// Room for the activity and the first line above the composer.
    static let replyRoom: CGFloat = 96
    /// Layout passes a prepend may wait for its rows before it is abandoned.
    static let prependPassLimit = 30
    /// Passes after the rows land that still hold the position while List settles their sizes.
    static let prependSettlePasses = 3

    struct Anchor: Equatable {
        var key: ChatReadingRowKey
        /// Row top in content coordinates.
        var top: CGFloat
        var answerTop: CGFloat?
        var liveAnswerWidth: CGFloat?
        /// Offset when `top` was measured: `top - offsetY` is the row's screen Y.
        var offsetY: CGFloat

        init(_ row: ChatReadingRow, offsetY: CGFloat) {
            self.key = row.key
            self.top = row.frame.minY
            self.answerTop = row.answerTop
            self.liveAnswerWidth = row.liveAnswerWidth
            self.offsetY = offsetY
        }
    }

    /// A disclosure toggle in flight: its layout change keeps the tapped header's screen Y.
    struct Disclosure: Equatable {
        var resumesFollowing: Bool
    }

    /// An older page about to land above the reader, usually mid-fling. Everything from the
    /// viewport down is unchanged by it, so the distance from the end of the content is the
    /// reading position. List's compensation moves content height and offset together and the
    /// reader's fling is re-read on every pass without new content, so neither is undone.
    struct Prepend: Equatable {
        var distanceFromEnd: CGFloat
        var contentHeight: CGFloat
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
        var progress: CGFloat = 0
    }

    /// The latest sent turn. Its room under the content lasts until the next send or session reset,
    /// shrinking as the reply fills it, so neither the reply's first row nor its words move the turn.
    struct SentTurn: Equatable {
        var key: ChatReadingRowKey
        /// The last room computed; kept while the turn's row is not laid out.
        var floor: CGFloat = 0
        /// Count only until the sent row first lays out. Recycling it later is not another send.
        var missingPasses: Int? = 0
    }

    /// A send's glide from where the transcript was to the turn's rest, on `ChatSendMotion.rise`.
    struct Glide: Equatable {
        /// Layout passes allowed for the sent row to become visible.
        static let rowPassLimit = 4
        /// Skip distant history; animate only the last stretch.
        static let maxDistance: CGFloat = 390
        /// Rest minus the offset when the turn's row first laid out; nil until then.
        var distance: CGFloat?
        /// Remember a seek across history even after the new row enters the viewport.
        var skippedHistory = false

        /// Keep the preceding reply above the bubble throughout the rise. Applying the field's
        /// vertical offset to the cell alone drew its text over the previous reply on long sends.
        func riseDistance(from offset: CGFloat, to rest: CGFloat, fieldOffset: CGFloat) -> CGFloat {
            rest - offset + (self.skippedHistory ? 0 : fieldOffset)
        }
    }

    private(set) var mode: ScrollFollowTarget? = .latest
    private(set) var anchor: Anchor?
    private(set) var disclosure: Disclosure?
    private(set) var prepend: Prepend?
    private(set) var jump: Jump?
    private(set) var sentTurn: SentTurn?
    private(set) var glide: Glide?

    /// While a prepend is pending every frame lays out, even if nothing changes: the reader's fling
    /// is re-read before the rows land, and once they land a later, unrelated content change
    /// cannot be read as part of the prepend.
    var needsNextPass: Bool {
        self.prepend != nil || (self.mode != nil && self.sentTurn?.missingPasses != nil)
    }

    /// Send, session open, a turn leaving the transcript, the reader's scroll starting.
    mutating func setMode(_ mode: ScrollFollowTarget?) {
        guard mode != self.mode else { return }
        self.mode = mode
        self.anchor = nil
        self.disclosure = nil
        self.prepend = nil
        self.jump = nil
        self.glide = nil
    }

    /// Sending returns to the live edge. Only a reader gesture stops following the reply.
    mutating func turnSent(_ id: UUID, glides: Bool) {
        self.setMode(.latest)
        self.jump = nil
        self.sentTurn = SentTurn(key: .cell(.row(id)))
        self.glide = glides ? Glide() : nil
    }

    /// The room under the content that lets the sent turn reach its rest; zero once the reply fills
    /// it. Computed before each layout write; the caller adds it to the scroller's bottom inset.
    mutating func floor(
        _ geometry: ChatReadingGeometry,
        interacting: Bool = false,
        row: (ChatReadingRowKey) -> ChatReadingRow?) -> CGFloat
    {
        guard var sent = self.sentTurn else { return 0 }
        // Changing the bottom inset while the reader drags or bounces asks List to move
        // the content under their finger. Recompute it from their resting point at idle.
        guard !interacting else { return sent.floor }
        let end = geometry.contentHeight - geometry.viewportHeight + geometry.baseInsetBottom
        let roomForSend = row(sent.key).map { Self.restOffset($0, geometry: geometry) - end } ?? sent.floor
        // List may have clamped its offset already when the working row disappears. Keep
        // enough room for the row's last screen position, not the shorter list's new end.
        var roomForReader: CGFloat = 0
        if self.mode == nil, let anchor = self.anchor, let current = row(anchor.key) {
            roomForReader = anchor.offsetY + (current.frame.minY - anchor.top) - end
        } else if self.mode == nil {
            roomForReader = min(sent.floor, geometry.offsetY - end)
        }
        sent.floor = max(0, max(roomForSend, roomForReader).rounded(.up))
        self.sentTurn = sent
        return sent.floor
    }

    /// Rest the bottom of the sent row above the composer for one or several lines.
    static func restOffset(_ turn: ChatReadingRow, geometry: ChatReadingGeometry) -> CGFloat {
        turn.frame.maxY + self.replyRoom - geometry.viewportHeight + geometry.baseInsetBottom
    }

    /// Once the row is realized, commit its rest. Core Animation presents the remaining
    /// distance without waiting for List to measure the preceding reply on the main thread.
    mutating func commitSendGlide() {
        self.glide = nil
    }

    /// Resume following only at the actual bottom; elsewhere keep the line the reader chose.
    mutating func readerSettled(_ geometry: ChatReadingGeometry, topRow: @autoclosure () -> ChatReadingRow?) {
        if geometry.isAtBottom {
            self.setMode(.latest)
            return
        }
        self.setMode(nil)
        self.disclosure = nil
        self.anchor = topRow().map { Anchor($0, offsetY: geometry.offsetY) }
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
    mutating func olderPageWillPrepend(_ geometry: ChatReadingGeometry) {
        guard self.mode == nil else { return }
        self.prepend = Prepend(
            distanceFromEnd: geometry.contentHeight - geometry.offsetY,
            contentHeight: geometry.contentHeight)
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
        self.jump = Jump(distance: distance, duration: 0.32 + 0.22 * Double(distance / limit))
        return Self.write(geometry.bottomOffset - distance, .jump, from: geometry)
    }

    /// Ease in from the position the reader sees. A List remeasurement can move the end
    /// between frames; spend only this frame’s share of the remaining distance.
    mutating func jumpFrame(_ geometry: ChatReadingGeometry, elapsed: TimeInterval) -> ChatReadingWrite? {
        guard let jump else { return nil }
        let t = CGFloat(min(1, max(0, elapsed / jump.duration)))
        if t >= 1 {
            self.jump = nil
            return Self.write(geometry.bottomOffset, .jump, from: geometry)
        }
        let progress = t * t * (3 - 2 * t)
        let step = (progress - jump.progress) / (1 - jump.progress)
        self.jump?.progress = progress
        return Self.write(geometry.offsetY + (geometry.bottomOffset - geometry.offsetY) * step, .jump, from: geometry)
    }

    /// The reader touched the transcript mid-glide: their scroll owns the offset from here.
    mutating func cancelJump() {
        self.jump = nil
    }

    /// A content size, viewport size, inset or keyboard change, after List has laid out its cells.
    /// `interacting`: the reader's finger, fling or system scroll (until SwiftUI reports idle).
    mutating func layout(
        _ geometry: ChatReadingGeometry,
        interacting: Bool,
        row: (ChatReadingRowKey) -> ChatReadingRow?,
        topRow: () -> ChatReadingRow?) -> ChatReadingWrite?
    {
        switch self.mode {
        case .latest:
            if interacting { self.glide = nil }
            // The glide owns the offset until it lands; a follow write would cut it short.
            guard !interacting, self.jump == nil else { return nil }
            if let sent = self.sentTurn, let passes = sent.missingPasses {
                if row(sent.key) == nil {
                    self.sentTurn?.missingPasses = passes + 1
                    guard passes >= Glide.rowPassLimit else { return nil }
                    if self.glide != nil { self.glide?.skippedHistory = true }
                    return Self.write(geometry.bottomOffset, .follow, from: geometry)
                }
                self.sentTurn?.missingPasses = nil
            }
            return self.glided(geometry.bottomOffset, .follow, from: geometry)
        case let .turn(id):
            guard !interacting, let turn = row(.cell(.row(id))) else { return nil }
            return Self.write(geometry.clamped(Self.restOffset(turn, geometry: geometry)), .turn, from: geometry)
        case nil:
            if interacting { self.disclosure = nil }
            if self.prepend != nil { return self.holdPrepend(geometry) }
            // The reader's own scroll owns the offset; List compensates rows sizing above it.
            guard !interacting else { return nil }
            return self.holdAnchor(geometry, row: row, topRow: topRow)
        }
    }

    /// Runs during the reader's fling too: the write is an assignment that does not stop it.
    private mutating func holdPrepend(_ geometry: ChatReadingGeometry) -> ChatReadingWrite? {
        guard var prepend = self.prepend else { return nil }
        prepend.passes += 1
        var write: ChatReadingWrite?
        if abs(geometry.contentHeight - prepend.contentHeight) > 0.5 {
            // Rows changed above the reader: hold the distance from the end. Accepted edge: the
            // reader's fling in the ~2 frames where List changes content at the landing is not kept
            // (~8 pt measured). There List's compensation cannot be told from the reader's scroll:
            // it can land before the content height changes, so observing the offset adopted it.
            write = Self.write(
                geometry.clamped(geometry.contentHeight - prepend.distanceFromEnd),
                .prepend,
                from: geometry)
            prepend.contentHeight = geometry.contentHeight
            prepend.distanceFromEnd = geometry.contentHeight - (write?.y ?? geometry.offsetY)
            prepend.passesSinceLanding = 0
        } else {
            // Unchanged content: the offset moved only by the reader's own scrolling.
            prepend.distanceFromEnd = geometry.contentHeight - geometry.offsetY
            prepend.passesSinceLanding = prepend.passesSinceLanding.map { $0 + 1 }
        }
        let settled = (prepend.passesSinceLanding ?? 0) >= Self.prependSettlePasses ||
            prepend.passes >= Self.prependPassLimit
        self.prepend = settled ? nil : prepend
        // The rows that held the position may be gone; hold the new top row from the next pass.
        if settled { self.anchor = nil }
        return write
    }

    private mutating func holdAnchor(
        _ geometry: ChatReadingGeometry,
        row: (ChatReadingRowKey) -> ChatReadingRow?,
        topRow: () -> ChatReadingRow?) -> ChatReadingWrite?
    {
        guard let anchor else {
            self.anchor = topRow().map { Anchor($0, offsetY: geometry.offsetY) }
            return nil
        }
        guard let current = row(anchor.key) else {
            if case let .answerBlock(run, _) = anchor.key {
                // The block can be absent during replacement or change text. Keep the owning
                // answer in place while waiting for a matching laid-out block.
                guard let priorTop = anchor.answerTop, let answer = row(.answer(run)) else { return nil }
                let target = answer.frame.minY - (priorTop - anchor.offsetY)
                return Self.write(geometry.clamped(target), .anchor, from: geometry)
            }
            self.anchor = topRow().map { Anchor($0, offsetY: geometry.offsetY) }
            return nil
        }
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

    /// Keep the bounded starting distance while List realizes the turn. Once its rest is
    /// committed the render server animates this distance, independently of later layout passes.
    private mutating func glided(
        _ target: CGFloat,
        _ reason: ChatReadingWrite.Reason,
        from geometry: ChatReadingGeometry) -> ChatReadingWrite?
    {
        guard var glide = self.glide else { return Self.write(target, reason, from: geometry) }
        let travel = target - geometry.offsetY
        // A keyboard dismissal exposes the rest of this screen. That is a normal send,
        // not a trip through distant history that needs a cut.
        if glide.distance == nil, abs(travel) > geometry.viewportHeight - geometry.insetTop {
            glide.skippedHistory = true
        }
        let distance = glide.distance ?? (glide.skippedHistory
            ? min(max(travel, -Glide.maxDistance), Glide.maxDistance) : travel)
        glide.distance = distance
        self.glide = glide
        return Self.write(target - distance, reason, from: geometry)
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

#if os(iOS)
/// The one writer of the iOS transcript's content offset. Attached once to the List's
/// UICollectionView, it applies `ChatReadingPolicy` in the layout pass that changed the content,
/// after List has placed its cells and before the frame renders.
///
/// Triggers: content size changes, viewport size changes (a full-size autoresizing sentinel, so
/// scrolling never runs it), content inset changes, keyboard frame changes, and explicit events.
/// Nothing runs per scroll frame, except while an older page is landing (at most 30 frames).
@MainActor
final class ChatReadingPosition {
    private var policy = ChatReadingPolicy()
    /// Reader-scroll state between SwiftUI's interacting and idle phases.
    weak var follow: ChatScrollFollowState?
    private weak var scroller: UICollectionView?
    private var sentinel: Sentinel?
    private var observations: [NSKeyValueObservation] = []
    private var rows: [ChatReadingRowKey: WeakMarker] = [:]
    private var blocks: [ObjectIdentifier: WeakMarker] = [:]
    private var reconciling = false
    private var jumpClock: JumpClock?
    private var replyClock: JumpClock?
    private var previousGeometry: ChatReadingGeometry?
    private var prependSignpost = ChatScrollSignpostInterval("OlderPagePrepend")
    /// Space owned by the sent turn. SwiftUI owns the rest of each inset (header, keyboard and dock).
    private var room = UIEdgeInsets.zero
    private var writtenInsets: UIEdgeInsets?
    private var entrance: Entrance?
    private var fieldAtSend: (time: CFTimeInterval, text: CGRect, offsetY: CGFloat)?
    private var keyboardSendOrigin: CGFloat?
    private var keyboardSendAnimation: (duration: TimeInterval, options: UIView.AnimationOptions)?
    /// The run's live cell shows only the working row, no words.
    var workingRowOnly = false

    private struct WeakMarker {
        weak var marker: Marker?
    }

    /// The sent message's way in, from the captured composer field to its row, drawn by moving
    /// the row's cell layer (render only; the row's layout and accessibility frame are at rest).
    /// Otherwise a short fade in place.
    private struct Entrance {
        var key: ChatReadingRowKey
        var field: CGRect?
        weak var layer: CALayer?
        /// The working row under the slot, hidden while the message rises past it.
        weak var working: CALayer?
    }

    var mode: ScrollFollowTarget? {
        self.policy.mode
    }

    func setMode(_ mode: ScrollFollowTarget?) {
        if mode != self.policy.mode, self.entrance != nil {
            // Give the gesture the offset it touched, not the model's already committed rest.
            if mode == nil, let collection = self.scroller,
               collection.layer.animation(forKey: "openclaw.sendRise") != nil,
               let presented = collection.layer.presentation()?.bounds.origin
            {
                self.finishEntrance()
                ChatScrollWriter.perform("ReadingPosition.turn") { collection.contentOffset = presented }
            } else {
                self.finishEntrance()
            }
        }
        self.policy.setMode(mode)
        self.sentinel?.setNeedsLayout()
    }

    func readerSettled() {
        guard let collection = self.scroller, let geometry = self.geometry(collection) else {
            self.policy.setMode(nil)
            return
        }
        self.policy.readerSettled(geometry, topRow: self.topRow(in: collection, geometry))
        self.sentinel?.setNeedsLayout()
    }

    func disclosureWillToggle() {
        guard let collection = self.scroller, let geometry = self.geometry(collection) else { return }
        self.policy.disclosureWillToggle(geometry, topRow: self.topRow(in: collection, geometry))
    }

    func disclosureDidSettle() {
        guard let collection = self.scroller, let geometry = self.geometry(collection) else { return }
        self.policy.disclosureDidSettle(geometry)
    }

    func olderPageWillPrepend() {
        ChatBehaviorProbe.mark("older-prepend")
        guard let collection = self.scroller, let geometry = self.geometry(collection) else { return }
        self.policy.olderPageWillPrepend(geometry)
        guard self.policy.prepend != nil else { return }
        self.prependSignpost.begin()
        self.sentinel?.setNeedsLayout()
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
        guard let collection = self.scroller, let geometry = self.geometry(collection),
              let row = self.row(.cell(.row(id)), in: collection) else { return false }
        self.jumpClock?.stop()
        self.jumpClock = nil
        self.policy.setMode(nil)
        let top = -geometry.insetTop
        let bottom = max(top, geometry.contentHeight + geometry.insetBottom - geometry.viewportHeight)
        let y = min(max(row.frame.minY - geometry.insetTop - 8, top), bottom)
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

    /// Keyboard avoidance may move only the safe area; measure after it.
    func keyboardFrameChanged() {
        if self.follow?.isKeyboardTransitioning == false {
            self.keyboardSendOrigin = nil
            self.keyboardSendAnimation = nil
        }
        self.sentinel?.setNeedsLayout()
    }

    func keyboardWillHide(_ note: Notification) {
        guard self.keyboardSendOrigin != nil,
              let duration = note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double,
              let curve = note.userInfo?[UIResponder.keyboardAnimationCurveUserInfoKey] as? UInt else { return }
        self.keyboardSendAnimation = (duration, [
            .beginFromCurrentState,
            .allowUserInteraction,
            UIView.AnimationOptions(rawValue: curve << 16),
        ])
        self.sentinel?.setNeedsLayout()
    }

    func reset() {
        self.replyClock?.stop()
        self.replyClock = nil
        self.previousGeometry = nil
        self.jumpClock?.stop()
        self.jumpClock = nil
        self.finishEntrance()
        self.policy = ChatReadingPolicy()
        self.fieldAtSend = nil
        self.keyboardSendOrigin = nil
        self.keyboardSendAnimation = nil
        self.setRoom(.zero)
        self.prependSignpost.end()
        self.sentinel?.setNeedsLayout()
    }

    // MARK: Send

    /// A message was sent: it rests in the next layout pass, the transcript glides there, and the
    /// message travels from the composer field (a touch on Send) or fades in place.
    /// Reduce Motion: nothing moves or fades; the message is simply there.
    func turnSent(in messages: [OpenClawChatMessage], dismissingKeyboard: Bool) {
        guard let id = messages.last(where: { $0.role.lowercased() == "user" })?.presentationID else { return }
        self.jumpClock?.stop()
        self.jumpClock = nil
        self.finishEntrance()
        self.replyClock?.stop()
        self.replyClock = nil
        let reduceMotion = UIAccessibility.isReduceMotionEnabled
        // Keyboard avoidance already animates the transcript into the newly exposed space.
        // A second bounds animation on the collection sends the history up before it descends.
        let glides = !reduceMotion && !dismissingKeyboard
        self.policy.turnSent(id, glides: glides)
        self.follow?.isGlidingToSentTurn = glides
        let touch = self.fieldAtSend.flatMap { CACurrentMediaTime() - $0.time < 5 ? $0 : nil }
        self.keyboardSendOrigin = dismissingKeyboard && !reduceMotion ? touch?.offsetY : nil
        self.keyboardSendAnimation = nil
        self.fieldAtSend = nil
        self.entrance = glides ? Entrance(key: .cell(.row(id)), field: touch?.text) : nil
        self.sentinel?.setNeedsLayout()
    }

    /// Commit the rest once and move the presentation from the field to it. A display-link
    /// offset write here missed the middle of the rise while List realized distant history.
    private func beginEntrance(in collection: UICollectionView) {
        guard var entrance = self.entrance else { return }
        if entrance.layer != nil {
            self.holdWorkingRow(in: collection)
            return
        }
        guard let glide = self.policy.glide, glide.distance != nil, let geometry = self.geometry(collection),
              let cell = self.cell(for: entrance.key, in: collection) else { return }
        let hasReply = self.hasRow(below: entrance.key, in: collection)
        let start = entrance.field.flatMap { Self.travelStart(of: cell, from: $0) } ?? .zero
        self.policy.commitSendGlide()
        let rest = self.policy.layout(
            geometry, interacting: false, row: { self.row($0, in: collection) }, topRow: { nil })
        entrance.layer = cell.layer
        self.entrance = entrance
        let key = entrance.key
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        CATransaction.setCompletionBlock { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.entrance?.key == key else { return }
                self.finishEntrance()
            }
        }
        self.apply(rest, to: collection)
        let rise = glide.riseDistance(
            from: geometry.offsetY,
            to: rest?.y ?? geometry.offsetY,
            fieldOffset: hasReply ? 0 : start.y)
        ChatSendMotion.rise.animate(
            collection.layer,
            keyPath: "bounds.origin.y",
            key: "openclaw.sendRise",
            from: -rise,
            overshoot: 5)
        if !hasReply, entrance.field != nil {
            ChatSendMotion.slide.animate(cell.layer, keyPath: "position.x", key: "openclaw.sendSlide", from: start.x)
            self.holdWorkingRow(in: collection)
        } else if !hasReply {
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = 0
            fade.toValue = 1
            fade.duration = 0.2
            cell.layer.add(fade, forKey: "openclaw.sendArrival")
        }
        CATransaction.commit()
    }

    private func finishEntrance() {
        self.follow?.isGlidingToSentTurn = false
        self.scroller?.layer.removeAnimation(forKey: "openclaw.sendRise")
        self.entrance?.layer?.removeAnimation(forKey: "openclaw.sendSlide")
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
                  (key == .cell(.live) || key.answerRun != nil) &&
                      (self.row(key, in: collection)?.frame.minY ?? 0) >= turn.frame.maxY - 0.5
              }),
              let layer = self.cell(for: key, in: collection)?.layer else { return }
        guard entrance.working !== layer else { return }
        entrance.working?.opacity = 1
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layer.opacity = 0
        CATransaction.commit()
        entrance.working = layer
        self.entrance = entrance
    }

    /// Freeze the field while the keyboard is still up. By the time List lays out the sent cell,
    /// the cleared field is already heading down with the keyboard.
    func composerWillSend() {
        self.fieldAtSend = nil
        guard let collection = self.scroller, let window = collection.window,
              let field = Self.composerField(in: window, excluding: collection),
              !field.isHidden, field.alpha > 0.01 else { return }
        let inset = field.textContainerInset
        let padding = field.textContainer.lineFragmentPadding
        let box = field.convert(field.bounds, to: window)
        let text = CGRect(
            x: box.minX + inset.left + padding,
            y: box.minY + inset.top,
            width: box.width,
            height: max(0, box.height - inset.top - inset.bottom))
        self.fieldAtSend = (CACurrentMediaTime(), text, collection.contentOffset.y)
    }

    private static func travelStart(of cell: UICollectionViewCell, from text: CGRect) -> CGPoint? {
        guard let window = cell.window else { return nil }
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

    private static func bubbleMarker(in view: UIView) -> BubbleMarker? {
        for subview in view.subviews {
            if let marker = subview as? BubbleMarker { return marker }
            if let marker = bubbleMarker(in: subview) { return marker }
        }
        return nil
    }

    /// A laid-out row under this one (the reply's first row).
    private func hasRow(below key: ChatReadingRowKey, in collection: UICollectionView) -> Bool {
        guard let turn = self.row(key, in: collection) else { return false }
        return self.rows.contains { other, entry in
            // The working row alone is not a reply: the message rises past it, hidden meanwhile.
            if self.workingRowOnly, other == .cell(.live) || other.answerRun != nil { return false }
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
        if case .answerBlock = key {
            let changed = marker.key != key || self.blocks[ObjectIdentifier(marker)] == nil
            marker.key = key
            self.blocks[ObjectIdentifier(marker)] = WeakMarker(marker: marker)
            if changed, self.policy.anchor?.key == key { self.sentinel?.setNeedsLayout() }
            return
        }
        if let old = marker.key, old != key, self.rows[old]?.marker === marker {
            self.rows[old] = nil
        }
        marker.key = key
        self.rows[key] = WeakMarker(marker: marker)
        // A sent turn's row registers after the layout pass that added it; that pass found no
        // row to place, so place it now instead of leaving it under the composer.
        var awaited = key == self.policy.sentTurn?.key
        if case let .turn(id) = self.policy.mode, key == .cell(.row(id)) { awaited = true }
        if awaited { self.sentinel?.setNeedsLayout() }
    }

    func unregister(_ marker: Marker) {
        self.blocks.removeValue(forKey: ObjectIdentifier(marker))
        if let key = marker.key, self.rows[key]?.marker === marker {
            self.rows[key] = nil
        }
        marker.key = nil
    }

    func isTurnRealized(_ id: UUID) -> Bool {
        guard let collection = self.scroller else { return false }
        return self.row(.cell(.row(id)), in: collection) != nil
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
        return ChatReadingRow(key: key, frame: frame)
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
        self.previousGeometry = nil
        // A horizontal-dominant swipe (drawer, back-swipe, sideways) must not scroll the transcript vertically.
        collection.isDirectionalLockEnabled = true
        self.sentinel?.removeFromSuperview()
        let sentinel = Sentinel(frame: CGRect(origin: .zero, size: collection.bounds.size))
        sentinel.owner = self
        collection.addSubview(sentinel)
        self.sentinel = sentinel
        self.observations = [
            collection.observe(\.contentSize, options: [.old, .new]) { [weak self] _, change in
                guard change.oldValue != change.newValue else { return }
                MainActor.assumeIsolated { self?.sentinel?.setNeedsLayout() }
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
            floorInset: self.room.bottom)
    }

    /// Runs after the collection view's own layout pass, in the same commit.
    fileprivate func reconcile() {
        guard !self.reconciling, let collection = self.scroller else { return }
        self.reconciling = true
        defer {
            self.reconciling = false
            // The older page landed (or was abandoned): close its interval. Until it settles, lay
            // out every frame so the reader's fling is re-read between passes.
            if self.policy.prepend?.passesSinceLanding != nil || self.policy.prepend == nil {
                self.prependSignpost.end()
            }
            if self.policy.needsNextPass { self.sentinel?.setNeedsLayout() }
        }
        // A write re-lays out the cells, which can resize them again; converge within this pass.
        defer { self.beginEntrance(in: collection) }
        for _ in 0..<3 {
            guard let geometry = self.geometry(collection) else { return }
            let interacting = collection.isTracking || collection.isDragging || collection.isDecelerating ||
                self.follow?.isUserScrolling == true
            // Use the actual content height, including the working row. Its replacement by
            // the first text must not remove a row's worth of legal scroll range.
            let floor = self.policy.floor(geometry, interacting: interacting, row: { self.row($0, in: collection) })
            let available = geometry.viewportHeight - (geometry.insetTop - self.room.top) - geometry.baseInsetBottom
            let headroom = self.policy.sentTurn == nil ? 0 : max(0, available - geometry.contentHeight - floor)
            if abs(floor - self.room.bottom) > 0.5 || abs(headroom - self.room.top) > 0.5 {
                self.setRoom(UIEdgeInsets(top: headroom, left: 0, bottom: floor, right: 0))
                collection.layoutIfNeeded()
                continue
            }
            let previous = self.previousGeometry
            self.previousGeometry = geometry
            guard let write = self.policy.layout(
                geometry,
                interacting: interacting,
                row: { self.row($0, in: collection) },
                topRow: { self.topRow(in: collection, geometry) }) else { return }
            // The keyboard was heading for the old end. Include the newly laid-out turn in
            // that motion instead of applying its full height in the first rendered frame.
            if write.reason == .follow, let origin = self.keyboardSendOrigin,
               let motion = self.keyboardSendAnimation, self.policy.sentTurn?.missingPasses == nil
            {
                self.keyboardSendOrigin = nil
                self.keyboardSendAnimation = nil
                let x = collection.contentOffset.x
                UIView.performWithoutAnimation { collection.contentOffset = CGPoint(x: x, y: origin) }
                UIView.animate(withDuration: motion.duration, delay: 0, options: motion.options) {
                    collection.contentOffset = CGPoint(x: x, y: write.y)
                }
                return
            }
            if write.reason == .follow, self.policy.glide == nil, self.entrance == nil,
               self.follow?.isKeyboardTransitioning != true, !UIAccessibility.isReduceMotionEnabled,
               let previous, previous.viewportHeight == geometry.viewportHeight,
               previous.baseInsetBottom == geometry.baseInsetBottom
            {
                if self.replyClock != nil { return }
                if self.workingRowOnly || self.policy.sentTurn != nil,
                   write.y > geometry.offsetY, geometry.bottomOffset > previous.bottomOffset
                {
                    guard self.advanceReply(by: 1.0 / 60) else { return }
                    var previousTick: TimeInterval = 0
                    self.replyClock = JumpClock { [weak self] elapsed in
                        defer { previousTick = elapsed }
                        return self?.advanceReply(by: elapsed - previousTick) ?? false
                    }
                    return
                }
            }
            self.apply(write, to: collection)
            collection.layoutIfNeeded()
        }
    }

    /// Follow the moving end, not an old offset. Limit each frame so a paragraph arriving
    /// at once or a delayed display callback cannot teleport the transcript.
    private func advanceReply(by interval: TimeInterval) -> Bool {
        guard let collection = self.scroller, let geometry = self.geometry(collection), self.mode == .latest,
              self.policy.jump == nil, self.policy.glide == nil, !collection.isTracking, !collection.isDragging,
              !collection.isDecelerating, self.follow?.isUserScrolling != true,
              self.follow?.isKeyboardTransitioning != true, !UIAccessibility.isReduceMotionEnabled
        else {
            self.replyClock = nil
            self.sentinel?.setNeedsLayout()
            return false
        }
        let gap = geometry.bottomOffset - geometry.offsetY
        // Let successive wraps overlap instead of racing to rest before each next line.
        // A batch of paragraphs still advances at reading speed, not a viewport per second.
        let viewport = max(1, geometry.viewportHeight - geometry.insetTop - geometry.baseInsetBottom)
        let limit = min(240, viewport * 0.4) * interval
        // UICollectionView rounds offsets to physical pixels. A smaller step can round
        // back to the current offset forever, just short of the live edge.
        let pixel = 1 / max(1, collection.traitCollection.displayScale)
        let distance = min(abs(gap), limit, max(pixel, abs(gap) * (1 - exp(-5 * interval))))
        let step = gap < 0 ? -distance : distance
        let settled = abs(gap) <= pixel
        self.apply(
            ChatReadingWrite(y: settled ? geometry.bottomOffset : geometry.offsetY + step, reason: .follow),
            to: collection)
        if settled { self.replyClock = nil }
        return !settled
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
            self.owner?.reconcile()
        }
    }

    /// Calls `frame` with the elapsed time once per display frame until it returns false.
    @MainActor
    private final class JumpClock: NSObject {
        private var link: CADisplayLink?
        private var previousTarget: CFTimeInterval?
        private var elapsed: TimeInterval = 0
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
            // Realizing history sometimes skips a refresh. Don't spend several missed
            // frames of travel on the next visible one; land a little later instead.
            let interval = link.targetTimestamp - (self.previousTarget ?? link.timestamp)
            self.previousTarget = link.targetTimestamp
            self.elapsed += min(max(0, interval), 1.0 / 60)
            if !self.frame(self.elapsed) { self.stop() }
        }
    }

    /// Names one List cell for the owner. No layout callbacks and no geometry work.
    final class Marker: UIView {
        weak var owner: ChatReadingPosition?
        fileprivate(set) var key: ChatReadingRowKey?
        fileprivate var isLiveAnswer = false

        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard self.window != nil else { return }
            self.owner?.attach(from: self)
        }
    }
}

extension ChatReadingPosition {
    /// Names a user bubble and its text inset, so a send's travel lines its text up with the field.
    final class BubbleMarker: UIView {
        var textInset: UIEdgeInsets = .zero
    }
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
