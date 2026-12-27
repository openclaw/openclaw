import Foundation
import OpenClawChatUI
import Testing
@testable import OpenClaw

struct SessionListGroupingTests {
    @Test func `sorts families by latest descendant activity`() throws {
        var grandchild = Self.session("grandchild", at: 100, parent: "child")
        grandchild.lastActivityAt = 10
        let sessions = [
            Self.session("z-tie", at: 10),
            Self.session("newer", at: 11),
            Self.session("a-parent", at: 1),
            Self.session("child", at: 2, parent: "a-parent"),
            grandchild,
            OpenClawChatSessionEntry(key: "no-date"),
            Self.session("negative", at: -1),
        ]
        let sections = SessionListGrouping.sections(sessions, knownCategories: [], needsApproval: { _ in false })
        let recent = try #require(sections.first)
        #expect(recent.id == .group(.recent))
        #expect(SessionFamilyRows.rows(recent.nodes, collapsed: ["a-parent"]).map(\.id) == [
            "newer", "a-parent", "z-tie", "no-date", "negative",
        ])
        #expect(Self.layout(sections) == ["recent: newer,a-parent,>child,>>grandchild,z-tie,no-date,negative"])
    }

    private static func session(
        _ key: String,
        at time: Double,
        pinned: Bool = false,
        unread: Bool = false,
        running: Bool = false,
        status: String? = nil,
        category: String? = nil,
        parent: String? = nil) -> OpenClawChatSessionEntry
    {
        var entry = OpenClawChatSessionEntry(key: key, updatedAt: time, label: key)
        entry.parentSessionKey = parent
        entry.pinned = pinned
        entry.unread = unread
        entry.hasActiveRun = running
        entry.status = status
        entry.category = category
        return entry
    }

    private static func layout(_ sections: [SessionListSection]) -> [String] {
        sections.map { section in
            let name = switch section.id {
            case let .group(group): group.rawValue
            case let .category(name): "#\(name)"
            case .project: "project \(section.title)"
            }
            let rows = SessionFamilyRows.rows(section.nodes, collapsed: []).map { row in
                String(repeating: ">", count: row.depth) + row.id
            }
            return "\(name): \(rows.joined(separator: ","))"
        }
    }

    @Test func `state wins over pinned and every session sits in one group`() {
        let sessions = [
            Self.session("approval", at: 1, pinned: true, running: true),
            Self.session("failed", at: 2, unread: true, status: "failed"),
            Self.session("seen-failure", at: 3, status: "failed"),
            Self.session("running-pinned", at: 4, pinned: true, running: true),
            Self.session("running", at: 5, running: true),
            Self.session("pinned", at: 6, pinned: true),
            Self.session("unread", at: 7, unread: true),
            Self.session("grouped", at: 8, category: "Work"),
            Self.session("old", at: 0),
        ]
        let sections = SessionListGrouping.sections(
            sessions,
            knownCategories: [],
            needsApproval: { $0.key == "approval" })
        #expect(Self.layout(sections) == [
            "needsYou: failed,approval",
            "working: running,running-pinned",
            "pinned: pinned",
            "#Work: grouped",
            "recent: unread,seen-failure,old",
        ])
    }

    @Test func `needs you and working show only with sessions, stored groups stay as move targets`() {
        let sections = SessionListGrouping.sections(
            [Self.session("a", at: 1)],
            knownCategories: ["Empty"],
            needsApproval: { _ in false })
        #expect(Self.layout(sections) == ["#Empty: ", "recent: a"])
    }

    @Test func `projects fold worktrees without merging unrelated projects with the same name`() {
        var original = Self.session("original", at: 1, category: "Manual")
        original.spawnedWorkspaceDir = "/src/atlas"
        var worktree = Self.session("worktree", at: 2)
        worktree.spawnedWorkspaceDir = "/src/atlas/.claude/worktrees/new-feature/"
        var otherProject = Self.session("other-project", at: 3)
        otherProject.spawnedWorkspaceDir = "/vendor/atlas"
        let sessions = [original, worktree, otherProject]

        let grouped = SessionListGrouping.sections(
            sessions, knownCategories: ["Manual"], needsApproval: { _ in false }, groupByProject: true)
        #expect(Self.layout(grouped) == [
            "project src/atlas: worktree,original",
            "project vendor/atlas: other-project",
            "#Manual: ",
        ])
        #expect(Set(grouped.map(\.id)).count == 3)

        let defaults = SessionListGrouping.sections(
            sessions,
            knownCategories: ["Manual"],
            needsApproval: { _ in false })
        #expect(Self.layout(defaults) == ["#Manual: original", "recent: other-project,worktree"])
    }

    @Test func `projects keep attention and pins above grouped families and preserve unassigned rows`() {
        var approvalParent = Self.session("approval-parent", at: 1, pinned: true)
        approvalParent.spawnedWorkspaceDir = "/src/atlas"
        var approvalChild = Self.session("approval-child", at: 2, parent: "approval-parent")
        approvalChild.spawnedWorkspaceDir = "/src/other"
        var running = Self.session("running", at: 3, running: true)
        running.spawnedWorkspaceDir = "/src/atlas"
        var pinned = Self.session("pinned", at: 4, pinned: true)
        pinned.spawnedWorkspaceDir = "/src/atlas"
        var parent = Self.session("parent", at: 5)
        parent.spawnedWorkspaceDir = "/src/atlas"
        let child = Self.session("child", at: 6, parent: "parent")
        let manual = Self.session("manual", at: 7, category: "Manual")
        let recent = Self.session("recent", at: 8)

        let sections = SessionListGrouping.sections(
            [approvalParent, approvalChild, running, pinned, parent, child, manual, recent],
            knownCategories: ["Manual"],
            needsApproval: { $0.key == "approval-child" },
            groupByProject: true)
        #expect(Self.layout(sections) == [
            "needsYou: approval-parent,>approval-child",
            "working: running",
            "pinned: pinned",
            "project atlas: parent,>child",
            "#Manual: manual",
            "recent: recent",
        ])
    }

    @Test func `a linked device folder takes precedence over stale repository and workspace metadata`() throws {
        let session = try JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(#"""
        {
          "key":"device-chat",
          "deviceFolder":{"deviceId":"device-a","path":"/srv/existing"},
          "repository":{"url":"https://example.test/old-repo"},
          "spawnedWorkspaceDir":"/stale/workspace"
        }
        """#.utf8))
        #expect(ChatSessionSidebarModel.projectIdentity(for: session)?.name == "old-repo")
        let sections = SessionListGrouping.sections(
            [session], knownCategories: [], needsApproval: { _ in false }, groupByProject: true)
        #expect(Self.layout(sections) == ["project existing: device-chat"])
    }

    @Test func `same-path linked folders group within each device and stay separate across devices`() throws {
        let linked: (String, String) throws -> OpenClawChatSessionEntry = { key, deviceID in
            try JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data("""
            {"key":"\(key)","deviceFolder":{"deviceId":"\(deviceID)","path":"/srv/existing"}}
            """.utf8))
        }
        var recent = try linked("second-a", "device-a")
        recent.updatedAt = 2
        var local = Self.session("ordinary-checkout", at: 1)
        local.spawnedWorkspaceDir = "/srv/existing"

        let sections = try SessionListGrouping.sections(
            [linked("first-a", "device-a"), linked("first-b", "device-b"), recent, local],
            knownCategories: [],
            needsApproval: { _ in false },
            groupByProject: true)

        #expect(Self.layout(sections) == [
            "project /srv/existing: ordinary-checkout",
            "project /srv/existing · device-a: second-a,first-a",
            "project /srv/existing · device-b: first-b",
        ])
        #expect(Set(sections.map(\.id)).count == 3)
    }

    private static func approval(_ preview: String) -> OpenClawChatAttentionRequest {
        OpenClawChatAttentionRequest(
            id: "a",
            kind: .approval,
            sessionKey: "s",
            agentID: "main",
            createdAtMs: 0,
            expiresAtMs: 1,
            preview: preview)
    }

    @Test func `one state line wins: approval, then failure, then subagents`() {
        var session = Self.session("s", at: 1, unread: true, status: "timeout")
        session.lastRunError = "Timed out after 30 min"
        session.hasActiveSubagentRun = true
        #expect(SessionListGrouping.stateLine(session, approval: Self.approval("gh pr merge 1 --squash"))
            == .needsApproval(command: "gh pr merge 1 --squash"))
        #expect(SessionListGrouping.stateLine(session, approval: Self.approval("  ")) == .needsApproval(command: nil))
        #expect(SessionListGrouping.stateLine(session, approval: nil) == .failed(reason: "Timed out after 30 min"))
        session.unread = false
        #expect(SessionListGrouping.stateLine(session, approval: nil) == .subagentsWorking)
        session.hasActiveSubagentRun = false
        session.hasActiveRun = true
        #expect(SessionListGrouping.stateLine(session, approval: nil) == nil)
        #expect(SessionRowActivityMark(session: session) == .working)
    }

    @Test func `a failure reason reads as one line without repeating Failed`() {
        let multiline = "⚠️ claude-opus is rate-limited.\n\nPick another model."
        #expect(SessionListGrouping.failureReason(multiline, status: "failed")
            == "claude-opus is rate-limited. Pick another model.")
        #expect(SessionListGrouping.failureReason("failed", status: "failed") == nil)
        #expect(SessionListGrouping.failureReason("timeout", status: "timeout") == nil)
        #expect(SessionListGrouping.failureReason(" \n ", status: "failed") == nil)
        #expect(SessionListGrouping.failureReason(nil, status: "failed") == nil)
    }

    @MainActor @Test func `the header dot stays only for approvals the Needs you section does not list`() {
        let listed = Self.session("listed", at: 2)
        let sections = SessionListGrouping.sections(
            [listed, Self.session("other", at: 1)],
            knownCategories: [],
            needsApproval: { $0.key == "listed" })
        func request(_ key: String?) -> OpenClawChatAttentionRequest {
            OpenClawChatAttentionRequest(
                id: key ?? "none",
                kind: .approval,
                sessionKey: key,
                agentID: "main",
                createdAtMs: 0,
                expiresAtMs: 1,
                preview: "")
        }
        func dot(_ requests: [OpenClawChatAttentionRequest], _ sections: [SessionListSection]) -> Bool {
            SessionListApprovalIndex().resolve(
                requests, sessions: sections.flatMap(\.sessions), mainSessionKey: "agent:main:main",
                defaultAgentID: "main", routingContract: nil)
                .hasApprovalOutsideNeedsYou(in: sections.first { $0.id == .group(.needsYou) })
        }
        #expect(!dot([request("listed")], sections))
        #expect(dot([request("listed"), request("agent:main:subagent:hidden")], sections))
        #expect(!dot([request(nil)], sections))
        // A scoped list with no Needs you section (Snoozed, Archived, Automations) keeps the dot.
        #expect(dot([request("listed")], sections.filter { $0.id != .group(.needsYou) }))
    }

    @Test func `the Working section and all chat rows use the same run state`() {
        var session = Self.session("r", at: 1, pinned: true, unread: true, running: true, category: "Work")
        #expect(SessionListGrouping.placement(session, needsApproval: false) == .group(.working))
        #expect(SessionRowActivityMark(session: session) == .working)
        session.hasActiveRun = false
        session.hasActiveSubagentRun = true
        #expect(SessionRowActivityMark(session: session) == .working)
        session.hasActiveSubagentRun = false
        #expect(SessionRowActivityMark(session: session) == .unread)
        session.unread = false
        #expect(SessionRowActivityMark(session: session) == .none)
    }

    @Test func `a finger on the list holds moves until it lifts, while new rows still land`() {
        let before = [Self.session("a", at: 2, running: true), Self.session("b", at: 1)]
        let held = CommandSessionsScreen.placements(SessionListGrouping.sections(
            before, knownCategories: [], needsApproval: { _ in false }))
        let after = [Self.session("a", at: 3), Self.session("b", at: 1), Self.session("c", at: 4, running: true)]
        let sections = SessionListGrouping.sections(
            after,
            knownCategories: [],
            needsApproval: { _ in false },
            held: held)
        #expect(Self.layout(sections) == ["working: c,a", "recent: b"])
        let lifted = SessionListGrouping.sections(after, knownCategories: [], needsApproval: { _ in false })
        #expect(Self.layout(lifted) == ["working: c", "recent: a,b"])
    }

    @Test func `a child without its own group sits under its parent, in the parent's group`() {
        let sessions = [
            Self.session("parent", at: 1, category: "Research"),
            Self.session("child", at: 9, parent: "parent"),
            Self.session("own-group", at: 8, category: "Delivery", parent: "parent"),
            Self.session("other", at: 5),
        ]
        let sections = SessionListGrouping.sections(sessions, knownCategories: [], needsApproval: { _ in false })
        #expect(Self.layout(sections) == [
            "#Delivery: own-group",
            "#Research: parent,>child",
            "recent: other",
        ])
    }

    @MainActor @Test func `a child that needs you or is working brings its family along`() {
        let sessions = [
            Self.session("waiting-parent", at: 1),
            Self.session("approval-child", at: 2, parent: "waiting-parent"),
            Self.session("busy-parent", at: 3, category: "Work"),
            Self.session("busy-child", at: 4, running: true, parent: "busy-parent"),
        ]
        let sections = SessionListGrouping.sections(
            sessions,
            knownCategories: ["Work"],
            needsApproval: { $0.key == "approval-child" })
        #expect(Self.layout(sections) == [
            "needsYou: waiting-parent,>approval-child",
            "working: busy-parent,>busy-child",
            "#Work: ",
        ])
        let request = OpenClawChatAttentionRequest(
            id: "a",
            kind: .approval,
            sessionKey: "approval-child",
            agentID: "main",
            createdAtMs: 0,
            expiresAtMs: 1,
            preview: "")
        let approvals = SessionListApprovalIndex().resolve(
            [request], sessions: sessions, mainSessionKey: "agent:main:main",
            defaultAgentID: "main", routingContract: nil)
        #expect(!approvals.hasApprovalOutsideNeedsYou(in: sections.first { $0.id == .group(.needsYou) }))
    }

    @Test func `children of Home stay top level on the Sessions page`() {
        let sessions = [
            Self.session("agent:main:main", at: 1),
            Self.session("agent:main:dashboard:a", at: 2, parent: "agent:main:main"),
        ]
        let sections = SessionListGrouping.sections(
            sessions,
            knownCategories: [],
            needsApproval: { _ in false },
            homeKeys: ["agent:main:main"])
        #expect(Self.layout(sections) == ["recent: agent:main:dashboard:a,agent:main:main"])
    }

    @Test func `a held family keeps its place while a finger is on the list`() {
        let before = [Self.session("p", at: 1), Self.session("c", at: 2, parent: "p")]
        let held = CommandSessionsScreen.placements(SessionListGrouping.sections(
            before, knownCategories: [], needsApproval: { _ in false }))
        #expect(held == ["p": .group(.recent)])
        let after = [Self.session("p", at: 1), Self.session("c", at: 3, running: true, parent: "p")]
        let sections = SessionListGrouping.sections(
            after, knownCategories: [], needsApproval: { _ in false }, held: held)
        #expect(Self.layout(sections) == ["recent: p,>c"])
    }
}
