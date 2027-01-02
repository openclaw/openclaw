import Foundation
import Observation
import OpenClawChatUI
import SwiftUI
import Testing
import XCTest
@testable import OpenClaw

@MainActor
struct RootSearchRankingTests {
    private static func page(_ title: String, kind: RootSearchPage.Kind = .page) -> RootSearchPage {
        RootSearchPage(id: title, title: title, systemImage: "doc", kind: kind, target: .newChat)
    }

    private static func session(_ key: String, label: String, updatedAt: Double) -> OpenClawChatSessionEntry {
        OpenClawChatSessionEntry(key: key, updatedAt: updatedAt, label: label)
    }

    private func render(_ view: some View, width: CGFloat) throws -> Data {
        let content = view.frame(width: width).environment(\.layoutDirection, .leftToRight)
        return try #require(ImageRenderer(content: content).uiImage?.pngData())
    }

    @Test func `a narrow preview shows the whole match even after a long prefix`() throws {
        let snippet = "We cleaned the pantry and reviewed our monthly restic archive settings"
        let preview = RootSearchScreen.messagePreview(snippet, query: "RESTIC")
        let word = Text(RootSearchScreen.highlighted("restic", query: "RESTIC"))
            .font(OpenClawType.footnote)
        #expect(try self.render(preview, width: 56) == self.render(word, width: 56))
    }

    @Test func `an Arabic message in the English app keeps its original reading order`() throws {
        let snippet = "راجع نسخة الأمس"
        let preview = RootSearchScreen.messagePreview(snippet, query: "نسخة")
        let sentence = Text(RootSearchScreen.highlighted(snippet, query: "نسخة"))
            .font(OpenClawType.footnote)
            .foregroundStyle(OpenClawSidebarPalette.muted)
        #expect(try self.render(preview, width: 220) == self.render(sentence, width: 220))
    }

    @Test func `pages rank exact then prefix then contains, alphabetical inside a rank`() {
        let base = ["Skill Workshop", "Usage", "Sessions"].map { Self.page($0) }
        let catalog = ["Skills", "speech skills", "Azure skill", "skill"].map { Self.page($0, kind: .skill) }
        let titles = RootSearchRanking.pages(base: base, catalog: catalog, query: "  SkIlL\n").map(\.title)
        #expect(titles == ["skill", "Skill Workshop", "Skills", "Azure skill", "speech skills"])
    }

    @Test func `catalog matches stop at ten while commands are never cut`() {
        let catalog = (0..<14).map { Self.page("Plugin \($0)", kind: .plugin) }
        let pages = RootSearchRanking.pages(base: [Self.page("Plugins")], catalog: catalog, query: "plugin")
        #expect(pages.count == 11)
        #expect(pages.first?.title == "Plugins")
    }

    @Test func `sessions put an exact title first, then the most recent`() {
        let sessions = [
            Self.session("a", label: "Speech practice", updatedAt: 3),
            Self.session("b", label: "speech", updatedAt: 1),
            Self.session("c", label: "Wedding speech draft", updatedAt: 5),
            Self.session("d", label: "Grocery list", updatedAt: 9),
        ]
        #expect(RootSearchRanking.sessions(sessions, query: "  sPeEcH\n").map(\.key) == ["b", "c", "a"])
    }

    @Test func `messages skip sessions already found by title and keep one row per session`() {
        let sessions = [
            Self.session("a", label: "Trip plan", updatedAt: 1),
            Self.session("b", label: "Grocery list", updatedAt: 2),
            Self.session("c", label: "Speech notes", updatedAt: 3),
        ]
        let hits = [
            RootSearchTranscriptHit(sessionKey: "a", snippet: "turn on  speech\nfor walking", score: 0.4),
            RootSearchTranscriptHit(sessionKey: "b", snippet: "add items by speech", score: 0.9),
            RootSearchTranscriptHit(sessionKey: "a", snippet: "second hit", score: 0.3),
            RootSearchTranscriptHit(sessionKey: "c", snippet: "speech", score: 1),
            RootSearchTranscriptHit(sessionKey: "missing", snippet: "speech", score: 2),
        ]
        let messages = RootSearchRanking.messages(hits: hits, sessions: sessions, excluding: ["c"])
        #expect(messages.map(\.session.key) == ["b", "a"])
        #expect(messages.last?.snippet == "turn on speech for walking")
    }

    @Test(arguments: [("now", "m7"), ("before-reset", nil)] as [(String, String?)])
    func `a message result opens its message only in the transcript the chat still has`(
        transcript: String, expected: String?) async
    {
        let model = RootSearchModel()
        model.query = "Orchid"
        await model.runServerSearch(agentID: nil) { request in
            if request.method == "sessions.list" { return Data(#"{"sessions":[]}"#.utf8) }
            return Data("""
            {"sessions":[{"key":"a","sessionId":"now"}],"results":[
              {"sessionKey":"a","sessionId":"\(transcript)","messageId":"m7","snippet":"Orchid","score":1}]}
            """.utf8)
        }
        #expect(model.messages.map(\.id) == ["a"])
        #expect(model.messages.first?.messageID == expected)
    }

    @Test func `removing a title match refreshes archived chats and discards stale transcript hits`() async {
        let model = RootSearchModel()
        model.query = "Orchid"
        model.sessionKeys = ["a"]
        await model.runServerSearch(agentID: nil) { request in
            if request.method == "sessions.list" { return Data(#"{"sessions":[]}"#.utf8) }
            return Data(#"""
            {"sessions":[{"key":"a"},{"key":"b"}],"results":[
              {"sessionKey":"a","snippet":"Orchid","score":2},{"sessionKey":"b","snippet":"Orchid","score":1}]}
            """#.utf8)
        }
        #expect(model.messages.map(\.id) == ["b"])
        let searchID = model.serverSearchID
        model.sessionKeys = []
        #expect(model.messages.isEmpty)
        #expect(model.archivedPhase == .loading && model.serverSearchID != searchID)
    }

    @Test(arguments: [false, true])
    func `messages arrive before archived titles`(supersedeQuery: Bool) async {
        let model = RootSearchModel()
        model.query = "Orchid"
        let published = XCTestExpectation(description: "Transcript matches appeared")
        withObservationTracking { _ = model.messages } onChange: { published.fulfill() }

        await model.runServerSearch(agentID: nil) { request in
            if request.method == "sessions.search" {
                return Data(#"""
                {"sessions":[{"key":"a"},{"key":"b"}],"results":[
                  {"sessionKey":"a","snippet":"Orchid","score":2},{"sessionKey":"b","snippet":"Orchid","score":1}]}
                """#.utf8)
            }
            _ = await XCTWaiter.fulfillment(of: [published], timeout: 3)
            await MainActor.run {
                #expect(model.messages.map(\.id) == ["a", "b"])
                if supersedeQuery { model.query = "Tulip" }
            }
            return Data(#"{"sessions":[{"key":"a","label":"Orchid notes","archived":true}]}"#.utf8)
        }
        #expect(model.messages.map(\.id) == (supersedeQuery ? [] : ["b"]))
        #expect(model.archived.map(\.key) == (supersedeQuery ? [] : ["a"]))
    }

    @Test func `all results show pages then sessions then messages`() {
        var results = RootSearchScreen.Results(
            pages: [Self.page("Notes")],
            sessions: [Self.session("a", label: "Notes", updatedAt: 2)],
            messages: [RootSearchMessage(session: Self.session("b", label: "Draft", updatedAt: 1), snippet: "Notes")],
            messagePhase: .done)
        #expect(results.allSections == [.pages, .sessions, .messages])
        results.pages.removeAll()
        #expect(results.allSections == [.sessions, .messages])
    }

    @Test func `a tab shows a number only above zero once its search returned`() {
        #expect(RootSearchRanking.tabCount(0, isSettled: true) == nil)
        #expect(RootSearchRanking.tabCount(3, isSettled: false) == nil)
        #expect(RootSearchRanking.tabCount(3, isSettled: true) == 3)
    }

    @Test(arguments: [true, false]) func `retry only requests messages`(archiveHasMatch: Bool) async {
        let gateway = SearchGateway(archiveHasMatch: archiveHasMatch)
        let model = RootSearchModel(debounce: { await gateway.debounce() })
        let request: RootSearchModel.Request = { try await gateway.request($0) }
        let expectedKeys = archiveHasMatch ? ["agent:main:archived"] : []
        model.query = "speech"
        await model.runServerSearch(agentID: "main", request: request)
        #expect(model.archivedPhase == .done)
        #expect(model.archived.map(\.key) == expectedKeys)
        #expect(model.messagePhase == .failed)

        model.retryMessages()
        #expect(model.archivedPhase == .done)
        #expect(model.archived.map(\.key) == expectedKeys)
        await model.runServerSearch(agentID: "main", request: request)
        #expect(model.archived.map(\.key) == expectedKeys)
        #expect(model.messagePhase == .done)
        #expect(await gateway.archiveCalls == 1)
        #expect(await gateway.messageQueries == ["speech", "speech"])
        #expect(await gateway.debounceCalls == 1)

        let id = model.serverSearchID
        model.refreshServerSearch()
        #expect(model.archived.isEmpty)
        #expect(model.archivedPhase == .loading)
        #expect(model.serverSearchID != id)

        model.query = "another query"
        #expect(model.archived.isEmpty)
        await model.runServerSearch(agentID: "main", request: request)
        #expect(await gateway.archiveCalls == 2)
        #expect(await gateway.messageQueries == ["speech", "speech", "another query"])
        #expect(await gateway.debounceCalls == 2)
    }

    enum RetryInvalidation: CaseIterable, Sendable {
        case query, offline, authority
    }

    @Test(arguments: RetryInvalidation.allCases)
    func `Retry discards an obsolete response`(invalidation: RetryInvalidation) async {
        let gateway = SearchGateway(archiveHasMatch: false)
        let model = RootSearchModel(debounce: { await gateway.debounce() })
        model.query = "speech"
        await model.runServerSearch(agentID: "main") { try await gateway.request($0) }
        #expect(model.messagePhase == .failed)

        model.retryMessages()
        await model.runServerSearch(agentID: "main") { request in
            #expect(request.method == "sessions.search")
            await MainActor.run {
                switch invalidation {
                case .query: model.query = "new query"
                case .offline: model.setOffline(true)
                case .authority: model.refreshServerSearch()
                }
            }
            return Data(#"""
            {"sessions":[{"key":"outside-roster"}],"results":[
                {"sessionKey":"outside-roster","snippet":"speech","score":1}]}
            """#.utf8)
        }

        #expect(model.messages.isEmpty)
        #expect(model.messagePhase == (invalidation == .offline ? .idle : .loading))
        #expect(await gateway.debounceCalls == 1)
        if invalidation == .offline {
            await model.runServerSearch(agentID: "main") { _ in
                Issue.record("Offline search must not send a request")
                return Data()
            }
        }
    }

    private actor SearchGateway {
        let archiveHasMatch: Bool
        private(set) var archiveCalls = 0
        private(set) var debounceCalls = 0
        private(set) var messageQueries: [String] = []

        init(archiveHasMatch: Bool) {
            self.archiveHasMatch = archiveHasMatch
        }

        func debounce() {
            self.debounceCalls += 1
        }

        func request(_ request: OpenClawChatGatewayRequest) throws -> Data {
            switch request.method {
            case "sessions.list":
                self.archiveCalls += 1
                let row = #"{"key":"agent:main:archived","label":"Speech notes","updatedAt":1}"#
                return Data("{\"sessions\":[\(self.archiveHasMatch ? row : "")]}".utf8)
            case "sessions.search":
                self.messageQueries.append(request.params["query"]?.value as? String ?? "")
                if self.messageQueries.count == 1 { throw CocoaError(.fileReadUnknown) }
                return Data(#"{"results":[]}"#.utf8)
            default:
                Issue.record("Unexpected search request: \(request.method)")
                throw CocoaError(.featureUnsupported)
            }
        }
    }

    @Test func `an empty search says when only recent messages were searched`() async {
        let model = RootSearchModel(debounce: {})
        for (query, truncated) in [("orchid", true), ("tulip", false)] {
            model.query = query
            #expect(!model.searchedRecentOnly)
            await model.runServerSearch(agentID: "main") { request in
                guard request.method == "sessions.search" else { return Data(#"{"sessions":[]}"#.utf8) }
                return Data((truncated ? #"{"results":[],"truncated":true}"# : #"{"results":[]}"#).utf8)
            }
            #expect(model.messagePhase == .done)
            #expect(model.searchedRecentOnly == truncated)
        }
    }

    @Test func `a search during indexing says so until the next query`() async {
        let model = RootSearchModel(debounce: {})
        model.query = "orchid"
        await model.runServerSearch(agentID: "main") { request in
            guard request.method == "sessions.search" else { return Data(#"{"sessions":[]}"#.utf8) }
            return Data(#"{"results":[],"indexing":true}"#.utf8)
        }
        #expect(model.messagePhase == .done)
        #expect(model.isIndexing)
        model.query = "tulip"
        #expect(!model.isIndexing)
    }

    @Test func `the message search reports loading from the first keystroke it will ask about`() {
        let model = RootSearchModel()
        model.query = "s"
        #expect(model.messagePhase == .idle)
        model.query = "sp"
        #expect(model.messagePhase == .loading)
        model.setOffline(true)
        #expect(model.messagePhase == .idle)
    }
}
