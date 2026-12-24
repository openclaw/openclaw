import Observation
import OpenClawChatUI
import XCTest
@testable import OpenClaw

@MainActor
final class RootSearchLocalProjectionTests: XCTestCase {
    private func page(_ id: String, _ title: String) -> RootSearchPage {
        RootSearchPage(id: id, title: title, systemImage: "doc", kind: .skill, target: .newChat)
    }

    func testPluginsOpenWhileSkillsAreLoading() async {
        let model = RootSearchModel()
        let published = XCTestExpectation(description: "Plugin names appeared")
        withObservationTracking { _ = model.plugins } onChange: { published.fulfill() }

        await model.loadCatalog(agentID: "main", namesOnly: true) { request in
            if request.method == "plugins.list" {
                return Data(#"{"plugins":[{"name":"Alpine"}]}"#.utf8)
            }
            _ = await XCTWaiter.fulfillment(of: [published], timeout: 3)
            await MainActor.run {
                XCTAssertEqual(model.plugins.first?.target, .settings(.plugins, query: "Alpine"))
            }
            return Data(#"{"skills":[{"name":"Reader"}]}"#.utf8)
        }
        XCTAssertEqual(model.skills.first?.target, .settings(.skills, query: "Reader"))
    }

    func testLateCatalogKeepsOrderAndRefreshesPageMetadata() {
        var results = RootSearchPageResults()
        let initial = self.page("one", "My Skill")
        results.update(query: "skill", base: [], catalog: [initial])
        let renamed = self.page("one", "My Skill renamed")
        let exact = self.page("two", "Skill")
        results.update(query: "skill", base: [], catalog: [exact, renamed])
        XCTAssertEqual(results.pages, [renamed, exact])
        results.update(query: "Skill", base: [], catalog: [renamed, exact])
        XCTAssertEqual(results.pages, [exact, renamed])
        results.update(query: "Skill", base: [], catalog: [exact])
        XCTAssertEqual(results.pages, [exact])
        var projections = 0
        func source() -> [RootSearchPage] {
            projections += 1
            return [initial]
        }
        results.update(query: "  \n", base: source(), catalog: source())
        XCTAssertTrue(results.pages.isEmpty)
        XCTAssertEqual(projections, 0)
    }

    func testUnchangedQueryDropsRenamedPageAndShowsReplacement() {
        var results = RootSearchPageResults()
        results.update(query: "backup", base: [], catalog: [self.page("one", "Nightly backup")])
        let renamed = self.page("one", "Weekly report")
        let replacement = self.page("two", "Hourly backup")
        results.update(query: "backup", base: [], catalog: [renamed, replacement])
        XCTAssertEqual(results.pages, [replacement])
        results.update(query: "backup", base: [], catalog: [self.page("two", "Cleanup")])
        XCTAssertTrue(results.pages.isEmpty)
    }

    func testRecentsResolveCurrentRowsInCapturedKeyOrder() {
        let model = RootSidebarModel()
        let a = OpenClawChatSessionEntry(key: "agent:main:a", updatedAt: 1, label: "A")
        let b = OpenClawChatSessionEntry(key: "agent:main:b", updatedAt: 2, label: "B")
        let duplicate = OpenClawChatSessionEntry(key: a.key, updatedAt: 3, label: "A2")
        model.applyRoster(.init(sessions: [a, duplicate, b], isCached: false, isComplete: true))
        let keys = [b.key, "missing", a.key]
        let expected = keys.compactMap { key in model.sessions.first(where: { $0.key == key })?.label }
        XCTAssertEqual(model.recentSearchSessions(keys: keys).compactMap(\.label), expected)
        _ = model.sessionsByKey
        XCTAssertEqual(model.recentSearchSessions(keys: keys).compactMap(\.label), expected)
        XCTAssertTrue(model.recentSearchSessions(keys: []).isEmpty)
    }

    func testCachedSessionLookupFollowsRosterReplacement() {
        let model = RootSidebarModel()
        let key = "agent:main:work"
        let first = OpenClawChatSessionEntry(key: key, updatedAt: 1, label: "First")
        let duplicate = OpenClawChatSessionEntry(key: key, updatedAt: 2, label: "Duplicate")
        model.applyRoster(.init(sessions: [first, duplicate], isCached: false, isComplete: true))
        XCTAssertEqual(model.sessionsByKey[key]?.label, model.sessions.first(where: { $0.key == key })?.label)
        XCTAssertNotNil(model.sessionsByKey[key])
        let renamed = OpenClawChatSessionEntry(key: key, updatedAt: 3, label: "Renamed")
        model.applyRoster(.init(sessions: [renamed], isCached: false, isComplete: true))
        XCTAssertEqual(model.sessionsByKey[key]?.label, "Renamed")
        model.applyRoster(.init(sessions: [], isCached: false, isComplete: true))
        XCTAssertNil(model.sessionsByKey[key])
    }

    func testNewPageDoesNotCompeteWithFullAutomationLimit() {
        var results = RootSearchPageResults()
        func item(_ id: String, _ title: String, _ kind: RootSearchPage.Kind) -> RootSearchPage {
            RootSearchPage(id: id, title: title, systemImage: "clock", kind: kind, target: .newChat)
        }
        let full = (0..<RootSearchRanking.catalogLimit).map { item("cron:\($0)", "Daily desk \($0)", .automation) }
        let exact = item("cron:new", "Desk", .automation)
        let desktop = item("page:desktop", "Desktop", .page)
        results.update(query: "desk", base: [], catalog: full)
        results.update(query: "desk", base: [desktop], catalog: [exact] + full)
        XCTAssertEqual(results.pages, full + [desktop])
    }
}
