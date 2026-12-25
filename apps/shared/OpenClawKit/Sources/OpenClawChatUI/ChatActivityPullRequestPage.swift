#if os(iOS)
import SwiftUI
import UIKit

struct ChatActivityPullRequestPage: View {
    let viewModel: OpenClawChatViewModel
    let pullRequestID: String
    var didHide: () -> Void = {}
    @Environment(\.openURL) private var openURL

    var body: some View {
        let snapshot = self.viewModel.sessionPullRequests?.key == self.viewModel.sessionKey
            ? self.viewModel.sessionPullRequests?.snapshot : nil
        let linked = snapshot.flatMap { ChatActivityPullRequest.list($0).first { $0.id == self.pullRequestID } }
        // A link in a message can name a PR the chat doesn't link; the GitHub reader supplies its details.
        let request = linked ?? ChatActivityPullRequest.unlinked(id: self.pullRequestID)
        let reader = self.viewModel.pullRequestWatch.reader
        let entry = request.flatMap { reader.entries[$0.url] }
        let pr = linked ?? entry?.pullRequest
        // What the reader just returned is current; a linked PR keeps its subscription's status.
        let status = linked == nil ? "ready" : snapshot?.status ?? "ready"
        let url = request.flatMap { URL(string: $0.url) }
        let page = ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                if let pr {
                    if pr.details != nil, status != "ready" {
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Text(status == "rate-limited"
                                ?
                                LocalizedStringKey(
                                    "GitHub limited updates for now. These are the last details received.")
                                : LocalizedStringKey("Couldn’t reach GitHub. These are the last details received."))
                                .font(OpenClawChatTypography.footnote).foregroundStyle(.secondary)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .fixedSize(horizontal: false, vertical: true)
                            Button { self.viewModel.retrySessionPullRequests() } label: { Text("Try again") }
                                .font(OpenClawChatTypography.settingsSubhead).fontWeight(.semibold)
                                .buttonStyle(.borderless).tint(.primary).fixedSize()
                                .accessibilityIdentifier("chat-activity-try-again")
                        }
                    }
                    ChatPRHeader(pr: pr, reader: entry?.overview)
                    let counts = pr.liveChecks(status: status).map(ChatActivityCheckRow.rows) ?? []
                    if !counts.isEmpty {
                        ChatPRChecks(
                            counts: counts,
                            items: linked == nil || entry?.details == pr.details ? entry?.overview.checks?.items : nil)
                    }
                } else if let request {
                    let failed = reader.failures.contains(request.url)
                    if entry != nil || failed || !(self.viewModel.transport is any ChatPRReaderTransport) {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("Couldn’t load this pull request.")
                                .font(OpenClawChatTypography.footnote).foregroundStyle(.secondary)
                            // An overview without a PR state is cached; retrying it would do nothing.
                            if failed {
                                Button { self.load(request) } label: { Text("Try again") }
                                    .accessibilityIdentifier("chat-activity-try-again")
                            }
                        }
                    } else {
                        ProgressView()
                            .frame(maxWidth: .infinity, minHeight: 120)
                            .accessibilityIdentifier("chat-activity-loading")
                    }
                } else {
                    Text("This pull request is no longer linked to the chat.").foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16)
        }
        .modifier(ChatSafeAreaBar(edge: .bottom) {
            if let url {
                HStack(spacing: 10) {
                    Button { self.openURL(url) } label: {
                        Text("Open on GitHub")
                            .frame(maxWidth: .infinity)
                    }
                    .openClawFloatingAction()
                    .accessibilityIdentifier("chat-activity-pr-open")
                    ChatPRMoreMenu(viewModel: self.viewModel, id: self.pullRequestID, url: url, didHide: self.didHide)
                }
                .padding(.horizontal, 16).padding(.top, 4).padding(.bottom, 8)
            }
        })
        .onChange(of: request, initial: true) { _, request in
            if let request { self.load(request) }
        }
        .navigationTitle(Text("Pull request"))
        .toolbarBackground(.hidden, for: .navigationBar)

        if #available(iOS 26, *) {
            page.scrollEdgeEffectStyle(.soft, for: .bottom)
        } else {
            page
        }
    }

    private func load(_ pr: ChatActivityPullRequest) {
        guard let reader = self.viewModel.transport as? any ChatPRReaderTransport else { return }
        self.viewModel.pullRequestWatch.reader.load(pr, sessionKey: self.viewModel.sessionKey, transport: reader)
    }
}

/// Only the rows are clipped to the grouped card; a list cell would clip the eyebrow and branch
/// to its rounded corners even with a transparent background.
private struct ChatPRGroupedCard<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(spacing: 0) { self.content() }
            .padding(.horizontal, 20)
            .chatSectionSurface()
    }
}

private struct ChatPRChecks: View {
    let counts: [ChatActivityCheckRow]
    let items: [ChatPRReaderOverview.Checks.Item]?
    @State private var showsSettled = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Checks").font(OpenClawChatTypography.settingsSectionHeader).foregroundStyle(.secondary)
                .padding(.horizontal, 20).accessibilityAddTraits(.isHeader)
            ChatPRGroupedCard {
                if let items, !items.isEmpty {
                    let settled = items.filter { $0.state == "success" || $0.state == "neutral" }
                    let open = items.filter { $0.state != "success" && $0.state != "neutral" }
                    ForEach(Array(open.enumerated()), id: \.offset) { index, item in
                        if index > 0 { Divider() }
                        self.row(item.name, kind: Self.kind(item.state))
                    }
                    if !settled.isEmpty {
                        if !open.isEmpty { Divider() }
                        DisclosureGroup(isExpanded: self.$showsSettled) {
                            ForEach(Array(settled.enumerated()), id: \.offset) { _, item in
                                Divider()
                                self.row(item.name, kind: Self.kind(item.state))
                            }
                        } label: {
                            self.row(
                                Self.summary(settled),
                                kind: settled.contains { $0.state == "success" } ? .passed : .skipped,
                                spoken: false)
                        }
                        .disclosureGroupStyle(ChatPRChecksDisclosureStyle())
                    }
                } else {
                    ForEach(Array(self.counts.enumerated()), id: \.offset) { index, count in
                        if index > 0 { Divider() }
                        self.row(count.label, kind: count.kind, spoken: false)
                    }
                }
            }
        }
    }

    private static func kind(_ state: String) -> ChatActivityCheckRow.Kind? {
        switch state {
        case "failure": .failed
        case "pending": .running
        case "success": .passed
        case "neutral": .skipped
        default: nil
        }
    }

    private static func summary(_ settled: [ChatPRReaderOverview.Checks.Item]) -> String {
        [
            ChatActivityCheckRow(kind: .passed, count: settled.filter { $0.state == "success" }.count),
            ChatActivityCheckRow(kind: .skipped, count: settled.filter { $0.state == "neutral" }.count),
        ].filter { $0.count >= 1 }.map(\.label).joined(separator: ", ")
    }

    private func row(_ text: String, kind: ChatActivityCheckRow.Kind?, spoken: Bool = true) -> some View {
        HStack(spacing: 10) {
            if let kind { ChatPRCheckMark(kind: kind) } else { Color.clear.frame(width: 12, height: 12) }
            Text(verbatim: text).font(OpenClawChatTypography.settingsBody)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.vertical, 10)
        .frame(minHeight: 44)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: text))
        .accessibilityValue(spoken ? Self.spokenState(kind) : Text(verbatim: ""))
    }

    private static func spokenState(_ kind: ChatActivityCheckRow.Kind?) -> Text {
        switch kind {
        case .failed: Text("Failed")
        case .running: Text("Running")
        case .passed: Text("Passed")
        case .skipped: Text("Skipped")
        case nil: Text(verbatim: "")
        }
    }
}

private struct ChatPRChecksDisclosureStyle: DisclosureGroupStyle {
    func makeBody(configuration: Configuration) -> some View {
        ChatPRChecksDisclosure(configuration: configuration)
    }
}

private struct ChatPRChecksDisclosure: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let configuration: DisclosureGroupStyleConfiguration

    var body: some View {
        VStack(spacing: 0) {
            Button {
                withAnimation(self.reduceMotion ? .easeInOut(duration: 0.2) : .snappy(duration: 0.25)) {
                    self.configuration.isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 10) {
                    self.configuration.label
                    Image(systemName: "chevron.right")
                        .font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(self.configuration.isExpanded ? 90 : 0))
                        .accessibilityHidden(true)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(self.configuration.isExpanded ? Text("Expanded") : Text("Collapsed"))
            .accessibilityIdentifier("chat-activity-pr-checks-settled")
            if self.configuration.isExpanded {
                self.configuration.content
            }
        }
    }
}

private struct ChatPRHeader: View {
    let pr: ChatActivityPullRequest
    let reader: ChatPRReaderOverview?

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 9) {
                self.badge
                self.reference
                Spacer(minLength: 3)
                if let date = self.reader?.date {
                    Text(date, format: .dateTime.month(.abbreviated).day())
                        .font(OpenClawChatTypography.footnote).foregroundStyle(.secondary).fixedSize()
                }
            }
            self.headline
            HStack(spacing: 10) { self.byline
                Spacer(minLength: 8)
                self.totals
            }
            self.branch
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private var headline: some View {
        if let title = self.pr.title, !title.isEmpty {
            Text(verbatim: title).font(OpenClawChatTypography.body(size: 22, weight: .bold, relativeTo: .title2))
                .fixedSize(horizontal: false, vertical: true).accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("chat-activity-pr-title")
        }
    }

    private var reference: some View {
        HStack(spacing: 3) {
            Text(verbatim: "\(self.pr.owner)/\(self.pr.repo)").truncationMode(.middle)
            Text(verbatim: "#\(self.pr.number)").fixedSize()
        }
        .font(OpenClawChatTypography.footnote).foregroundStyle(.secondary).lineLimit(1)
        .accessibilityElement(children: .combine).accessibilityIdentifier("chat-activity-pr-identity")
    }

    @ViewBuilder private var badge: some View {
        if let details = self.pr.details, let state = ChatPullRequestState(rawValue: details.state) {
            HStack(spacing: 5) {
                ChatPRStateGlyph(state: state, size: 12)
                Text(verbatim: ChatActivityRules.pullRequestStateLabel(state.rawValue))
                    .font(OpenClawChatTypography.footnoteSemiBold)
            }
            .foregroundStyle(state.ink).padding(.horizontal, 8).padding(.vertical, 4)
            .background(state.ink.opacity(0.14), in: Capsule()).fixedSize()
            .accessibilityElement(children: .combine).accessibilityIdentifier("chat-activity-pr-state")
        }
    }

    @ViewBuilder private var byline: some View {
        if let author = self.pr.details?.author?.login, !author.isEmpty {
            HStack(spacing: 8) {
                self.avatar(author, size: 24)
                Text(verbatim: author).font(OpenClawChatTypography.callout).fontWeight(.medium)
            }
            .accessibilityElement(children: .combine)
        }
    }

    private func avatar(_ author: String, size: CGFloat) -> some View {
        ZStack {
            Circle().fill(Color.secondary.opacity(0.20))
            Text(verbatim: String(author.prefix(1)).uppercased())
                .font(OpenClawChatTypography.avatar(size: size * 0.48)).foregroundStyle(.secondary)
            if let image = self.reader?.avatar, self.reader?.author == author {
                Image(uiImage: image).resizable().scaledToFill()
            }
        }
        .frame(width: size, height: size).clipShape(Circle()).accessibilityHidden(true)
    }

    private var totals: some View {
        HStack(spacing: 8) {
            if let files = self.pr.details?.changedFiles {
                Text(files == 1 ? "1 file" : "\(files) files").foregroundStyle(.secondary)
            }
            OpenClawChatLineCounts(additions: self.pr.details?.additions, deletions: self.pr.details?.deletions)
        }
        .font(OpenClawChatTypography.footnote).monospacedDigit().accessibilityElement(children: .combine)
    }

    private var branchText: some View {
        Text(verbatim: self.pr.branch).font(OpenClawChatTypography.mono(size: 13, relativeTo: .footnote))
            .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("chat-activity-pr-branch")
    }

    @ViewBuilder private var branch: some View {
        if !self.pr.branch.isEmpty {
            HStack(spacing: 8) {
                Image(systemName: "arrow.triangle.branch").font(.footnote).foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                self.branchText
            }
        }
    }
}

/// Signed checkout and pull-request counts share visible and spoken formatting.
public struct OpenClawChatLineCounts: View {
    let additions: Int?
    let deletions: Int?

    public init(additions: Int?, deletions: Int?) {
        self.additions = additions
        self.deletions = deletions
    }

    public var body: some View {
        HStack(spacing: 5) {
            if let n = self.additions, n > 0 {
                Text(verbatim: "+\(n.formatted())").foregroundStyle(ChatPRInk.green)
                    .accessibilityLabel(n == 1 ? Text("1 line added") : Text(verbatim: String(
                        format: String(localized: "%lld lines added"),
                        n)))
            }
            if let n = self.deletions, n > 0 {
                Text(verbatim: "−\(n.formatted())").foregroundStyle(ChatPRInk.red)
                    .accessibilityLabel(n == 1 ? Text("1 line removed") : Text(verbatim: String(
                        format: String(localized: "%lld lines removed"),
                        n)))
            }
        }
        .font(OpenClawChatTypography.footnote).monospacedDigit()
    }
}
#endif
