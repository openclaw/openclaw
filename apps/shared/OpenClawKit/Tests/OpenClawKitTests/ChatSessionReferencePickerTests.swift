import Foundation
import Testing
@testable import OpenClawChatUI

@MainActor
struct ChatSessionReferencePickerTests {
    @Test(arguments: [
        ("#", ""),
        ("see #release check", "release check"),
        ("see #release ", "release "),
        ("`a` #rel", "rel"),
        ("``a ` b`` #rel", "rel"),
        ("a \\` b #rel", "rel"),
        ("```sh\nprintf '```'\n```\nsee #rel", "rel"),
        ("~~~\na ` b\n~~~\nsee #rel", "rel"),
        ("#12-hour clock", "12-hour clock"),
        ("#v2.1 notes", "v2.1 notes"),
    ])
    func `a hash at the end starts a session search`(input: String, query: String) {
        #expect(self.query(in: input) == query)
    }

    @Test(arguments: [
        "#123",
        "#12 foo",
        "is it #123?",
        "(see #release)",
        "see #release. Then",
        "# Heading",
        "C#",
        "https://a.b/#x",
        "[Fix \\#a](/chat) ",
        "Use `text #rel",
        "A \\` then `code #rel",
        "``a ` #rel",
        "```\n`a` #rel",
        "```\n#rel",
        "~~~sh\n#rel",
        "```sh\nprintf '```'\n#rel",
    ])
    func `other hashes stay text`(input: String) {
        #expect(self.query(in: input) == nil)
    }

    @Test func `lists recent sessions and puts an exact title first`() {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: TestChatTransport(historyResponses: []))
        let rows = [
            OpenClawChatSessionEntry(key: "agent:main:pinned", displayName: "Release plan", updatedAt: 1, pinned: true),
            OpenClawChatSessionEntry(key: "agent:main:main", displayName: "Release now", updatedAt: 9),
            OpenClawChatSessionEntry(key: "global", displayName: "Release everywhere", updatedAt: 8),
            OpenClawChatSessionEntry(key: "agent:main:subagent:a", displayName: "Release run", updatedAt: 7),
            OpenClawChatSessionEntry(key: "agent:main:cron:daily", displayName: "Release report", updatedAt: 6),
            OpenClawChatSessionEntry(key: "agent:main:notes", displayName: "Release notes", updatedAt: 5),
            OpenClawChatSessionEntry(key: "agent:main:notes", displayName: "Old release name", updatedAt: 5),
            OpenClawChatSessionEntry(key: "agent:main:release", displayName: "Groceries", updatedAt: 4),
            OpenClawChatSessionEntry(key: "agent:main:exact", displayName: "Release", updatedAt: 0),
        ]
        let recent = model.sessionCandidates(in: rows, matching: "")
        #expect(recent.map(\.displayName) == ["Release notes", "Groceries", "Release plan", "Release"])
        let found = model.sessionCandidates(in: rows, matching: "release ")
        #expect(found.map(\.displayName) == ["Release", "Release report", "Release notes", "Release plan"])
    }

    @Test func `finds a session by the title the app shows for it`() {
        let model = OpenClawChatViewModel(
            sessionKey: "agent:main:current", transport: TestChatTransport(historyResponses: []))
        model.sessionTitle = { $0.derivedTitle ?? "Main chat" }
        var derived = OpenClawChatSessionEntry(key: "agent:main:dashboard:a")
        derived.derivedTitle = "Plan a weekend in Porto"
        let rows = [derived, OpenClawChatSessionEntry(key: "agent:main:main")]
        #expect(model.sessionCandidates(in: rows, matching: "porto").map(\.id) == [derived.key])
        #expect(model.sessionCandidates(in: rows, matching: "main chat").map(\.id) == ["agent:main:main"])
    }

    @Test func `picking a session inserts its link and keeps the people already picked`() {
        let model = OpenClawChatViewModel(
            sessionKey: "agent:main:current", transport: TestChatTransport(historyResponses: []))
        let sam = ChatMentionPick(profileID: "sam", name: "Sam", start: 0)
        model.input = "@Sam see #release [v2"
        model.sessionPresence.mentionPicks = [sam]
        model.pickMention(.init(
            profileId: "", displayName: "Release [v2]", sessionKey: "agent:main:discord:a/b"))
        #expect(model.input == #"@Sam see [Release &#91;v2\]](/chat?session=agent:main:discord:a%2Fb) "#)
        #expect(model.composerMentionPicks == [sam])
        model.savedGatewayPath = { "/openclaw/" }
        model.input = "#notes"
        model.pickMention(.init(profileId: "", displayName: "Notes", sessionKey: "agent:main:notes"))
        #expect(model.input == "[Notes](/openclaw/chat?session=agent:main:notes) ")
        model.input = "@Sam #Ops "
        model.sessionPresence.mentionPicks = [.init(profileID: "sam", name: "Sam #Ops", start: 0)]
        #expect(model.composerSessionQuery == nil)
        #expect(OpenClawChatSessionLink.markdown(title: "A\nB", key: "main", basePath: "/openclaw/") ==
            "[A B](/openclaw/chat?session=main)")
    }

    @Test(arguments: [
        ("compare #rel| and tell me why", "rel"),
        ("compare #rel|and tell me why", "rel"),
        ("compare #|and tell me why", ""),
        ("#rel|\nThen", "rel"),
        ("🌱 #rel| 🌱", "rel"),
    ])
    func `a hash before the cursor starts a session search`(marked: String, query: String) {
        let model = self.model(at: marked)
        #expect(model.composerSessionQuery == query)
    }

    @Test func `text after the cursor and selected text start no search`() {
        let model = self.model(at: "compare | with #rel")
        #expect(model.composerSessionQuery == nil)
        model.sessionPresence.composerSelection = NSRange(location: 14, length: 4)
        #expect(model.composerSessionQuery == nil)
        model.input += "ease"
        #expect(model.composerSessionQuery == "release")
        #expect(self.model(at: "fix #|123").composerSessionQuery == nil)
    }

    @Test func `picking mid message keeps the rest, moves later people and puts the cursor after the link`() {
        let model = self.model(at: "ask #rel|then @Sam ")
        let sam = ChatMentionPick(profileID: "sam", name: "Sam", start: 13)
        model.sessionPresence.mentionPicks = [sam]
        #expect(model.composerSessionQuery == "rel")
        model.pickMention(.init(profileId: "", displayName: "Release", sessionKey: "agent:main:a"))
        let linked = "ask [Release](/chat?session=agent:main:a) "
        #expect(model.input == linked + "then @Sam ")
        #expect(model.sessionPresence.composerSelection == NSRange(location: linked.utf16.count, length: 0))
        #expect(model.composerMentionPicks == [sam.shifted(by: linked.utf16.count - 8)])
    }

    @Test func `a search stops before a picked person`() {
        let model = self.model(at: "#Release @Sam|")
        #expect(model.composerSessionQuery == "Release @Sam")
        model.sessionPresence.mentionPicks = [ChatMentionPick(profileID: "sam", name: "Sam", start: 9)]
        #expect(model.composerSessionQuery == nil)
    }

    private func model(at marked: String) -> OpenClawChatViewModel {
        let model = OpenClawChatViewModel(
            sessionKey: "agent:main:current", transport: TestChatTransport(historyResponses: []))
        let parts = marked.components(separatedBy: "|")
        model.input = parts.joined()
        model.sessionPresence.composerSelection = NSRange(location: parts[0].utf16.count, length: 0)
        return model
    }

    private func query(in input: String) -> String? {
        let model = OpenClawChatViewModel(
            sessionKey: "agent:main:current", transport: TestChatTransport(historyResponses: []))
        model.input = input
        return model.composerSessionQuery
    }
}
