#if os(iOS)
import SwiftUI

/// Rows and reader use the dock's existing session-scoped snapshot and view model. Opening info does not subscribe.
public struct OpenClawChatInfoPullRequests: View {
    private let model: OpenClawChatViewModel
    private let rows: [ChatActivityPullRequest]
    public static func checkoutBranch(for model: OpenClawChatViewModel) -> OpenClawSessionPullRequestSnapshot.Branch? {
        model.sessionPullRequests.flatMap { $0.key == model.sessionKey ? $0.snapshot.branch : nil }
    }

    public var isEmpty: Bool {
        self.rows.isEmpty
    }

    @State private var selection: ChatActivitySheet?
    @ScaledMetric(relativeTo: .body) private var mark: CGFloat = 19

    public init(model: OpenClawChatViewModel) {
        self.model = model
        self.rows = model.linkedPullRequests
    }

    public var body: some View {
        VStack(spacing: 0) {
            ForEach(self.rows, id: \.url) { row in
                if row.url != self.rows.first?.url { Divider().padding(.leading, 28 + self.mark) }
                ChatPRListRow(pr: row, showsAuthor: false) { self.selection = .pullRequest(row.id) }
                    .accessibilityIdentifier("chat-info-pr-\(row.id)")
            }
        }
        .sheet(item: self.$selection) { sheet in
            ChatActivitySheetView(viewModel: self.model, sheet: sheet, onOpenChild: { _, _ in }, onHideProgress: {})
                .openClawSheetHeaderEdge()
        }
    }
}

/// The Info page already supplies chat context; the standalone list also identifies the repository owner and author.
struct ChatPRListRow: View {
    let pr: ChatActivityPullRequest
    let showsAuthor: Bool
    let open: () -> Void
    @ScaledMetric(relativeTo: .body) private var mark: CGFloat = 19

    var body: some View {
        let state = self.pr.details.flatMap { ChatPullRequestState(rawValue: $0.state) }
        let reference = self.showsAuthor ? "\(self.pr.owner)/\(self.pr.repo) #\(self.pr.number)" :
            "\(self.pr.repo) · #\(self.pr.number)"
        let login = self.showsAuthor ? self.pr.details?.author?.login : nil
        let metadata = [reference, login].compactMap(\.self).joined(separator: " · ")
        Button(action: self.open) {
            HStack(spacing: 12) {
                if let state {
                    ChatPRStateGlyph(state: state, size: self.mark)
                } else {
                    Image(systemName: "link").foregroundStyle(OpenClawChatTheme.muted).frame(width: self.mark)
                }
                VStack(alignment: .leading, spacing: 2) {
                    if let title = self.pr.title { Text(verbatim: title).font(OpenClawChatTypography.settingsBody) }
                    Text(verbatim: metadata).font(OpenClawChatTypography.settingsFootnote)
                        .foregroundStyle(OpenClawChatTheme.muted)
                }
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                Image(systemName: "chevron.forward").font(.caption.weight(.semibold))
                    .foregroundStyle(OpenClawChatTheme.placeholder)
            }
            .multilineTextAlignment(.leading)
            .padding(.horizontal, 16).padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: [
            state.map { ChatActivityRules.pullRequestStateLabel($0.rawValue) }
                ?? String(localized: "Pull request, status unavailable"),
            self.pr.title,
            metadata,
        ].compactMap(\.self).joined(separator: ", ")))
    }
}
#endif
