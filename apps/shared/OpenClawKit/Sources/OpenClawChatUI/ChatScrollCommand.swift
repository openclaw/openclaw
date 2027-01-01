import SwiftUI

enum ChatReaderUserTransition: Equatable {
    case unchanged
    case added(UUID)
    case removed(latestRemainingID: UUID?)
}

enum ChatReaderInitialRestorePolicy: Equatable {
    case liveEdge
    case latestTurn
}

func chatReaderInitialRestorePolicy() -> ChatReaderInitialRestorePolicy {
    #if os(iOS)
    .liveEdge
    #else
    .latestTurn
    #endif
}

func chatReaderUserTransition<IDs: BidirectionalCollection<UUID>>(
    previousID: UUID?,
    visibleIDs: IDs,
    startsTurn: (IDs.Index) -> Bool = { _ in true }) -> ChatReaderUserTransition
{
    guard let latest = visibleIDs.indices.last(where: startsTurn) else {
        return previousID == nil ? .unchanged : .removed(latestRemainingID: nil)
    }
    let latestID = visibleIDs[latest]
    guard previousID != latestID else { return .unchanged }
    if let previousID,
       !visibleIDs.indices[..<latest].reversed().contains(where: { visibleIDs[$0] == previousID && startsTurn($0) })
    {
        return .removed(latestRemainingID: latestID)
    }
    return .added(latestID)
}

func chatReaderHasNewerContent(
    after messageID: UUID,
    visibleIDs: some BidirectionalCollection<UUID>,
    hasTransientContent: Bool) -> Bool
{
    visibleIDs.indices.dropLast(hasTransientContent ? 0 : 1).reversed().contains { visibleIDs[$0] == messageID }
}

/// `hasNewerContentBelow` is derived structurally (a later message or streaming text exists),
/// which is true from the first Writing tick of a turn even when the whole transcript is on
/// screen. Gating on the live-edge geometry keeps the jump affordance hidden until content is
/// actually below the viewport; without it the button flashes during every reply.
func chatReaderShowsJumpToLatest(
    hasNewerContentBelow: Bool,
    isAtLiveEdge: Bool,
    hasVisibleContent: Bool,
    isLoading: Bool) -> Bool
{
    hasNewerContentBelow && !isAtLiveEdge && hasVisibleContent && !isLoading
}

/// Reader navigation releases following; keyboard avoidance alone keeps the live-edge pin.
func chatReaderScrollReleasesFollow(_ phase: ScrollPhase, keyboardTransition: Bool = false) -> Bool {
    switch phase {
    case .interacting:
        true
    case .animating:
        !keyboardTransition
    case .idle, .tracking, .decelerating:
        false
    @unknown default:
        false
    }
}

enum ScrollFollowTarget: Equatable {
    case latest
    case turn(UUID)
}

/// What the transcript follows. Held by reference and read only by the small views below, so
/// the start and end of a swipe do not re-evaluate the transcript and rebuild every row.
@MainActor
@Observable
final class ChatScrollFollowState {
    #if os(iOS)
    /// The iOS transcript's only offset writer. It owns the mode; reads here are not observed.
    @ObservationIgnored let readingPosition = ChatReadingPosition()
    @ObservationIgnored private var pinnedHistoryStorage: ChatReaderHistorySnapshot?

    var pinnedHistory: ChatReaderHistorySnapshot? {
        guard let pinnedHistoryStorage else { return nil }
        self.access(keyPath: \.pinnedHistory)
        return pinnedHistoryStorage
    }

    func pinHistory(from model: OpenClawChatViewModel, refreshing: Bool = false) {
        guard !model.isShowingCachedTranscript else { return }
        let revision = model.readerHistoryDeletionRevision
        guard refreshing || self.pinnedHistoryStorage?.deletionRevision != revision else { return }
        let snapshot = ChatReaderHistorySnapshot(messages: model.transcriptMessages, deletionRevision: revision)
        if self.pinnedHistoryStorage == nil {
            self.pinnedHistoryStorage = snapshot
        } else {
            self.withMutation(keyPath: \.pinnedHistory) { self.pinnedHistoryStorage = snapshot }
        }
    }

    func releaseHistory() {
        guard self.pinnedHistoryStorage != nil else { return }
        self.withMutation(keyPath: \.pinnedHistory) { self.pinnedHistoryStorage = nil }
    }

    var followTarget: ScrollFollowTarget? {
        get { self.readingPosition.mode }
        set { self.readingPosition.setMode(newValue) }
    }
    #else
    var followTarget: ScrollFollowTarget? = .latest
    #endif
    var isAtLiveEdge = true
    var isUserScrolling = false
    var hasNewerContentBelow = false
    #if os(iOS)
    var isKeyboardTransitioning = false
    var fullyListedSession: OpenClawChatSessionTarget?
    var highlightedReplyOriginal: UUID?
    @ObservationIgnored var newestRowIDs: Set<ChatAssistantListCell.ID> = []
    @ObservationIgnored var omitsOlderRows = false
    #endif

    init() {
        #if os(iOS)
        self.readingPosition.follow = self
        #endif
    }
}

/// Keeps the end of the transcript in view while it follows the latest content.
/// `defaultScrollAnchor(_:for: .sizeChanges)` alone left the offset at 0 while a reply grew
/// thousands of points below the composer, and live words change no timeline revision that
/// could re-scroll. Pin the bottom edge on every height change instead: edge scrolling does not
/// depend on estimated row heights, so later changes (the final row replacing the live bubble,
/// lazy rows measuring) converge on the real end. It runs here, outside the transcript body.
struct ChatScrollFollowAnchorModifier: ViewModifier {
    let scroll: ChatScrollFollowState
    @State private var position = ScrollPosition()

    func body(content: Content) -> some View {
        #if os(iOS)
        content
        #else
        content
            .defaultScrollAnchor(self.follows ? .bottom : nil, for: .sizeChanges)
            .scrollPosition(self.$position)
            .onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height } action: { _, _ in
                guard self.follows else { return }
                withTransaction(Transaction(animation: nil)) { self.position.scrollTo(edge: .bottom) }
            }
        #endif
    }

    private var follows: Bool {
        self.scroll.followTarget == .latest && !self.scroll.isUserScrolling
    }
}

struct ChatJumpToLatestSlot<Content: View>: View {
    let scroll: ChatScrollFollowState
    let hasVisibleContent: Bool
    let isLoading: Bool
    @ViewBuilder let button: Content

    var body: some View {
        if chatReaderShowsJumpToLatest(
            hasNewerContentBelow: self.scroll.hasNewerContentBelow,
            isAtLiveEdge: self.scroll.isAtLiveEdge,
            hasVisibleContent: self.hasVisibleContent,
            isLoading: self.isLoading)
        {
            self.button
                .padding(.bottom, 12)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                .transition(.move(edge: .bottom).combined(with: .opacity))
        }
    }
}

/// The jump button's face: the size of the chat header's round controls on iOS, a compact
/// card circle on macOS.
struct ChatJumpToLatestLabel: View {
    var body: some View {
        #if os(iOS)
        Image(systemName: "arrow.down")
            .font(.system(size: 16, weight: .semibold))
            .frame(width: 44, height: 44)
            .contentShape(Circle())
        #else
        Image(systemName: "arrow.down")
            .font(.system(size: 15, weight: .semibold))
            .frame(width: 36, height: 36)
            .background(
                Circle()
                    .fill(OpenClawChatTheme.subtleCard)
                    .shadow(color: .black.opacity(0.16), radius: 8, y: 3))
            // Padding keeps a ~44pt tap target around the compact visual circle.
            .padding(4)
            .contentShape(Circle())
        #endif
    }
}

/// On iOS the button is the same interactive glass circle as the chat header's controls.
struct ChatJumpToLatestGlass: ViewModifier {
    func body(content: Content) -> some View {
        #if os(iOS)
        if #available(iOS 26.0, *) {
            content.glassEffect(.regular.interactive(), in: .circle)
        } else {
            content.background(.regularMaterial, in: Circle())
        }
        #else
        content
        #endif
    }
}

struct ChatScrollCommand {
    struct Request: Equatable {
        // periphery:ignore - Synthesized Equatable keeps identical scroll requests distinct.
        let id = UUID()
        let targetID: UUID
        let anchor: UnitPoint
        let sessionTarget: OpenClawChatSessionTarget
    }

    private(set) var pending: Request?

    mutating func enqueue(to id: UUID, anchor: UnitPoint, sessionTarget: OpenClawChatSessionTarget) {
        self.pending = Request(targetID: id, anchor: anchor, sessionTarget: sessionTarget)
    }

    mutating func cancel() {
        self.pending = nil
    }

    mutating func cancel(targetID: UUID?) {
        guard let targetID, self.pending?.targetID == targetID else { return }
        self.cancel()
    }

    mutating func take(_ request: Request, sessionTarget: OpenClawChatSessionTarget) -> Request? {
        guard self.pending?.id == request.id else { return nil }
        self.pending = nil
        guard request.sessionTarget == sessionTarget else { return nil }
        return request
    }
}

struct ChatScrollCommandModifier: ViewModifier {
    @Binding var command: ChatScrollCommand
    let currentSessionTarget: @MainActor () -> OpenClawChatSessionTarget
    var shouldNavigate: @MainActor (UUID) -> Bool = { _ in true }

    func body(content: Content) -> some View {
        self.proxyContent(content)
    }

    private func proxyContent(_ content: Content) -> some View {
        ScrollViewReader { proxy in
            content.onChange(of: self.command.pending) { _, request in
                guard let request else { return }
                // Let the new rows lay out without retaining an ID-based scroll constraint.
                DispatchQueue.main.async {
                    guard let command = self.command.take(request, sessionTarget: self.currentSessionTarget()),
                          self.shouldNavigate(command.targetID)
                    else {
                        return
                    }
                    withTransaction(Transaction(animation: nil)) {
                        #if os(iOS)
                        proxy.scrollTo(ChatAssistantListCell.ID.row(command.targetID), anchor: command.anchor)
                        #else
                        proxy.scrollTo(command.targetID, anchor: command.anchor)
                        #endif
                    }
                }
            }
        }
    }
}
