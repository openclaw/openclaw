import Foundation
import Testing
@testable import OpenClawChatUI

extension ChatSessionSidebarModel.Section {
    var outline: [(id: String, depth: Int)] {
        func visit(_ node: ChatSessionSidebarModel.Node, depth: Int) -> [(id: String, depth: Int)] {
            [(node.id, depth)] + node.children.flatMap { visit($0, depth: depth + 1) }
        }
        return self.nodes.flatMap { visit($0, depth: 0) }
    }
}

@MainActor
struct ChatSessionSidebarFamiliesTests {
    private func entry(
        _ key: String,
        at time: Double = 0,
        category: String? = nil,
        pinned: Bool? = nil,
        parent: String? = nil,
        spawnedBy: String? = nil,
        children: [String]? = nil) -> OpenClawChatSessionEntry
    {
        var row = OpenClawChatSessionEntry(key: key, updatedAt: time, label: key)
        row.category = category
        row.pinned = pinned
        row.parentSessionKey = parent
        row.spawnedBy = spawnedBy
        row.childSessions = children
        return row
    }

    private func outline(_ sections: [ChatSessionSidebarModel.Section]) -> [String] {
        sections.map { section in
            "\(section.id): " + section.outline.map { String(repeating: ">", count: $0.depth) + $0.id }
                .joined(separator: ",")
        }
    }

    private func sections(_ sessions: [OpenClawChatSessionEntry], groups: [String] = []) -> [String] {
        self.outline(ChatSessionSidebarModel.sections(
            sessions: sessions,
            currentSessionKey: "",
            mainSessionKey: "agent:main:main",
            groups: groups.enumerated().map { .init(name: $1, position: $0) },
            query: "",
            placesFamilies: true))
    }

    @Test func `a child without its own group stays under its parent in the parent's group`() {
        let outline = self.sections([
            self.entry("agent:main:parent", at: 1, category: "Research"),
            // Linked only from the child's side, the way the Gateway sends a spawned session.
            self.entry("agent:main:child", at: 9, parent: "agent:main:parent"),
            self.entry("agent:main:other", at: 5),
        ], groups: ["Research"])
        #expect(outline == [
            "group:Research: agent:main:parent,>agent:main:child",
            "recent: agent:main:other",
        ])
    }

    @Test func `a side chat shows on its main chat's row instead of its own`() throws {
        var main = self.entry("agent:main:main-chat", at: 1, children: ["agent:main:side", "agent:main:fork"])
        var side = self.entry("agent:main:side", at: 9, category: "Research", parent: main.key)
        side.createdSurface = "side-chat"
        side.unread = true
        side.hasActiveRun = true
        let fork = self.entry("agent:main:fork", at: 2, parent: main.key)
        #expect(self.sections([main, side, fork], groups: ["Research"]) == [
            "recent: agent:main:main-chat,>agent:main:fork",
        ])
        let root = ChatSessionSidebarModel.familyTree(from: [main, side, fork], homeKeys: []).first
        #expect(root?.session.unread == true)
        #expect(root?.session.hasActiveRun == true)
        #expect(root?.session.childSessions == [fork.key])
        #expect(root?.session.hasOwnActiveRun == false)
        var archivable = try #require(root?.session)
        archivable.sessionId = "main-chat"
        #expect(ChatSessionSidebarModel.canArchiveSession(archivable, mainSessionKey: "agent:main:main"))
        #expect(root?.session.canMarkRead == true)
        #expect(root?.session.unreadSideChats.map(\.key) == [side.key])
        var theirs = side
        theirs.sharingRole = .member
        let shared = ChatSessionSidebarModel.familyTree(from: [main, theirs], homeKeys: []).first
        #expect(shared?.session.unread == true)
        #expect(shared?.session.canMarkRead == false)

        side.archived = true
        #expect(ChatSessionSidebarModel.familyTree(from: [side], homeKeys: []).map(\.id) == [side.key])
        main.archived = true
        let separate = ChatSessionSidebarModel.familyTree(from: [main, side], homeKeys: [])
        #expect(Set(separate.map(\.id)) == [main.key, side.key])
        side.archivedWithParent = true
        let together = ChatSessionSidebarModel.familyTree(from: [main, side], homeKeys: [])
        #expect(together.map(\.id) == [main.key])
        #expect(together.flatMap(\.children).map(\.id).isEmpty)
    }

    @Test func `a side chat moved to the top level gets its own row`() throws {
        let main = self.entry("agent:main:main-chat", at: 1, children: ["agent:main:side"])
        var side = self.entry("agent:main:side", at: 9, parent: main.key)
        side.createdSurface = "side-chat"
        let event = try JSONDecoder().decode(
            OpenClawChatSessionEntry.self,
            from: Data(#"{"key":"agent:main:side","createdSurface":null,"sidebarRoot":true}"#.utf8))
        let moved = ChatSessionSidebarModel.mergingSessionFields(
            event, fields: ["createdSurface", "sidebarRoot"], into: side)
        #expect(moved.createdSurface == nil)
        #expect(self.sections([main, moved]) == ["recent: agent:main:side,agent:main:main-chat"])
    }

    @Test func `a child with its own group or pin is placed on its own`() {
        let outline = self.sections([
            self.entry("agent:main:parent", at: 3, category: "Research", children: ["agent:main:grouped"]),
            self.entry("agent:main:grouped", at: 2, category: "Delivery", parent: "agent:main:parent"),
            self.entry("agent:main:pinned", at: 1, pinned: true, spawnedBy: "agent:main:parent"),
        ], groups: ["Research", "Delivery"])
        #expect(outline == [
            "pinned: agent:main:pinned",
            "group:Research: agent:main:parent",
            "group:Delivery: agent:main:grouped",
        ])
    }

    @Test func `a pinned parent carries its children and grandchildren into Pinned`() {
        let outline = self.sections([
            self.entry("agent:main:parent", at: 1, pinned: true, children: ["agent:main:child"]),
            self.entry("agent:main:child", at: 2, children: ["agent:main:grandchild"]),
            self.entry("agent:main:grandchild", at: 3),
        ])
        #expect(outline == ["pinned: agent:main:parent,>agent:main:child,>>agent:main:grandchild"])
    }

    @Test func `children are listed newest first`() {
        let roots = ChatSessionSidebarModel.familyTree(from: [
            self.entry("p", at: 1),
            self.entry("old", at: 2, parent: "p"),
            self.entry("new", at: 8, parent: "p"),
            self.entry("mid", at: 5, parent: "p"),
        ], homeKeys: [])
        #expect(roots.map(\.id) == ["p"])
        #expect(roots[0].children.map(\.id) == ["new", "mid", "old"])
    }

    @Test func `Home is never a parent, so its children stay top level`() {
        let roots = ChatSessionSidebarModel.familyTree(from: [
            self.entry("agent:main:main", at: 1),
            self.entry("agent:main:dashboard:a", at: 2, parent: "agent:main:main"),
            self.entry("agent:ops:dashboard:b", at: 3, parent: "agent:ops:main"),
        ], homeKeys: ["agent:main:main"])
        #expect(roots.map(\.id) == ["agent:main:main", "agent:main:dashboard:a", "agent:ops:dashboard:b"])
        let allRootsAreChildless = roots.allSatisfy(\.children.isEmpty)
        #expect(allRootsAreChildless)
    }

    @Test func `a child whose parent is not listed stays top level`() {
        let roots = ChatSessionSidebarModel.familyTree(
            from: [self.entry("child", parent: "archived-parent")],
            homeKeys: [])
        #expect(roots.map(\.id) == ["child"])
    }

    @Test func `the child's own link wins over another parent's list`() {
        let roots = ChatSessionSidebarModel.familyTree(from: [
            self.entry("a", at: 2, children: ["child"]),
            self.entry("b", at: 1),
            self.entry("child", parent: "b"),
        ], homeKeys: [])
        #expect(roots.first { $0.id == "b" }?.children.map(\.id) == ["child"])
        #expect(roots.first { $0.id == "a" }?.children.isEmpty == true)
    }

    @Test func `a malformed cycle keeps every session`() {
        let roots = ChatSessionSidebarModel.familyTree(from: [
            self.entry("a", parent: "b"),
            self.entry("b", parent: "a"),
        ], homeKeys: [])
        #expect(roots.map(\.id) == ["a"])
        #expect(roots.first?.children.map(\.id) == ["b"])
        #expect(roots.first?.children.first?.children.isEmpty == true)
    }
}
