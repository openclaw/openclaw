import Foundation
import Testing
@testable import OpenClawChatUI

@MainActor
struct ChatComposerReplacementTests {
    private func row(
        _ state: String?,
        role: String = "owner",
        worktreeID: String? = "wt-1",
        archived: Bool = false) throws -> OpenClawChatSessionEntry
    {
        var fields = [#""key":"agent:main:a""#, #""sharingRole":"\#(role)""#, #""archived":\#(archived)"#]
        if let state { fields.append(#""worktreeState":"\#(state)""#) }
        if let worktreeID { fields.append(#""worktree":{"id":"\#(worktreeID)","branch":"fix"}"#) }
        return try JSONDecoder().decode(
            OpenClawChatSessionEntry.self,
            from: Data("{\(fields.joined(separator: ","))}".utf8))
    }

    private func status(
        _ row: OpenClawChatSessionEntry,
        phase: ChatWorktreeRestorePhase = .idle,
        canUnarchive: Bool = true,
        canRestore: Bool? = true) -> OpenClawChatStatus?
    {
        ChatComposerReplacement.status(
            row: row,
            phase: phase,
            canUnarchive: canUnarchive,
            canRestore: canRestore,
            fresh: row.worktreeState == "removed-fresh",
            unarchive: {},
            restore: {})
    }

    @Test func `a ready or unknown workspace keeps the composer`() throws {
        #expect(try !ChatComposerReplacement.replacesComposer(self.row("ready")))
        #expect(try !ChatComposerReplacement.replacesComposer(self.row(nil)))
        #expect(try self.status(self.row("ready")) == nil)
        #expect(try ChatComposerReplacement.replacesComposer(self.row("removed-snapshot")))
        #expect(try ChatComposerReplacement.replacesComposer(self.row("unavailable")))
    }

    @Test func `an archived chat offers Unarchive in the composer's place, before its workspace`() throws {
        let row = try self.row("removed-snapshot", archived: true)
        #expect(ChatComposerReplacement.replacesComposer(row))
        let status = try #require(self.status(row))
        #expect(status.text == "This session is archived")
        #expect(status.action?.title == "Unarchive")
        #expect(status.systemImage == "archivebox")
        #expect(try ChatComposerReplacement.replacesComposer(self.row(nil, archived: true)))
        let member = try #require(try self.status(self.row(nil, role: "member", archived: true), canUnarchive: false))
        #expect(member.text == "This session is archived")
        #expect(member.action == nil)
    }

    @Test func `a removed workspace offers Restore in the composer's place`() throws {
        let status = try #require(try self.status(self.row("removed-snapshot")))
        #expect(status.text == "Workspace removed")
        #expect(status.action?.title == "Restore")
        #expect(status.priority > OpenClawChatStatusPriority.reconnecting - 10)
        #expect(status.priority < OpenClawChatStatusPriority.reconnecting)
        let fresh = try #require(try self.status(self.row("removed-fresh")))
        #expect(fresh.action?.title == "Restore fresh checkout")
    }

    @Test func `restoring is a spinner and a failure offers it again`() throws {
        let row = try self.row("removed-snapshot")
        let restoring = try #require(self.status(row, phase: .restoring(sessionKey: row.key)))
        #expect(restoring.text == "Restoring workspace…")
        #expect(restoring.tone == .progress)
        #expect(restoring.action == nil)
        let failed = try #require(self.status(row, phase: .failed(sessionKey: row.key)))
        #expect(failed.text == "Workspace not restored")
        #expect(failed.action?.title == "Try again")
        let otherChat = try #require(self.status(row, phase: .failed(sessionKey: "agent:main:b")))
        #expect(otherChat.text == "Workspace removed")
    }

    @Test func `someone who can't restore, or an unavailable workspace, is told to ask an admin`() throws {
        let member = try #require(try self.status(self.row("removed-snapshot", role: "member"), canRestore: false))
        #expect(member.text == "Workspace removed · Ask an admin")
        #expect(member.action == nil)
        let unavailable = try #require(try self.status(self.row("unavailable")))
        #expect(unavailable.text == "Workspace removed · Ask an admin")
        let unknown = try #require(try self.status(self.row("removed-snapshot"), canRestore: nil))
        #expect(unknown.text == "Workspace removed")
        #expect(unknown.action == nil)
    }

    @Test func `only a removed workspace with an id is a restore target, owned by its creator or an admin`() throws {
        let owner = try #require(OpenClawWorktreeRestoreTarget(self.row("removed-snapshot")))
        #expect(owner.allows(scopes: ["operator.write"]))
        #expect(owner.request.method == "worktrees.restore")
        #expect(owner.request.params["id"]?.value as? String == "wt-1")
        #expect(owner.request.params["sessionKey"]?.value as? String == "agent:main:a")
        #expect(owner.allows(scopes: ["operator.sessions.write"]))
        #expect(!owner.allows(scopes: ["operator.sessions.read"]))
        let admin = try #require(OpenClawWorktreeRestoreTarget(self.row("removed-snapshot", role: "admin")))
        #expect(admin.allows(scopes: ["operator.sessions.write"]))
        let member = try #require(OpenClawWorktreeRestoreTarget(self.row("removed-fresh", role: "member")))
        #expect(member.fresh)
        #expect(!member.allows(scopes: ["operator.write"]))
        #expect(member.allows(scopes: ["operator.admin"]))
        #expect(try OpenClawWorktreeRestoreTarget(self.row("unavailable")) == nil)
        #expect(try OpenClawWorktreeRestoreTarget(self.row("removed-snapshot", worktreeID: nil)) == nil)
    }

    @Test func `only the creator or an admin with a write grant may unarchive`() throws {
        let owner = try self.row(nil, archived: true)
        #expect(OpenClawComposerReplacementAccess.allowsUnarchive(owner, scopes: ["operator.write"]))
        #expect(OpenClawComposerReplacementAccess.allowsUnarchive(owner, scopes: ["operator.sessions.write"]))
        #expect(!OpenClawComposerReplacementAccess.allowsUnarchive(owner, scopes: ["operator.sessions.read"]))
        let member = try self.row(nil, role: "member", archived: true)
        #expect(!OpenClawComposerReplacementAccess.allowsUnarchive(member, scopes: ["operator.write"]))
        #expect(OpenClawComposerReplacementAccess.allowsUnarchive(member, scopes: ["operator.admin"]))
    }
}
