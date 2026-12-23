#if os(iOS)
import SwiftUI

/// Reader-driven older history for the iOS transcript List (web `ui/src/pages/chat/chat-pane-history.ts:292-381`).
@MainActor
final class ChatOlderHistoryReader {
    /// Web `CHAT_HISTORY_PREFETCH_EDGE_PX` (`chat-pane-shared.ts:128`).
    static let prefetchEdge: CGFloat = 1200

    private var lastTopDistance: CGFloat?

    /// True when the reader's own upward scroll moves within the prefetch edge. Layout-driven
    /// offset changes (prepends, keyboard, following) never count as intent.
    func observe(topDistance: CGFloat, readerScrolling: Bool) -> Bool {
        defer { self.lastTopDistance = topDistance }
        guard readerScrolling, let last = self.lastTopDistance else { return false }
        return topDistance < last && topDistance <= Self.prefetchEdge
    }

    /// The transcript's distance from its top changed. A failed read stays manual until "Try again"
    /// succeeds (web `chat-pane-history.ts:332-337`).
    func readerMoved(
        topDistance: CGFloat,
        viewModel: OpenClawChatViewModel,
        scroll: ChatScrollFollowState,
        load: @MainActor () -> Void)
    {
        guard self.observe(topDistance: topDistance, readerScrolling: scroll.isUserScrolling),
              viewModel.canLoadOlderHistory, !viewModel.isLoadingOlderHistory,
              !viewModel.olderHistoryLoadFailed else { return }
        load()
    }

    func reset() {
        self.lastTopDistance = nil
    }
}

extension View {
    /// Requests the next older page after an upward reader scroll near the top of the List. The UIKit
    /// transcript reports its own distance to `ChatOlderHistoryReader.readerMoved`.
    func chatOlderHistoryTrigger(
        _ reader: ChatOlderHistoryReader,
        viewModel: OpenClawChatViewModel,
        scroll: ChatScrollFollowState,
        load: @escaping @MainActor () -> Void) -> some View
    {
        self.onScrollGeometryChange(for: CGFloat.self) { geometry in
            geometry.contentOffset.y + geometry.contentInsets.top
        } action: { _, topDistance in
            reader.readerMoved(topDistance: topDistance, viewModel: viewModel, scroll: scroll, load: load)
        }
        .chatOlderHistoryPrepends(viewModel: viewModel, scroll: scroll)
    }

    /// Lets the view model hold or announce an older page around the reading position.
    func chatOlderHistoryPrepends(viewModel: OpenClawChatViewModel, scroll: ChatScrollFollowState) -> some View {
        self.onChange(of: ObjectIdentifier(viewModel), initial: true) { _, _ in
            let readingPosition = scroll.readingPosition
            viewModel.olderHistoryCanPublish = { [weak readingPosition] in
                readingPosition?.canPublishOlderHistory ?? true
            }
            viewModel.olderHistoryWillPrepend = { [weak readingPosition] in readingPosition?.olderPageWillPrepend() }
            viewModel.olderHistoryWillFinishCachedPage = { [weak readingPosition] in
                readingPosition?.olderPageWillPrepend(finishesCachedPage: true)
            }
        }
    }
}

/// First List row while older history exists. It always lays out the failure line, hidden unless
/// the read failed, so its height is the same in the idle, loading and failed states and the rows
/// below never move until a page is prepended, even when that line wraps at large text sizes.
struct ChatOlderHistoryBoundaryRow: View {
    let viewModel: OpenClawChatViewModel
    let load: @MainActor () -> Void

    var body: some View {
        if self.viewModel.canLoadOlderHistory {
            ZStack {
                self.failureLine.hidden()
                if self.viewModel.isLoadingOlderHistory {
                    ProgressView()
                        .controlSize(.small)
                        .accessibilityLabel(Text("Loading earlier messages"))
                } else if self.viewModel.olderHistoryLoadFailed {
                    Button(action: self.load) {
                        self.failureLine
                            .frame(maxHeight: .infinity)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text("Couldn’t load earlier messages, Try again"))
                    .accessibilityHint(Text("Loads the earlier messages again."))
                    .accessibilityIdentifier("chat-older-history-retry")
                }
            }
            .frame(maxWidth: .infinity, minHeight: 44)
            .listRowInsets(EdgeInsets())
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
        }
    }

    private var failureLine: some View {
        Text(Self.failureMessage)
            .font(OpenClawChatTypography.footnote)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
    }

    /// One translatable sentence; only the action keeps the primary color.
    private static var failureMessage: AttributedString {
        let action = String(localized: "Try again")
        var message = AttributedString(
            String(format: String(localized: "Couldn’t load earlier messages · %@"), action))
        message.foregroundColor = .secondary
        if let range = message.range(of: action, options: .backwards) {
            message[range].foregroundColor = .primary
        }
        return message
    }
}
#endif
