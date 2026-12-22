import Foundation
import Testing
@testable import OpenClaw

@MainActor
struct IOSPluginPagesTests {
    private func row(_ plugin: String, _ navigation: String) -> [String: Any] {
        [
            "pluginId": plugin, "navigationId": navigation, "pageId": "report", "label": "Report",
            "params": ["q": "a&plugin=b", "id": "other"],
        ]
    }

    @Test func scopedNavigationAndQuery() throws {
        let first = self.row("one", "today")
        let pages = try #require(IOSPluginPage.decode([
            first, first, self.row("one", "week"), self.row("two", "today"), self.row("", "bad"),
        ]))
        #expect(pages.count == 3)
        #expect(pages[0].queryItems == [
            URLQueryItem(name: "plugin", value: "one"), URLQueryItem(name: "id", value: "report"),
            URLQueryItem(name: "p.id", value: "other"), URLQueryItem(name: "p.q", value: "a&plugin=b"),
        ])
        #expect(IOSPluginPage.decode(Array(repeating: first, count: 101)) == nil)
        #expect(IOSPluginPage.decode([["url": "https://example.com"]]) == [])
    }

    @Test func pinsSurviveRefreshWithoutRetainingTargets() throws {
        let pages = try #require(IOSPluginPage.decode([self.row("one", "today")]))
        let id = try #require(pages.first?.id)
        let stored = IOSPluginPages.toggling(id, in: Data())
        #expect(IOSPluginPages.pins(from: stored) == [id])
        #expect(!String(decoding: stored, as: UTF8.self).contains("report"))
        #expect(IOSPluginPages.pins(from: IOSPluginPages.toggling(id, in: stored)).isEmpty)
        let catalog = IOSPluginPages()
        let scope = IOSPluginPages.Scope(gateway: "a", profile: "b", generation: 1)
        catalog.publish(pages, for: scope)
        #expect(catalog.snapshot(for: scope) == pages)
        for other in [
            IOSPluginPages.Scope(gateway: "a", profile: "c", generation: 1),
            IOSPluginPages.Scope(gateway: "c", profile: "b", generation: 1),
        ] {
            #expect(other.storageKey != scope.storageKey)
            #expect(catalog.snapshot(for: other) == nil)
        }
        let next = IOSPluginPages.Scope(gateway: "a", profile: "b", generation: 2)
        #expect(next.storageKey == scope.storageKey)
        #expect(catalog.snapshot(for: next) == nil)
        catalog.invalidate()
        #expect(catalog.snapshot(for: scope) == nil)
        catalog.publish([], for: scope)
        #expect(catalog.snapshot(for: scope) == [])
    }
}
