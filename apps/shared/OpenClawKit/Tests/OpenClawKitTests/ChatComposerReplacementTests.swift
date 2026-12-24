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
        canUnarchive: Bool = true) -> OpenClawChatStatus?
    {
        ChatComposerReplacement.status(
            row: row,
            canUnarchive: canUnarchive,
            unarchive: {})
    }

    @Test func `a ready, unknown or restorable workspace keeps the composer`() throws {
        #expect(try !ChatComposerReplacement.replacesComposer(self.row("ready")))
        #expect(try !ChatComposerReplacement.replacesComposer(self.row(nil)))
        #expect(try self.status(self.row("ready")) == nil)
        #expect(try !ChatComposerReplacement.replacesComposer(self.row("removed-snapshot")))
        #expect(try !ChatComposerReplacement.replacesComposer(self.row("removed-fresh")))
        #expect(try self.status(self.row("removed-snapshot")) == nil)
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

    @Test func `an unavailable workspace is told to ask an admin`() throws {
        let unavailable = try #require(try self.status(self.row("unavailable")))
        #expect(unavailable.text == "Workspace removed · Ask an admin")
        #expect(unavailable.action == nil)
        #expect(unavailable.priority > OpenClawChatStatusPriority.reconnecting - 10)
        #expect(unavailable.priority < OpenClawChatStatusPriority.reconnecting)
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
