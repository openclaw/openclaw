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

    @Test func `sidebar family choices survive relaunch`() throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let scope = SidebarFamilyExpansion.scope(gatewayID: "home", profileID: "owner")
        let otherGateway = SidebarFamilyExpansion.scope(gatewayID: "work", profileID: "owner")
        let otherProfile = SidebarFamilyExpansion.scope(gatewayID: "home", profileID: "guest")
        let first = SidebarFamilyExpansion(defaults: defaults)
        #expect(first.parents(in: scope).isEmpty)
        first.toggle("parent", in: scope)
        let reopened = SidebarFamilyExpansion(defaults: defaults)
        #expect(reopened.parents(in: scope) == ["parent"])
        #expect(reopened.parents(in: otherGateway).isEmpty)
        #expect(reopened.parents(in: otherProfile).isEmpty)
        reopened.toggle("parent", in: scope)
        #expect(SidebarFamilyExpansion(defaults: defaults).parents(in: scope).isEmpty)
    }

    @Test func `flattened rows keep identity when a group moves or collapses`() {
        let family = Self.family(children: 7)
        let recent = SessionListSection.ID.group(.recent)
        let category = SessionListSection.ID.category("parent")
        func ids(group: SessionListSection.ID, closed: Bool) -> [SessionListItem.ID] {
            let sections = [
                SessionListSection(id: category, nodes: group == category ? family : []),
                SessionListSection(id: recent, nodes: group == recent ? family : []),
            ]
            return SessionListItem.items(
                in: sections,
                isCollapsed: { closed && $0 == group },
                collapsedParents: [],
                shownChildren: [:],
                keepsVisible: { $0.id == "child-7" }).map(\.id)
        }
        let rows: [SessionListItem.ID] = [.session("parent")] + (1...5).map { .session("child-\($0)") } +
            [.session("child-7"), .showMore("parent")]
        #expect(ids(group: recent, closed: false) == [.header(category), .header(recent)] + rows)
        #expect(ids(group: category, closed: false) == [.header(category)] + rows + [.header(recent)])
        #expect(ids(group: category, closed: true) == [.header(category), .header(recent)])
    }

    @Test func `a parent lists five children, then Show more adds five at a time`() {
        #expect(SessionFamilyShowMoreButton.title == "Show more")
        let nodes = Self.family(children: 12)
        let first = SessionFamilyRows.rows(nodes, collapsed: [])
        #expect(Self.ids(first) == ["parent"] + (1...5).map { "child-\($0)" } + ["showMore:parent"])
        #expect(first.last == .showMore(parentID: "parent", depth: 1, hiddenCount: 7, nextLimit: 10))

        let second = SessionFamilyRows.rows(nodes, collapsed: [], shownChildren: ["parent": 10])
        #expect(second.count == 1 + 10 + 1)
        #expect(second.last == .showMore(parentID: "parent", depth: 1, hiddenCount: 2, nextLimit: 12))

        let all = SessionFamilyRows.rows(nodes, collapsed: [], shownChildren: ["parent": 12])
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
        #expect(rows.last == .showMore(parentID: "parent", depth: 1, hiddenCount: 2, nextLimit: 8))
    }

    @Test(arguments: [14, 15])
    func `expanding a family keeps all fifteen recent chats in the drawer`(position: Int) {
        let chats = (1...16).map {
            OpenClawChatSessionEntry(key: "chat-\($0)", updatedAt: Double(100 - $0))
        }
        let parent = "chat-\(position)"
        let child = OpenClawChatSessionEntry(key: "child", parentSessionKey: parent)
        let sections = RootSidebarModel.sections(
            sessions: chats + [child],
            query: "",
            currentSessionKey: "main",
            mainSessionKey: "main",
            activeAgentID: "main",
            groups: [],
            rosterIsComplete: true)
        var expected = chats.prefix(15).map(\.key)
        #expect(Self.ids(RootSidebar.sessionRows(in: sections, collapsedParents: [parent])) == expected)
        expected.insert(child.key, at: position)
        #expect(Self.ids(RootSidebar.sessionRows(in: sections, collapsedParents: [])) == expected)
    }
}
