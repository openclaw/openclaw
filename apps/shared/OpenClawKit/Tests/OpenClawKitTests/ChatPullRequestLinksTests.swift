import Foundation
import OpenClawKit
import Testing
@testable import OpenClawChatUI

struct ChatPullRequestLinksTests {
    private static let linked = ChatActivityPullRequest(
        number: 4182,
        owner: "lisbon-trip",
        repo: "itinerary",
        url: "https://github.com/lisbon-trip/itinerary/pull/4182",
        title: "Add the day-by-day outline",
        branch: "trip/may-outline",
        details: nil)

    private func resolve(_ link: String) -> ChatPullRequestLink? {
        ChatPullRequestLink.resolve(URL(string: link)!, linked: [Self.linked])
    }

    @Test func `pull request links resolve to the sheet ID`() throws {
        let expected = try ChatPullRequestLink(
            id: "openclaw/openclaw#210798",
            url: #require(URL(string: "https://github.com/openclaw/openclaw/pull/210798")))
        #expect(self.resolve("https://github.com/openclaw/openclaw/pull/210798") == expected)
        #expect(self.resolve("https://www.github.com/openclaw/openclaw/pull/210798/files") == expected)
        #expect(self.resolve("http://github.com/openclaw/openclaw/pull/210798/checks") == expected)
    }

    @Test func `linked pull requests keep their pill ID`() throws {
        let pill = try ChatPullRequestLink(id: Self.linked.id, url: #require(URL(string: Self.linked.url)))
        #expect(self.resolve("https://github.com/Lisbon-Trip/Itinerary/pull/4182") == pill)
        // An issue-shaped reference to a PR the chat links is still that PR.
        #expect(self.resolve("https://github.com/lisbon-trip/itinerary/issues/4182") == pill)
    }

    @Test func `other links stay links`() {
        #expect(self.resolve("https://github.com/openclaw/openclaw/issues/12") == nil)
        #expect(self.resolve("https://github.com/openclaw/openclaw/commit/16e59b96f8cd") == nil)
        #expect(self.resolve("https://github.com/openclaw/openclaw") == nil)
        #expect(self.resolve("https://example.com/openclaw/openclaw/pull/12") == nil)
        #expect(self.resolve("openclaw-file:?path=README.md") == nil)
    }

    @Test func `link text names the pull request only after its number`() throws {
        let link = "https://github.com/openclaw/openclaw/pull/210798"
        let url = try #require(URL(string: link))
        for label in ["#210798 Fix [sic", "this fix", "#210798", "#21079 Other", "#2107981 Other"] {
            #expect(ChatPullRequestLink.title(of: url, in: ["See [\(label)](\(link))."]) == nil, "\(label)")
        }
        for label in [
            "#210798 Keep the sheet still",
            "openclaw/openclaw#210798: Keep the sheet still",
            "PR #210798 Keep the sheet still",
        ] {
            #expect(
                ChatPullRequestLink.title(of: url, in: ["Hi", "See [\(label)](\(link))."]) ==
                    "Keep the sheet still",
                "\(label)")
        }
        let first = "[#210798 Keep the sheet still](\(link))"
        #expect(ChatPullRequestLink.title(of: url, in: [first, "Again: \(first)"]) == "Keep the sheet still")
        #expect(ChatPullRequestLink.title(of: url, in: [first, "[#210798 Keep the sheet still](\(link)/checks)"]) ==
            "Keep the sheet still")
        #expect(ChatPullRequestLink.title(of: url, in: ["\(link).", first]) == "Keep the sheet still")
        for other in ["[#210798 Another name](\(link))", "[#210798 Another name](\(link)/checks)"] {
            #expect(ChatPullRequestLink.title(of: url, in: ["\(first) or \(other)"]) == nil, "\(other)")
        }
        #expect(ChatPullRequestLink.title(of: url, in: ["\(first), \(link)1"]) == "Keep the sheet still")
    }

    @Test func `unlinked pull request from sheet ID`() throws {
        let pr = try #require(ChatActivityPullRequest.unlinked(id: "openclaw/openclaw#210798"))
        #expect(pr.url == "https://github.com/openclaw/openclaw/pull/210798")
        #expect([pr.owner, pr.repo] == ["openclaw", "openclaw"])
        #expect(pr.number == 210_798)
        #expect(pr.details == nil)
        for id in ["openclaw#1", "openclaw/openclaw#0", "a/b/c#1", "openclaw/openclaw", "/openclaw#1"] {
            #expect(ChatActivityPullRequest.unlinked(id: id) == nil, "\(id)")
        }
    }

    @Test func `reader overview describes an unlinked pull request`() throws {
        let request = try #require(ChatActivityPullRequest.unlinked(id: "lisbon-trip/booking-notes#4207"))
        // The overview section leaves checks for a later read, as the Gateway's GitHub reader does.
        let overview = Data("""
        {"url":"https://github.com/lisbon-trip/booking-notes/pull/4207","title":"Add the ferry times",
         "author":"molty","badge":{"label":"Draft","tone":"neutral"},"filesTotal":3,
         "deferredSections":["checks","files","discussion"],
         "metadata":[{"label":"Additions","value":"+86"},{"label":"Deletions","value":"−17"},
                     {"label":"Branch","value":"trip/ferries → main"}]}
        """.utf8)
        let checks = Data("""
        {"url":"https://github.com/lisbon-trip/booking-notes/pull/4207",
         "checks":{"state":"pending","summary":"1 failed","total":4,"truncated":false,
                   "items":[{"name":"build","state":"success"},{"name":"lint","state":"failure"},
                            {"name":"test","state":"pending"},{"name":"docs","state":"neutral"}]}}
        """.utf8)
        let bare = try #require(ChatPRReaderPullRequest.decode(overview, for: request.url)?.pullRequest(for: request))
        #expect(bare.details?.checks == nil)
        let merged = try #require(ChatPRReaderPullRequest.merging(checks: checks, into: overview, url: request.url))
        let reader = try #require(ChatPRReaderPullRequest.decode(merged, for: request.url))
        let pr = try #require(reader.pullRequest(for: request))
        #expect(pr.id == "lisbon-trip/booking-notes#4207")
        #expect(pr.title == "Add the ferry times")
        #expect(pr.branch == "trip/ferries")
        let details = try #require(pr.details)
        #expect(details.state == "draft")
        #expect(details.additions == 86)
        #expect(details.deletions == 17)
        #expect(details.changedFiles == 3)
        #expect(details.author?.login == "molty")
        #expect(details.checks == .init(state: "failing", passed: 1, failed: 1, skipped: 1, running: 1))
        #expect(pr.liveChecks(status: "ready") == details.checks)
        // Checks for another URL never land on this PR.
        let other = Data(#"{"url":"https://github.com/lisbon-trip/booking-notes/pull/1","checks":{"items":[]}}"#.utf8)
        #expect(ChatPRReaderPullRequest.merging(checks: other, into: overview, url: request.url) == nil)
    }

    @Test func `reader overview for another URL or without state is ignored`() throws {
        let request = try #require(ChatActivityPullRequest.unlinked(id: "lisbon-trip/booking-notes#4207"))
        let other = Data(#"{"url":"https://github.com/lisbon-trip/booking-notes/pull/1","badge":{"label":"Open"}}"#
            .utf8)
        #expect(ChatPRReaderPullRequest.decode(other, for: request.url) == nil)
        let stateless = Data(#"{"url":"https://github.com/lisbon-trip/booking-notes/pull/4207"}"#.utf8)
        let reader = try #require(ChatPRReaderPullRequest.decode(stateless, for: request.url))
        #expect(reader.pullRequest(for: request) == nil)
        let unavailable = Data("""
        {"url":"https://github.com/lisbon-trip/booking-notes/pull/4207","badge":{"label":"Merged"},
         "checks":{"state":"unavailable","items":[]}}
        """.utf8)
        let merged = try #require(ChatPRReaderPullRequest.decode(unavailable, for: request.url)?
            .pullRequest(for: request))
        #expect(merged.details?.state == "merged")
        #expect(merged.details?.checks == nil)
        #expect(merged.branch == "")
    }

    @Test func `stored open target defaults to the sheet`() throws {
        let suite = "ChatPullRequestLinksTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let key = OpenClawPullRequestOpenTarget.defaultsKey
        // A new install and an upgrade without a saved choice both open the sheet.
        #expect(OpenClawPullRequestOpenTarget.stored(in: defaults) == .openClaw)
        defaults.set("openclaw", forKey: key)
        #expect(OpenClawPullRequestOpenTarget.stored(in: defaults) == .openClaw)
        defaults.set("github", forKey: key)
        #expect(OpenClawPullRequestOpenTarget.stored(in: defaults) == .gitHub)
        defaults.set("safari", forKey: key)
        #expect(OpenClawPullRequestOpenTarget.stored(in: defaults) == .openClaw)
    }

    @Test func `earlier choices move to git hub`() {
        // "github" was the GitHub app choice and "browser" the Browser choice; both now open GitHub.
        #expect(OpenClawPullRequestOpenTarget(rawValue: "github") == .gitHub)
        #expect(OpenClawPullRequestOpenTarget(rawValue: "browser") == .gitHub)
        #expect(OpenClawPullRequestOpenTarget.gitHub.rawValue == "github")
        #expect(OpenClawPullRequestOpenTarget.allCases == [.openClaw, .gitHub])
    }

    @Test func `pull request pills default to all and persist`() throws {
        let suite = "ChatPullRequestLinksTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let key = OpenClawPullRequestPillFilter.defaultsKey
        #expect(OpenClawPullRequestPillFilter.stored(in: defaults) == .all)
        for filter in OpenClawPullRequestPillFilter.allCases {
            defaults.set(filter.rawValue, forKey: key)
            #expect(OpenClawPullRequestPillFilter.stored(in: defaults) == filter)
        }
        defaults.set("merged", forKey: key)
        #expect(OpenClawPullRequestPillFilter.stored(in: defaults) == .all)
    }

    @Test func `legacy pills switch migrates`() throws {
        for (shown, expected) in [(true, OpenClawPullRequestPillFilter.all), (false, .none)] {
            let suite = "ChatPullRequestLinksTests.\(UUID().uuidString)"
            let defaults = try #require(UserDefaults(suiteName: suite))
            defer { defaults.removePersistentDomain(forName: suite) }
            defaults.set(shown, forKey: OpenClawPullRequestPillFilter.legacySwitchKey)
            OpenClawPullRequestPillFilter.migrateLegacySwitch(in: defaults)
            #expect(OpenClawPullRequestPillFilter.stored(in: defaults) == expected)
            #expect(defaults.object(forKey: OpenClawPullRequestPillFilter.legacySwitchKey) == nil)
        }
        // A choice made after the switch wins, and a device without the switch keeps the default.
        let suite = "ChatPullRequestLinksTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        OpenClawPullRequestPillFilter.migrateLegacySwitch(in: defaults)
        #expect(defaults.string(forKey: OpenClawPullRequestPillFilter.defaultsKey) == nil)
        defaults.set(false, forKey: OpenClawPullRequestPillFilter.legacySwitchKey)
        defaults.set("open", forKey: OpenClawPullRequestPillFilter.defaultsKey)
        OpenClawPullRequestPillFilter.migrateLegacySwitch(in: defaults)
        #expect(OpenClawPullRequestPillFilter.stored(in: defaults) == .openAndDrafts)
    }

    @Test func `pill filter keeps unknown states and remembers known ones`() {
        func pill(_ kind: ChatActivityPill.Kind, _ state: ChatPullRequestState? = nil) -> ChatActivityPill {
            var pill = ChatActivityPill(
                kind: kind, symbol: nil, label: "", count: nil, badge: nil, labelTone: .neutral, accessibilityLabel: "")
            pill.pullRequestState = state
            return pill
        }
        let pills = [
            pill(.goal),
            pill(.pullRequest("o/r#1"), .open),
            pill(.pullRequest("o/r#2"), .draft),
            pill(.pullRequest("o/r#3"), .merged),
            pill(.pullRequest("o/r#4"), .closed),
            pill(.pullRequest("o/r#5")),
        ]
        func ids(
            _ filter: OpenClawPullRequestPillFilter,
            hidden: Set<String> = [],
            known: [String: ChatPullRequestState] = [:],
            _ list: [ChatActivityPill] = pills) -> [ChatActivityPill.Kind]
        {
            ChatActivityDock.visiblePills(list, hidden: hidden, filter: filter, knownStates: known).map(\.kind)
        }
        #expect(ids(.all, hidden: ["o/r#4"]) == pills.dropLast(2).map(\.kind) + [.pullRequest("o/r#5")])
        // No state yet: the pill stays in Open and drafts.
        #expect(ids(.openAndDrafts) == [.goal, .pullRequest("o/r#1"), .pullRequest("o/r#2"), .pullRequest("o/r#5")])
        #expect(ids(.none) == [.goal])
        // A merged PR whose details drop out for a moment stays hidden instead of flickering back.
        let known = ChatActivityDock.pullRequestStates(pills)
        #expect(known["o/r#3"] == .merged && known["o/r#5"] == nil)
        let reloading = [pill(.goal), pill(.pullRequest("o/r#3"))]
        #expect(ids(.openAndDrafts, known: known, reloading) == [.goal])
        #expect(ids(.openAndDrafts, reloading) == [.goal, .pullRequest("o/r#3")])
    }
}
