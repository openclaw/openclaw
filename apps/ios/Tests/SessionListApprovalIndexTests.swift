import OpenClawChatUI
import XCTest
@testable import OpenClaw

@MainActor
final class SessionListApprovalIndexTests: XCTestCase {
    func testHeaderCoverageReusesFirstMatchesWithoutDroppingLaterRequests() {
        let row = OpenClawChatSessionEntry(key: "notes", updatedAt: 1, label: "Notes")
        let noKey = Self.headerRequest("unscoped", key: nil)
        let first = Self.headerRequest("first", key: "agent:research:notes")
        let later = Self.headerRequest("later", key: "notes")
        let otherAgent = Self.headerRequest("other-agent", key: "agent:main:notes", agent: "main")
        let index = SessionListApprovalIndex()
        let covered = [noKey, first, later]
        let section = SessionListGrouping.sections([row], knownCategories: [], needsApproval: { _ in true }).first

        func resolve(_ requests: [OpenClawChatAttentionRequest], agent: String)
            -> SessionListApprovalIndex.Snapshot
        {
            index.resolve(
                requests, sessions: [row], mainSessionKey: "agent:main:main",
                defaultAgentID: agent, routingContract: nil)
        }

        let snapshot = resolve(covered, agent: "research")
        XCTAssertEqual(snapshot[row]?.id, first.id)
        XCTAssertFalse(snapshot.hasApprovalOutsideNeedsYou(in: section))
        XCTAssertFalse(resolve(covered, agent: "research").hasApprovalOutsideNeedsYou(in: section))
        XCTAssertTrue(resolve(covered + [otherAgent], agent: "research").hasApprovalOutsideNeedsYou(in: section))
        XCTAssertTrue(resolve(covered, agent: "main").hasApprovalOutsideNeedsYou(in: section))
        XCTAssertFalse(snapshot.hasApprovalOutsideNeedsYou(in: section), "An old snapshot must keep its own inputs")
        XCTAssertTrue(snapshot.hasApprovalOutsideNeedsYou(in: nil), "A filtered section covers nothing")
        XCTAssertFalse(snapshot.hasApprovalOutsideNeedsYou(in: section), "A section change must invalidate coverage")
        XCTAssertFalse(resolve([noKey], agent: "research").hasApprovalOutsideNeedsYou(in: nil))
    }

    func testHeaderCoverageUsesActualSectionIncludingCollapsedDescendants() throws {
        let root = OpenClawChatSessionEntry(key: "parent", updatedAt: 1, label: "Parent")
        var child = OpenClawChatSessionEntry(key: "child", updatedAt: 2, label: "Child")
        child.parentSessionKey = root.key
        let sessions = [root, child]
        let request = Self.headerRequest("child-request", key: "agent:research:child")
        let snapshot = SessionListApprovalIndex().resolve(
            [request], sessions: sessions, mainSessionKey: "agent:main:main",
            defaultAgentID: "research", routingContract: nil)
        XCTAssertEqual(snapshot[child]?.id, request.id)

        let before = SessionListGrouping.sections(sessions, knownCategories: [], needsApproval: { _ in false })
        let held = CommandSessionsScreen.placements(before)
        let during = SessionListGrouping.sections(
            sessions, knownCategories: [], needsApproval: { snapshot[$0] != nil }, held: held)
        let whileHeld = during.first { $0.id == .group(.needsYou) }
        XCTAssertNil(whileHeld)
        XCTAssertTrue(snapshot.hasApprovalOutsideNeedsYou(in: whileHeld))

        let after = SessionListGrouping.sections(
            sessions, knownCategories: [], needsApproval: { snapshot[$0] != nil })
        let needsYou = try XCTUnwrap(after.first { $0.id == .group(.needsYou) })
        let collapsed = SessionFamilyRows.rows(needsYou.nodes, collapsed: [root.key])
        XCTAssertEqual(collapsed.map(\.id), [root.key], "The child need not be among the rendered rows")
        XCTAssertFalse(snapshot.hasApprovalOutsideNeedsYou(in: needsYou))
    }

    private static func headerRequest(_ id: String, key: String?, agent: String = "research")
        -> OpenClawChatAttentionRequest
    {
        OpenClawChatAttentionRequest(
            id: id, kind: .approval, sessionKey: key, agentID: agent,
            createdAtMs: 0, expiresAtMs: 1, preview: id)
    }

    func testHeaderCoverageFollowsMainAliasAndTargetAgentChanges() {
        var row = OpenClawChatSessionEntry(key: "main", updatedAt: 1, label: "Home")
        let requests = [
            Self.headerRequest("home", key: "agent:research:home"),
            Self.headerRequest("alias", key: "main"),
        ]
        let index = SessionListApprovalIndex()
        func resolve(_ main: String) -> SessionListApprovalIndex.Snapshot {
            index.resolve(
                requests,
                sessions: [row],
                mainSessionKey: main,
                defaultAgentID: "research",
                routingContract: nil)
        }
        func uncovered(_ snapshot: SessionListApprovalIndex.Snapshot) -> Bool {
            let section = SessionListGrouping.sections(
                [row], knownCategories: [], needsApproval: { snapshot[$0] != nil }).first
            return snapshot.hasApprovalOutsideNeedsYou(in: section)
        }
        let initial = resolve("agent:research:home")
        XCTAssertFalse(uncovered(initial))
        XCTAssertTrue(uncovered(resolve("agent:research:elsewhere")))
        XCTAssertFalse(uncovered(initial))
        row.agentId = "other"
        XCTAssertTrue(uncovered(resolve("agent:research:home")))
        row.agentId = "research"
        XCTAssertFalse(uncovered(resolve("agent:research:home")))
        let empty = index.resolve(
            [],
            sessions: [row],
            mainSessionKey: "agent:research:home",
            defaultAgentID: "research",
            routingContract: nil)
        XCTAssertFalse(empty.hasApprovalOutsideNeedsYou(in: nil))
        XCTAssertNil(empty[row])
        XCTAssertTrue(uncovered(resolve("agent:research:elsewhere")))
    }

    func testApprovalIndexFollowsSelectedAgent() {
        let row = OpenClawChatSessionEntry(key: "notes", updatedAt: 1, label: "Notes")
        let request = OpenClawChatAttentionRequest(
            id: "review",
            kind: .approval,
            sessionKey: "agent:research:notes",
            agentID: "research",
            createdAtMs: 0,
            expiresAtMs: 1,
            preview: "Review notes")
        let index = SessionListApprovalIndex()
        func match(_ agent: String) -> OpenClawChatAttentionRequest? {
            index.resolve(
                [request],
                sessions: [row],
                mainSessionKey: "agent:main:main",
                defaultAgentID: agent,
                routingContract: nil)[row]
        }
        XCTAssertEqual(match("research")?.id, request.id)
        XCTAssertNil(match("main"))
        XCTAssertEqual(match("research")?.id, request.id)
    }
}
