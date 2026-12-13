import OpenClawChatUI
import Testing
@testable import OpenClaw

@MainActor
struct RootSidebarEqualityTests {
    @Test func `visible inputs invalidate button equality`() {
        let session = OpenClawChatSessionEntry(
            key: "agent:main:work",
            kind: "direct",
            updatedAt: 1,
            sessionId: "work",
            label: "Work")
        func button(
            entry: OpenClawChatSessionEntry = session,
            selected: Bool = false,
            main: String = "main",
            categories: [String] = [],
            connected: Bool = true,
            needsApproval: Bool = false) -> RootSidebarSessionButton
        {
            RootSidebarSessionButton(
                session: entry,
                isSelected: selected,
                mainSessionKey: main,
                categories: categories,
                isConnected: connected,
                needsApproval: needsApproval,
                open: { _ in },
                performMutation: { _, _ in },
                fork: { _ in })
        }
        let base = button()
        #expect(base == button())
        #expect(base != button(selected: true))
        #expect(base != button(main: "other"))
        #expect(base != button(categories: ["Work"]))
        #expect(base != button(connected: false))
        #expect(base != button(needsApproval: true))
        var changed = session
        changed.status = "running"
        #expect(base != button(entry: changed))
        changed = session
        changed.unread = true
        #expect(base != button(entry: changed))
        changed = session
        changed.label = "Renamed"
        #expect(base != button(entry: changed))
    }

    @Test func `hidden child digests do not invalidate parent button`() throws {
        var parent = OpenClawChatSessionEntry(key: "parent", updatedAt: 100, label: "Parent")
        parent.hasActiveRun = true
        var children = (1...6).map { index in
            var child = OpenClawChatSessionEntry(key: "child-\(index)", updatedAt: Double(100 - index))
            child.parentSessionKey = parent.key
            return child
        }
        children[5].hasActiveRun = true
        let childKey = children[5].key
        func family() throws -> ChatSessionSidebarModel.Node {
            try #require(ChatSessionSidebarModel.familyTree(from: [parent] + children, homeKeys: []).first)
        }
        func button(_ node: ChatSessionSidebarModel.Node) -> RootSidebarSessionButton {
            RootSidebarSessionButton(
                session: node.session,
                isSelected: false,
                mainSessionKey: "main",
                categories: [],
                isConnected: true,
                open: { _ in },
                performMutation: { _, _ in },
                fork: { _ in })
        }
        var previous = try family()
        let initial = previous
        var formerUnequal = 0
        var currentUnequal = 0
        for revision in 1...4 {
            children[5].observerDigest = .init(
                runId: "run-child",
                revision: revision,
                updatedAt: Double(revision),
                headline: "Child \(revision)",
                health: "on-track")
            let updated = try family()
            #expect(updated.badges == initial.badges)
            #expect(updated.children.map(\.id) == initial.children.map(\.id))
            for collapsed: Set<String> in [[parent.key], []] {
                let rows = SessionFamilyRows.rows([updated], collapsed: collapsed)
                #expect(!rows.map(\.id).contains(childKey))
                #expect(rows.map(\.id) == SessionFamilyRows.rows([initial], collapsed: collapsed).map(\.id))
            }
            if previous != updated { formerUnequal += 1 }
            if button(previous) != button(updated) { currentUnequal += 1 }
            previous = updated
        }
        #expect(formerUnequal == 4)
        #expect(currentUnequal == 0)
        let shown = SessionFamilyRows.rows([previous], collapsed: [], shownChildren: [parent.key: 6])
        let last = try #require(shown.last)
        guard case let .session(child, _) = last else {
            Issue.record("Expected the sixth child")
            return
        }
        #expect(child.id == childKey)
        #expect(child.session.observerDigest?.headline == "Child 4")
        parent.observerDigest = .init(
            runId: "run-parent", revision: 1, updatedAt: 1, headline: "Parent update", health: "on-track")
        #expect(try button(previous) != button(family()))
    }
}
