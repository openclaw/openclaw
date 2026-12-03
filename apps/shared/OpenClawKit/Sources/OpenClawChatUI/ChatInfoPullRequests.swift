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

    private var status: String {
        self.model.sessionPullRequests.flatMap { $0.key == self.model.sessionKey ? $0.snapshot.status : nil } ?? ""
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
                ChatPRListRow(
                    pr: row,
                    status: self.status,
                    date: self.model.pullRequestWatch.reader.entries[row.url]?.overview.date,
                    showsAuthor: false)
                {
                    self.selection = .pullRequest(row.id)
                }
                .accessibilityIdentifier("chat-info-pr-\(row.id)")
            }
        }
        .sheet(item: self.$selection) { sheet in
            ChatActivitySheetView(viewModel: self.model, sheet: sheet, onOpenChild: { _, _ in }, onHideProgress: {})
                .openClawSheetHeaderEdge()
        }
    }
}

/// The standalone list includes the author; VoiceOver identifies the full repository.
/// Checks and line counts come from the chat's pull request snapshot; checks show only while they can still change.
struct ChatPRListRow: View {
    let pr: ChatActivityPullRequest
    let status: String
    let date: Date?
    let showsAuthor: Bool
    let open: () -> Void
    @ScaledMetric(relativeTo: .body) private var mark: CGFloat = 19
    @ScaledMetric(relativeTo: .body) private var markInset: CGFloat = 2

    var body: some View {
        let state = self.pr.details.flatMap { ChatPullRequestState(rawValue: $0.state) }
        // The row keeps the repository and number whole; the owner is spoken, and the author truncates first.
        let reference = "\(self.pr.repo) #\(self.pr.number)"
        let login = self.showsAuthor ? self.pr.details?.author?.login : nil
        let spoken = [self.showsAuthor ? "\(self.pr.owner)/\(reference)" : reference, login]
            .compactMap(\.self).joined(separator: " · ")
        let checks = self.pr.liveChecks(status: self.status)
        let dateLabel = self.date?.formatted(.dateTime.month(.abbreviated).day())
        let checkMark: ChatActivityCheckRow.Kind? = checks.flatMap {
            guard $0.failed + $0.running + $0.passed + $0.skipped > 0 else { return nil }
            switch $0.state {
            case "passing": return .passed
            case "failing": return .failed
            default: return .running
            }
        }
        Button(action: self.open) {
            HStack(spacing: 12) {
                HStack(alignment: .top, spacing: 12) {
                    Group {
                        if let state {
                            ChatPRStateGlyph(state: state, size: self.mark)
                        } else {
                            Image(systemName: "link").foregroundStyle(OpenClawChatTheme.muted)
                                .frame(width: self.mark, height: self.mark)
                        }
                    }
                    .padding(.top, self.markInset)
                    VStack(alignment: .leading, spacing: 3) {
                        if let title = self.pr.title {
                            Text(verbatim: title).font(OpenClawChatTypography.settingsBody)
                                .lineLimit(2).truncationMode(.tail)
                        }
                        HStack(spacing: 6) {
                            Text(verbatim: reference).layoutPriority(1)
                            if let login { Text(verbatim: "· \(login)") }
                            Spacer(minLength: 0)
                            if let dateLabel { Text(verbatim: dateLabel).fixedSize() }
                        }
                        .font(OpenClawChatTypography.settingsFootnote)
                        .foregroundStyle(OpenClawChatTheme.muted)
                        .lineLimit(1).truncationMode(.tail)
                        if checkMark != nil || (self.pr.details?.additions ?? 0) > 0 ||
                            (self.pr.details?.deletions ?? 0) > 0
                        {
                            HStack(spacing: 6) {
                                OpenClawChatLineCounts(
                                    additions: self.pr.details?.additions,
                                    deletions: self.pr.details?.deletions)
                                if let checkMark { ChatPRCheckMark(kind: checkMark) }
                            }
                        }
                    }
                    .fixedSize(horizontal: false, vertical: true)
                }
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
            spoken,
            dateLabel.map { String(format: String(localized: "Opened %@"), $0) },
            checkMark == nil ? nil : checks.map(ChatActivityRules.checksLabel),
            Self.lineCountsLabel(self.pr.details),
        ].compactMap(\.self).joined(separator: ", ")))
    }

    private static func lineCountsLabel(_ details: OpenClawSessionPullRequestSnapshot.PullRequest?) -> String? {
        let added = details?.additions.flatMap { n -> String? in
            guard n > 0 else { return nil }
            return n == 1 ? String(localized: "1 line added") : String(format: String(localized: "%lld lines added"), n)
        }
        let removed = details?.deletions.flatMap { n -> String? in
            guard n > 0 else { return nil }
            return n == 1 ? String(localized: "1 line removed") :
                String(format: String(localized: "%lld lines removed"), n)
        }
        let parts = [added, removed].compactMap(\.self)
        return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }
}
#endif
