import Foundation
import SwiftUI
#if os(iOS)
import UIKit
#endif

/// Where this device opens a pull request: the chat's PR sheet or GitHub. GitHub opens the plain github.com
/// link, so iOS shows it in the GitHub app when it is installed, or in the default browser otherwise.
/// Settings › Coding sets it. Links in messages and the PR pills above the composer follow it.
public enum OpenClawPullRequestOpenTarget: RawRepresentable, CaseIterable, Sendable {
    case openClaw
    case gitHub

    public static let defaultsKey = "openclaw.coding.openPullRequestsIn"

    /// "browser" was an earlier choice that now reads as GitHub.
    public init?(rawValue: String) {
        switch rawValue {
        case "openclaw": self = .openClaw
        case "github", "browser": self = .gitHub
        default: return nil
        }
    }

    public var rawValue: String {
        switch self {
        case .openClaw: "openclaw"
        case .gitHub: "github"
        }
    }

    /// An unset or unknown value opens the sheet.
    public static func stored(in defaults: UserDefaults = .standard) -> Self {
        defaults.string(forKey: self.defaultsKey).flatMap(Self.init(rawValue:)) ?? .openClaw
    }
}

/// Which pull request pills the chat shows above the composer, set in Settings › Coding and kept on this device
/// only. Links to pull requests in messages open the same way under every choice.
public enum OpenClawPullRequestPillFilter: String, CaseIterable, Sendable {
    case all
    case openAndDrafts = "open"
    case none

    public static let defaultsKey = "openclaw.coding.pullRequestPills"
    /// The on/off switch that earlier builds used instead of this choice.
    public static let legacySwitchKey = "openclaw.coding.showPullRequestPills"

    /// An unset or unknown value shows every pill.
    public static func stored(in defaults: UserDefaults = .standard) -> Self {
        defaults.string(forKey: self.defaultsKey).flatMap(Self.init(rawValue:)) ?? .all
    }

    /// Moves the old switch to this choice once: on becomes All, off becomes None.
    public static func migrateLegacySwitch(in defaults: UserDefaults = .standard) {
        guard let shown = defaults.object(forKey: self.legacySwitchKey) as? Bool else { return }
        if defaults.string(forKey: self.defaultsKey) == nil {
            defaults.set((shown ? Self.all : .none).rawValue, forKey: self.defaultsKey)
        }
        defaults.removeObject(forKey: self.legacySwitchKey)
    }

    /// Whether a pull request pill with this state shows. A pill without a state yet stays until one arrives.
    func shows(_ state: ChatPullRequestState?) -> Bool {
        switch self {
        case .all: true
        case .none: false
        case .openAndDrafts: state != .merged && state != .closed
        }
    }
}

/// The pull request a link in the chat names, keyed like the PR pills ("owner/repo#number").
struct ChatPullRequestLink: Equatable {
    let id: String
    let url: URL

    /// A GitHub pull request link. An issue-shaped link counts only when it names a PR already linked to the
    /// chat: GitHub numbers issues and PRs together, and a bare "owner/repo#123" reference renders as an issue.
    static func resolve(_ url: URL, linked: [ChatActivityPullRequest]) -> Self? {
        guard let item = ChatMarkdownInlineChips.githubItem(url) else { return nil }
        if let pr = linked.first(where: { $0.id.caseInsensitiveCompare(item.reference) == .orderedSame }) {
            return Self(id: pr.id, url: URL(string: pr.url) ?? item.url)
        }
        guard item.kind == .pullRequest else { return nil }
        return Self(id: item.reference, url: item.url)
    }

    static func title(of url: URL, in messages: some Sequence<String>) -> String? {
        guard let item = ChatMarkdownInlineChips.githubItem(url) else { return nil }
        let link = #"(?:\[[^\[\]\n]*\]\()?https?://[^\s()<>\[\]"'`]+"#
        let number = #"^\[(?:(?:PR|pull\s+request)\s+)?(?:[A-Za-z0-9_./-]+)?#\#(item.number)[\s:–—-]+(?=\S)"#
        var titles: Set<String> = []
        for message in messages where message.contains("/\(item.number)") {
            var rest = message[...]
            while let range = rest.range(of: link, options: [.regularExpression, .caseInsensitive]) {
                let parts = rest[range].components(separatedBy: "](")
                rest = rest[range.upperBound...]
                let address = (parts.last ?? "").trimmingCharacters(in: CharacterSet(charactersIn: ".,;:!?*_"))
                guard let named = URL(string: address).flatMap(ChatMarkdownInlineChips.githubItem),
                      named.reference.caseInsensitiveCompare(item.reference) == .orderedSame else { continue }
                let label = parts.count > 1 ? parts[0] : ""
                if let extracted = label.range(of: number, options: [.regularExpression, .caseInsensitive]).map({
                    label[$0.upperBound...].trimmingCharacters(in: .whitespaces)
                }), !extracted.isEmpty {
                    titles.insert(extracted)
                }
            }
        }
        guard titles.count == 1, let title = titles.first else { return nil }
        return title
    }
}

extension ChatActivityPullRequest {
    /// A PR the chat doesn't link, named by its pill-style ID. Its details come from the GitHub reader.
    static func unlinked(id: String) -> Self? {
        guard let hash = id.lastIndex(of: "#"), let number = Int(id[id.index(after: hash)...]), number > 0
        else { return nil }
        let parts = id[..<hash].split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 2,
              let url = URL(string: "https://github.com/\(parts[0])/\(parts[1])/pull/\(number)"),
              let item = ChatMarkdownInlineChips.githubItem(url), item.kind == .pullRequest
        else { return nil }
        return Self(
            number: item.number,
            owner: item.owner,
            repo: item.repo,
            url: item.url.absoluteString,
            title: nil,
            branch: "",
            details: nil)
    }

    func titled(_ title: String?) -> Self {
        Self(
            number: self.number,
            owner: self.owner,
            repo: self.repo,
            url: self.url,
            title: title,
            branch: self.branch,
            details: self.details)
    }
}

/// The parts of a GitHub reader overview ("github.detail", section "overview") that describe a pull request
/// the chat doesn't link, so its sheet shows what a linked PR's sheet would.
struct ChatPRReaderPullRequest: Decodable {
    struct Badge: Decodable {
        let label: String
    }

    struct Metadata: Decodable {
        let label: String
        let value: String
    }

    struct Checks: Decodable {
        struct Item: Decodable {
            let state: String
        }

        let items: [Item]
    }

    let url: String
    let title: String?
    let author: String?
    let badge: Badge?
    let metadata: [Metadata]?
    let filesTotal: Int?
    let checks: Checks?

    static func decode(_ data: Data, for url: String) -> Self? {
        guard let result = try? JSONDecoder().decode(Self.self, from: data), result.url == url else { return nil }
        return result
    }

    /// Strips markdown body and inline base64 avatar before retaining an overview in memory or SQLite.
    static func compactOverviewData(_ data: Data, url: String) -> Data {
        guard var document = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              document["url"] as? String == url
        else { return data }
        var changed = false
        if document.removeValue(forKey: "body") != nil { changed = true }
        if document.removeValue(forKey: "imageUrl") != nil { changed = true }
        if document.removeValue(forKey: "comments") != nil { changed = true }
        if document.removeValue(forKey: "files") != nil { changed = true }
        guard changed, let compact = try? JSONSerialization.data(withJSONObject: document) else { return data }
        return compact
    }

    /// The overview with the "checks" of a checks-section read for the same URL, or nil when that read has none.
    static func merging(checks: Data, into overview: Data, url: String) -> Data? {
        guard var document = try? JSONSerialization.jsonObject(with: overview) as? [String: Any],
              document["url"] as? String == url,
              let section = try? JSONSerialization.jsonObject(with: checks) as? [String: Any],
              section["url"] as? String == url,
              let value = section["checks"] as? [String: Any]
        else { return nil }
        document["checks"] = value
        return try? JSONSerialization.data(withJSONObject: document)
    }

    /// The reader's badge names the state as GitHub shows it: Open, Draft, Merged or Closed.
    var state: String? {
        guard let label = self.badge?.label.lowercased() else { return nil }
        return ["open", "draft", "merged", "closed"].contains(label) ? label : nil
    }

    /// The head branch from the reader's "head → base" row.
    var branch: String? {
        guard let value = self.metadata?.first(where: { $0.label == "Branch" })?.value else { return nil }
        let head = value.components(separatedBy: " → ").first?.trimmingCharacters(in: .whitespaces) ?? ""
        return head.isEmpty ? nil : head
    }

    private func lines(_ label: String) -> Int? {
        guard let value = self.metadata?.first(where: { $0.label == label })?.value else { return nil }
        return Int(value.trimmingCharacters(in: CharacterSet(charactersIn: "+−-")))
    }

    /// Counts in the pills' terms: success passed, failure failed, pending running, neutral skipped.
    var checkCounts: OpenClawSessionPullRequestSnapshot.Checks? {
        guard let checks, !checks.items.isEmpty else { return nil }
        func count(_ state: String) -> Int {
            checks.items.count(where: { $0.state == state })
        }
        let failed = count("failure")
        let running = count("pending")
        return .init(
            state: failed > 0 ? "failing" : running > 0 ? "pending" : "passing",
            passed: count("success"),
            failed: failed,
            skipped: count("neutral"),
            running: running)
    }

    /// The sheet's PR for "request" (an "unlinked(id:)" PR) once the reader answered for it.
    func pullRequest(for request: ChatActivityPullRequest) -> ChatActivityPullRequest? {
        guard self.url == request.url, let state = self.state else { return nil }
        let branch = self.branch ?? ""
        return ChatActivityPullRequest(
            number: request.number,
            owner: request.owner,
            repo: request.repo,
            url: request.url,
            title: self.title,
            branch: branch,
            details: .init(
                number: request.number,
                owner: request.owner,
                repo: request.repo,
                branch: branch,
                title: self.title ?? "",
                url: request.url,
                state: state,
                additions: self.lines("Additions"),
                deletions: self.lines("Deletions"),
                changedFiles: self.filesTotal,
                checks: self.checkCounts,
                author: self.author.map { .init(login: $0) }))
    }
}

extension View {
    /// On iPhone and iPad, links to pull requests inside this view open where Settings › Coding says.
    @ViewBuilder
    func chatPullRequestLinks(_ viewModel: OpenClawChatViewModel) -> some View {
        #if os(iOS)
        self.modifier(ChatPullRequestLinkSheet(viewModel: viewModel))
        #else
        self
        #endif
    }
}

#if os(iOS)
/// Opens a pull request link from a message. False leaves the link to the next handler.
struct ChatPullRequestLinkAction {
    let handle: @MainActor (URL) -> Bool

    @MainActor func callAsFunction(_ url: URL) -> Bool {
        self.handle(url)
    }
}

extension EnvironmentValues {
    /// Set by the chat on its transcript, so links to pull requests open where Settings › Coding says.
    @Entry var openClawChatPullRequestLink: ChatPullRequestLinkAction?
}

/// A link to a GitHub pull request in the chat opens the same sheet as the PR pills, unless Settings › Coding sends
/// pull requests to the GitHub app or the browser. Other links keep their usual handling.
struct ChatPullRequestLinkSheet: ViewModifier {
    let viewModel: OpenClawChatViewModel
    @Environment(\.openURL) private var openURL
    @State private var sheet: ChatActivitySheet?

    func body(content: Content) -> some View {
        content
            .environment(\.openClawChatPullRequestLink, ChatPullRequestLinkAction { self.open($0) })
            .sheet(item: self.$sheet) { sheet in
                ChatActivitySheetView(
                    viewModel: self.viewModel,
                    sheet: sheet,
                    onOpenChild: { _, _ in },
                    onHideProgress: {})
                    .openClawSheetHeaderEdge()
                    .environment(\.openClawChatPullRequestLink, nil)
            }
            .onChange(of: self.viewModel.sessionKey) { _, _ in self.sheet = nil }
    }

    private func open(_ url: URL) -> Bool {
        let linked = self.viewModel.linkedPullRequests
        guard self.sheet == nil, let link = ChatPullRequestLink.resolve(url, linked: linked) else { return false }
        // Without a GitHub reader the sheet could show nothing for a PR the chat doesn't link; keep the plain link.
        let readable = self.viewModel.transport is any ChatPRReaderTransport
        guard readable || linked.contains(where: { $0.id == link.id }) else { return false }
        if ChatPullRequestOpener.openOutside(url) { return true }
        let address = link.url.absoluteString
        let cache = self.viewModel.pullRequestWatch.reader
        let diskCache = self.viewModel.pullRequestDiskCache
        let isLinked = linked.contains(where: { $0.id == link.id })
        let unlinkedRequest = isLinked ? nil : ChatActivityPullRequest.unlinked(id: link.id)
        if let unlinkedRequest, cache.entries[address] == nil {
            cache.hydrateFromDisk(unlinkedRequest, diskCache: diskCache)
        }
        guard let reader = self.viewModel.transport as? any ChatPRReaderTransport,
              !isLinked, cache.entries[address] == nil
        else {
            if let transport = self.viewModel.transport as? any ChatPRReaderTransport,
               let request = linked.first(where: { $0.id == link.id }) ?? unlinkedRequest
            {
                cache.startLoad(
                    request,
                    sessionKey: self.viewModel.sessionKey,
                    transport: transport,
                    diskCache: diskCache)
            }
            self.sheet = .pullRequest(link.id)
            return true
        }
        cache.linkTitles[address] = ChatPullRequestLink.title(
            of: url, in: self.viewModel.messages.lazy.map { message in
                message.content.compactMap(\.text).joined(separator: "\n")
            })
        // A Gateway without a GitHub reader can't describe a PR the chat doesn't link; the link opens as usual.
        let id = link.id
        let sessionKey = self.viewModel.sessionKey
        Task {
            if await reader.canReadPullRequest(url: address) {
                if let unlinkedRequest {
                    cache.startLoad(
                        unlinkedRequest,
                        sessionKey: sessionKey,
                        transport: reader,
                        diskCache: diskCache)
                }
                if self.sheet == nil { self.sheet = .pullRequest(id) }
            } else {
                self.openURL(url)
            }
        }
        return true
    }
}

@MainActor
enum ChatPullRequestOpener {
    /// Opens "url" on GitHub when that is the device's choice. Returns false when the choice is OpenClaw, so the
    /// caller presents the PR sheet.
    static func openOutside(_ url: URL, target: OpenClawPullRequestOpenTarget = .stored()) -> Bool {
        guard target == .gitHub else { return false }
        // The plain link: iOS hands it to the GitHub app when installed, or to the default browser otherwise.
        UIApplication.shared.open(url)
        return true
    }
}
#endif
