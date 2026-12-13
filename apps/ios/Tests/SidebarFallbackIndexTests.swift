import OpenClawChatUI
import Testing

@MainActor
struct SidebarFallbackIndexTests {
    @Test func `preserves fallback precedence`() {
        let home = self.entry("agent:main:main", children: ["home-first"])
        let first = self.entry("first", children: ["unlisted", "first", "shared", "home-first", "invalid", "grouped"])
        let second = self.entry("second", children: ["shared", "home-first", "duplicate"])
        let sessions = [
            home, first, second,
            self.entry("shared"), self.entry("home-first"),
            self.entry("invalid", parent: "missing", spawnedBy: "first"),
            self.entry("grouped", category: "Research"),
            self.entry("DUPLICATE", parent: " ", spawnedBy: "first"),
            self.entry("duplicate"),
            self.entry("cycle-a", parent: "cycle-b"), self.entry("cycle-b", parent: "cycle-a"),
        ]
        let roots = ChatSessionSidebarModel.familyTree(from: sessions, homeKeys: [home.key])
        #expect(roots.map(\.id) == [home.key, "first", "second", "home-first", "invalid", "grouped", "cycle-a"])
        #expect(roots.first { $0.id == "first" }?.children.map(\.id) == ["DUPLICATE", "shared"])
        #expect(roots.first { $0.id == "second" }?.children.isEmpty == true)
        #expect(roots.first { $0.id == "cycle-a" }?.children.map(\.id) == ["cycle-b"])
    }

    @Test func `chooses first listed parent after drawer ordering`() {
        #expect(self
            .pinnedChildren(first: self.entry("a", at: 2), second: self.entry("z", at: 1, pinned: true)) == ["child"])
        #expect(self.recentChildren(first: self.entry("a", at: 1), second: self.entry("z", at: 2)) == ["z:child"])
        #expect(self.recentChildren(first: self.entry("z", at: 1), second: self.entry("a", at: 1)) == ["a:child"])
    }

    private func sections(
        first: OpenClawChatSessionEntry,
        second: OpenClawChatSessionEntry) -> [ChatSessionSidebarModel.Section]
    {
        var first = first
        var second = second
        first.childSessions = ["child"]
        second.childSessions = ["child"]
        return ChatSessionSidebarModel.sections(
            sessions: [first, second, self.entry("child")],
            currentSessionKey: "",
            mainSessionKey: "main",
            query: "",
            placesFamilies: true)
    }

    private func pinnedChildren(first: OpenClawChatSessionEntry, second: OpenClawChatSessionEntry) -> [String] {
        self.sections(first: first, second: second).first { $0.id == "pinned" }?.nodes
            .flatMap(\.children).map(\.id) ?? []
    }

    private func recentChildren(first: OpenClawChatSessionEntry, second: OpenClawChatSessionEntry) -> [String] {
        self.sections(first: first, second: second).first { $0.id == "recent" }?.nodes.flatMap { parent in
            parent.children.map { "\(parent.id):\($0.id)" }
        } ?? []
    }

    private func entry(
        _ key: String,
        at time: Double = 0,
        pinned: Bool? = nil,
        parent: String? = nil,
        spawnedBy: String? = nil,
        category: String? = nil,
        children: [String]? = nil) -> OpenClawChatSessionEntry
    {
        var session = OpenClawChatSessionEntry(key: key, updatedAt: time, label: key)
        session.pinned = pinned
        session.parentSessionKey = parent
        session.spawnedBy = spawnedBy
        session.category = category
        session.childSessions = children
        return session
    }
}
