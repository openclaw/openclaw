#if os(iOS)
import SwiftUI
import UIKit

struct ChatActivityPullRequestPage: View {
    let viewModel: OpenClawChatViewModel
    let pullRequestID: String
    var didHide: () -> Void = {}
    @Environment(\.openURL) private var openURL
    @State private var retries = 0

    private struct ReadID: Equatable {
        let request: ChatActivityPullRequest?
        let generation: Int
        let retries: Int
    }

    var body: some View {
        let snapshot = self.viewModel.sessionPullRequests?.key == self.viewModel.sessionKey
            ? self.viewModel.sessionPullRequests?.snapshot : nil
        let linked = snapshot.flatMap { ChatActivityPullRequest.list($0).first { $0.id == self.pullRequestID } }
        // A link in a message can name a PR the chat doesn't link; the GitHub reader supplies its details.
        let request = linked ?? ChatActivityPullRequest.unlinked(id: self.pullRequestID)
        let reader = self.viewModel.pullRequestWatch.reader
        let entry = request.flatMap { reader.entries[$0.url] }
        let pr = linked ?? entry?.pullRequest
        let failure = request.flatMap { reader.failures[$0.url] }
        // A linked PR keeps its subscription's status; any other PR has the status of its last read.
        let status = linked == nil ? failure?.status ?? "ready" : snapshot?.status ?? "ready"
        let confirming = linked == nil && self.retries > 0 && request.map { reader.reading[$0.url] != nil } == true
        let url = request.flatMap { URL(string: $0.url) }
        let page = ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                if let pr {
                    if pr.details != nil, status != "ready" {
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Text(verbatim: Self.staleMessage(status, failure: linked == nil ? failure : nil))
                                .font(OpenClawChatTypography.footnote).foregroundStyle(.secondary)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .fixedSize(horizontal: false, vertical: true)
                            if linked != nil || failure?.canRetry != false {
                                Button {
                                    if linked == nil {
                                        self.retries += 1
                                    } else {
                                        self.viewModel.retrySessionPullRequests()
                                    }
                                } label: { Text("Try again") }
                                    .font(OpenClawChatTypography.settingsSubhead).fontWeight(.semibold)
                                    .buttonStyle(.borderless).tint(.primary).fixedSize()
                                    .accessibilityIdentifier("chat-activity-try-again")
                            }
                        }
                    }
                    ChatPRHeader(pr: pr, entry: entry, confirming: confirming)
                    let counts = pr.liveChecks(status: status).map(ChatActivityCheckRow.rows) ?? []
                    let read = linked == nil && status == "ready" ? entry?.checksRead ?? .settled : .settled
                    if !counts.isEmpty || read != .settled {
                        ChatPRChecks(
                            counts: counts,
                            checks: linked == nil || entry?.request.details == pr.details
                                ? entry?.overview.checks : nil,
                            read: read,
                            confirming: confirming,
                            onRetry: { self.retries += 1 })
                    }
                } else if let request {
                    let unreadable = entry != nil || !(self.viewModel.transport is any ChatPRReaderTransport)
                    ChatPRHeader(
                        pr: request.titled(reader.linkTitles[request.url]),
                        entry: nil,
                        loading: failure == nil && !unreadable)
                    if failure != nil || unreadable {
                        VStack(alignment: .leading, spacing: 6) {
                            let fallback = String(localized: "Couldn’t load this pull request.")
                            Text(verbatim: failure?.message(otherwise: fallback) ?? fallback)
                                .font(OpenClawChatTypography.footnote).foregroundStyle(.secondary)
                            // An overview without a PR state is cached; retrying it would do nothing.
                            if failure?.canRetry == true {
                                Button { self.retries += 1 } label: { Text("Try again") }
                                    .accessibilityIdentifier("chat-activity-try-again")
                            }
                        }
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
                        .equatable()
                }
                .padding(.horizontal, 16).padding(.top, 4).padding(.bottom, 8)
            }
        })
        .task(id: ReadID(request: request, generation: reader.generation, retries: self.retries)) {
            guard let request, let transport = self.viewModel.transport as? any ChatPRReaderTransport else { return }
            let diskCache = self.viewModel.pullRequestDiskCache
            if reader.entries[request.url] == nil {
                reader.hydrateFromDisk(request, diskCache: diskCache)
            }
            await reader.loadOrJoin(
                request,
                sessionKey: self.viewModel.sessionKey,
                transport: transport,
                retry: self.retries > 0,
                diskCache: diskCache)
        }
        .navigationTitle(Text("Pull request"))
        .toolbarBackground(.hidden, for: .navigationBar)

        if #available(iOS 26, *) {
            page.scrollEdgeEffectStyle(.soft, for: .bottom)
        } else {
            page
        }
    }

    private static func staleMessage(_ status: String, failure: ChatPRReader.Failure?) -> String {
        if let failure, failure != .unreachable {
            return "\(failure.message(otherwise: "")) \(String(localized: "These are the last details received."))"
        }
        return switch status {
        case "rate-limited": String(localized: "GitHub limited updates for now. These are the last details received.")
        default: String(localized: "Couldn’t reach GitHub. These are the last details received.")
        }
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
    let checks: ChatPRReaderOverview.Checks?
    let read: ChatPRReader.ChecksRead
    let confirming: Bool
    let onRetry: () -> Void
    @State private var showsSettled = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Checks").font(OpenClawChatTypography.settingsSectionHeader).foregroundStyle(.secondary)
                .padding(.horizontal, 20).accessibilityAddTraits(.isHeader)
            ChatPRGroupedCard {
                if case let .failed(failure) = self.read {
                    HStack(spacing: 10) {
                        Text(verbatim: failure.message(otherwise: String(localized: "Couldn’t load the checks.")))
                            .font(OpenClawChatTypography.settingsBody)
                            .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                        if failure.canRetry {
                            Button(action: self.onRetry) { Text("Try again") }
                                .font(OpenClawChatTypography.settingsSubhead).fontWeight(.semibold)
                                .buttonStyle(.borderless).tint(.primary).fixedSize()
                                .accessibilityIdentifier("chat-activity-pr-checks-retry")
                        }
                    }
                    .padding(.vertical, 10)
                    .frame(minHeight: 44)
                } else if self.counts.isEmpty {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.mini).frame(width: 12, height: 12)
                        Text("Loading checks").font(OpenClawChatTypography.settingsBody).foregroundStyle(.secondary)
                        Spacer(minLength: 0)
                    }
                    .padding(.vertical, 10)
                    .frame(minHeight: 44)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("chat-activity-pr-checks-loading")
                } else if let items = self.checks?.items, !items.isEmpty {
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
            .modifier(ChatPRConfirming(active: self.confirming && !self.counts.isEmpty))
            if self.read == .settled || self.read == .loading, let shown = self.checks?.items.count,
               let total = self.checks?.total,
               shown > 0, total > shown
            {
                Text(verbatim: String(
                    format: String(localized: "Showing %lld of %lld checks."), shown, total))
                    .font(OpenClawChatTypography.footnote).foregroundStyle(.secondary).padding(.horizontal, 20)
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

private struct ChatPRConfirming: ViewModifier {
    let active: Bool

    func body(content: Content) -> some View {
        content.opacity(self.active ? 0.45 : 1)
            .animation(.easeOut(duration: 0.2), value: self.active)
    }
}

private struct ChatPRHeader: View {
    let pr: ChatActivityPullRequest
    let entry: ChatPRReader.Entry?
    var confirming = false
    var loading = false
    @ScaledMetric(relativeTo: .title2) private var headlineMinHeight: CGFloat = 54

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 9) {
                self.reference
                Spacer(minLength: 8)
                if self.loading {
                    ProgressView().controlSize(.small).accessibilityIdentifier("chat-activity-loading")
                } else {
                    HStack(spacing: 8) {
                        self.badge
                        if let date = self.entry?.overview.date {
                            Text(date, format: .dateTime.month(.abbreviated).day())
                                .font(OpenClawChatTypography.footnote).foregroundStyle(.secondary).fixedSize()
                        }
                    }
                }
            }
            .frame(minHeight: 24)
            self.headline
                .frame(minHeight: self.headlineMinHeight, alignment: .topLeading)
            if self.loading {
                self.bylinePlaceholder
                    .frame(minHeight: 24)
            } else {
                HStack(spacing: 10) {
                    self.byline
                    Spacer(minLength: 8)
                    self.totals
                }
                .frame(minHeight: 24)
            }
            self.branch
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private var headline: some View {
        if let title = self.pr.title, !title.isEmpty {
            Text(verbatim: title).font(OpenClawChatTypography.body(size: 22, weight: .bold, relativeTo: .title2))
                .fixedSize(horizontal: false, vertical: true).accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier(self.loading ? "chat-activity-pr-link-title" : "chat-activity-pr-title")
        } else if self.loading {
            VStack(alignment: .leading, spacing: 10) {
                self.bar(width: 300, height: 18)
                self.bar(width: 190, height: 18)
            }
            .padding(.vertical, 4)
            .accessibilityHidden(true)
        }
    }

    private func bar(width: CGFloat, height: CGFloat) -> some View {
        Capsule().fill(OpenClawChatTheme.assistantText.opacity(0.07)).frame(maxWidth: width).frame(height: height)
    }

    private var bylinePlaceholder: some View {
        HStack(spacing: 8) {
            Circle().fill(OpenClawChatTheme.assistantText.opacity(0.07)).frame(width: 24, height: 24)
            self.bar(width: 110, height: 12)
        }
        .accessibilityHidden(true)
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
            .modifier(ChatPRConfirming(active: self.confirming))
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
            if let image = self.entry?.image, self.entry?.overview.author == author {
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
