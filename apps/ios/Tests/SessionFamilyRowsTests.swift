import Foundation
import OpenClawChatUI
import Testing
@testable import OpenClaw

@MainActor
struct SessionFamilyRowsTests {
    private static func family(children count: Int) -> [ChatSessionSidebarModel.Node] {
        let parent = OpenClawChatSessionEntry(key: "parent", updatedAt: 100, label: "parent")
        let children = (1...count).map { index in
            var child = OpenClawChatSessionEntry(key: "child-\(index)", updatedAt: Double(100 - index), label: "c")
            child.parentSessionKey = "parent"
            return child
        }
        return ChatSessionSidebarModel.familyTree(from: [parent] + children, homeKeys: [])
    }

    private static func ids(_ rows: [SessionFamilyRow]) -> [String] {
        rows.map(\.id)
    }

    @Test func `a parent lists five children, then Show more adds five at a time`() {
        let nodes = Self.family(children: 12)
        let first = SessionFamilyRows.rows(nodes, collapsed: [])
        #expect(Self.ids(first) == ["parent"] + (1...5).map { "child-\($0)" } + ["showMore:parent"])
        #expect(first.last == .showMore(parentID: "parent", depth: 1, hiddenCount: 7))
        #expect(SessionFamilyShowMoreButton.title(hiddenCount: 7) == "Show 5 more")

        let second = SessionFamilyRows.rows(
            nodes, collapsed: [], shownChildren: ["parent": SessionFamilyRows.nextLimit(after: nil)])
        #expect(second.count == 1 + 10 + 1)
        #expect(second.last == .showMore(parentID: "parent", depth: 1, hiddenCount: 2))
        #expect(SessionFamilyShowMoreButton.title(hiddenCount: 2) == "Show 2 more")

        let all = SessionFamilyRows.rows(
            nodes, collapsed: [], shownChildren: ["parent": SessionFamilyRows.nextLimit(after: 10)])
        #expect(Self.ids(all) == ["parent"] + (1...12).map { "child-\($0)" })
    }

    @Test func `exactly five children need no Show more`() {
        let rows = SessionFamilyRows.rows(Self.family(children: 5), collapsed: [])
        #expect(rows.count == 6)
        #expect(rows.allSatisfy {
            if case .session = $0 {
                true
            } else {
                false
            }
        })
        #expect(rows.map(\.depth) == [0, 1, 1, 1, 1, 1])
    }

    @Test func `a collapsed parent hides its children and then shows them again`() {
        let nodes = Self.family(children: 3)
        #expect(Self.ids(SessionFamilyRows.rows(nodes, collapsed: ["parent"])) == ["parent"])
        #expect(Self.ids(SessionFamilyRows.rows(nodes, collapsed: [])) == ["parent", "child-1", "child-2", "child-3"])
    }

    @Test func `a child that needs attention stays listed past the limit`() {
        let rows = SessionFamilyRows.rows(Self.family(children: 8), collapsed: []) { $0.id == "child-7" }
        #expect(Self.ids(rows) == ["parent"] + (1...5).map { "child-\($0)" } + ["child-7", "showMore:parent"])
        #expect(rows.last == .showMore(parentID: "parent", depth: 1, hiddenCount: 2))
    }

    @Test func `the drawer stops before a family that would pass its cap`() {
        var rows: [OpenClawChatSessionEntry] = (1...12).map {
            OpenClawChatSessionEntry(key: "solo-\($0)", updatedAt: Double(200 - $0), label: "s")
        }
        rows.append(OpenClawChatSessionEntry(key: "parent", updatedAt: 1, label: "p"))
        for index in 1...3 {
            var child = OpenClawChatSessionEntry(key: "child-\(index)", updatedAt: 0, label: "c")
            child.parentSessionKey = "parent"
            rows.append(child)
        }
        let sections = RootSidebarModel.sections(
            sessions: rows,
            query: "",
            currentSessionKey: "main",
            mainSessionKey: "main",
            activeAgentID: "main",
            groups: [],
            rosterIsComplete: true)
        let shown = RootSidebar.sessionRows(in: sections, collapsedParents: [])
        #expect(shown.count == 12)
        #expect(!shown.contains { $0.id == "parent" })
        let collapsed = RootSidebar.sessionRows(in: sections, collapsedParents: ["parent"])
        #expect(collapsed.last?.id == "parent")
    }
}
