import SwiftUI
#if os(iOS)
import UIKit
#endif

@MainActor
struct ChatTypingIndicatorBubble: View {
    @Environment(\.openClawAssistantRunContent) private var isRunContent
    private(set) var column = ChatTranscriptIconColumn()
    let showsAssistantAvatar: Bool
    #if os(iOS)
    let status: String?
    var isAnswering = false
    // Move the existing space below the live list cell inside its control, keeping the ink in place.
    static let inspectionPadding: CGFloat = 10
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var ownLine = ChatWorkingLabelLine()
    @State private var opacity = 1.0
    var toolLabel: String?
    var openTools: (() -> Void)?
    var reachesPastRow = false
    var line: ChatWorkingLabelLine?
    var turn = ""

    private struct Change: Equatable {
        let label: String?
        let reduced: Bool
    }
    #else
    @State private var startedAt = Date()
    let runIdentity: String
    let outputTokens: Int?
    let status: String?
    #endif

    var body: some View {
        #if os(iOS)
        Group {
            if let openTools {
                Button(action: openTools) {
                    self.row
                        .padding(.bottom, Self.inspectionPadding)
                        .padding(.trailing, ChatWorkingTouchArea.sideReach)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .background {
                    if self.reachesPastRow { ChatWorkingTouchArea(open: openTools) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityLabel(Text(verbatim: self.accessibleStatus))
                .accessibilityIdentifier("chat-working-status")
            } else {
                self.row
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.bottom, Self.inspectionPadding)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(Text(verbatim: self.accessibleStatus))
                    .accessibilityIdentifier("chat-working-status")
            }
        }
        .task(id: Change(label: self.label, reduced: self.reduceMotion)) { await self.swapLabel() }
        #else
        self.row
            .frame(maxWidth: .infinity, alignment: .leading)
            .focusable(false)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(verbatim: self.accessibleStatus))
        #endif
    }

    private var accessibleStatus: String {
        #if os(iOS)
        self.visibleStatus ?? String(localized: "Working")
        #else
        self.status ?? String(localized: "Writing")
        #endif
    }

    private var row: some View {
        HStack(spacing: 8) {
            if self.showsAssistantAvatar, !self.isRunContent { ChatAssistantAvatar(size: 28) }
            HStack(spacing: self.column.spacing) {
                #if os(iOS)
                ChatWorkingClawView(artworkSize: 20)
                    .frame(width: self.column.width)
                ZStack(alignment: .leading) {
                    // Keep the line's height while it shows the claw alone.
                    Text(verbatim: " ").hidden()
                    Text(verbatim: self.visibleStatus ?? "")
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                // One style in every state, the transcript's reading size, as the tool rows beside it.
                .font(OpenClawChatTypography.transcriptBody)
                .modifier(ChatTextShimmer(
                    active: !self.reduceMotion && self.hold.shown != nil,
                    base: Color(uiColor: .secondaryLabel),
                    highlight: self.hold.shown == nil ? OpenClawChatTheme.muted
                        : self.reduceMotion ? Color(uiColor: .secondaryLabel) : OpenClawChatTheme.assistantText))
                .opacity(self.opacity)
                #else
                ChatWorkingClawView().frame(width: self.column.width)
                self.ordinaryStatus.foregroundStyle(.secondary)
                #endif
            }
            .padding(.vertical, 5)
        }
    }

    #if os(iOS)
    /// A running tool names the step; otherwise the run's phase or “Thinking”.
    var label: String? {
        self.toolLabel ?? self.status
    }

    private var hold: ChatWorkingLabelHold {
        get { (self.line ?? self.ownLine).hold(for: self.turn) }
        nonmutating set { (self.line ?? self.ownLine).keep(newValue, for: self.turn) }
    }

    private var visibleStatus: String? {
        self.hold.shown ?? (self.isAnswering ? String(localized: "Working") : nil)
    }
    #else
    private var ordinaryStatus: some View {
        ChatWorkingStatusText(
            startedAt: self.startedAt,
            seed: self.runIdentity,
            outputTokens: self.outputTokens,
            status: self.status)
    }
    #endif

    #if os(iOS)
    private func swapLabel() async {
        if self.reduceMotion {
            var transaction = Transaction(animation: nil)
            transaction.disablesAnimations = true
            withTransaction(transaction) {
                self.hold = ChatWorkingLabelHold(shown: self.label)
                self.opacity = 1
            }
            return
        }
        guard self.hold.shown != self.label else {
            withAnimation(.easeOut(duration: 0.105)) { self.opacity = 1 }
            return
        }
        // Each new event cancels the previous task: only the newest label waits out the hold, so the
        // phases or calls that pass meanwhile are skipped, never flashed. The sheet still lists every call.
        do {
            try await Task.sleep(until: self.hold.until, clock: .continuous)
            try Task.checkCancellation()
            withAnimation(.easeIn(duration: 0.075)) { self.opacity = 0 }
            try await Task.sleep(for: .milliseconds(75))
            try Task.checkCancellation()
            self.hold.show(self.label, isTool: self.toolLabel != nil, at: .now)
            withAnimation(.easeOut(duration: 0.105)) { self.opacity = 1 }
        } catch {}
    }
    #endif
}

#if os(iOS)
/// The working line's label on screen and how long it holds. A label stays at least 0.4 s (a tool's
/// title 0.6 s) so a phase that passes faster is skipped instead of flashed.
struct ChatWorkingLabelHold: Equatable {
    private(set) var shown: String?
    private(set) var until = ContinuousClock.now

    init(shown: String? = nil) {
        self.shown = shown
    }

    /// Shows `label` once the label on screen has held its time; otherwise keeps it and returns false.
    @discardableResult
    mutating func show(_ label: String?, isTool: Bool, at now: ContinuousClock.Instant) -> Bool {
        guard now >= self.until else { return false }
        if label != self.shown, label != nil {
            self.until = now.advanced(by: .milliseconds(isTool ? 600 : 400))
        }
        self.shown = label
        return true
    }
}

@MainActor
@Observable
final class ChatWorkingLabelLine {
    private var kept = (turn: "", hold: ChatWorkingLabelHold())

    func hold(for turn: String) -> ChatWorkingLabelHold {
        self.kept.turn == turn ? self.kept.hold : ChatWorkingLabelHold()
    }

    func keep(_ hold: ChatWorkingLabelHold, for turn: String) {
        self.kept = (turn, hold)
    }
}
#endif

#if os(iOS)
private struct ChatWorkingTouchArea: UIViewRepresentable {
    static let sideReach: CGFloat = 12
    let open: () -> Void

    func makeUIView(context: Context) -> Area {
        Area()
    }

    func updateUIView(_ area: Area, context: Context) {
        area.open = self.open
        area.tap.isEnabled = context.environment.isEnabled
    }

    static func dismantleUIView(_ area: Area, coordinator: ()) {
        area.tap.view?.removeGestureRecognizer(area.tap)
    }

    final class Area: UIView, UIGestureRecognizerDelegate {
        var open: () -> Void = {}
        private weak var cell: UIView?
        lazy var tap: UITapGestureRecognizer = {
            let tap = UITapGestureRecognizer(target: self, action: #selector(self.didTap))
            tap.cancelsTouchesInView = false
            tap.delegate = self
            return tap
        }()

        override func didMoveToWindow() {
            super.didMoveToWindow()
            self.isUserInteractionEnabled = false
            self.tap.view?.removeGestureRecognizer(self.tap)
            guard self.window != nil else { return }
            var view = self.superview
            while let current = view, !(current is UICollectionView) {
                if current is UICollectionViewCell { self.cell = current }
                view = current.superview
            }
            view?.addGestureRecognizer(self.tap)
        }

        @objc private func didTap() {
            self.open()
        }

        func gestureRecognizer(_: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            guard let cell else { return false }
            let height = max(44, cell.bounds.height)
            let line = self.convert(self.bounds, to: cell)
            let area = CGRect(
                x: line.minX - ChatWorkingTouchArea.sideReach,
                y: cell.bounds.maxY - height,
                width: line.width + ChatWorkingTouchArea.sideReach,
                height: height)
            return area.contains(touch.location(in: cell))
        }

        func gestureRecognizer(_: UIGestureRecognizer, shouldRequireFailureOf other: UIGestureRecognizer) -> Bool {
            guard let list = self.tap.view, let view = other.view else { return false }
            return view !== list && view.isDescendant(of: list)
        }
    }
}
#endif
