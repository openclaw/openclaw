import Foundation
import OpenClawKit
import OpenClawProtocol
import SwiftUI

/// A conversation whose workspace was removed and can be restored, from its session row
/// (ui/src/pages/chat/components/chat-worktree-restore-notice.tsx). The session projection owns readiness.
public struct OpenClawWorktreeRestoreTarget: Equatable, Sendable {
    public let worktreeID: String
    public let sessionKey: String
    /// No saved workspace is left; restoring makes a fresh checkout.
    public let fresh: Bool
    private let managesRow: Bool

    public init?(_ row: OpenClawChatSessionEntry) {
        guard row.worktreeState == "removed-snapshot" || row.worktreeState == "removed-fresh",
              let id = row.worktree?.id?.trimmedNonEmpty
        else { return nil }
        self.worktreeID = id
        self.sessionKey = row.key
        self.fresh = row.worktreeState == "removed-fresh"
        self.managesRow = OpenClawComposerReplacementAccess.managesRow(row)
    }

    /// The Gateway restores for an administrator, or for the conversation's creator with a write grant.
    public func allows(scopes: Set<String>) -> Bool {
        OpenClawComposerReplacementAccess.allows(scopes: scopes, managesRow: self.managesRow)
    }

    public static let method = "worktrees.restore"
    public var request: OpenClawChatGatewayRequest {
        OpenClawChatGatewayRequest(
            method: Self.method,
            params: ["id": AnyCodable(self.worktreeID), "sessionKey": AnyCodable(self.sessionKey)],
            timeoutMs: 310_000)
    }
}

/// What the line standing in the composer's place may offer on the current connection: the Gateway refuses
/// an unarchive or a restore from anyone who doesn't manage the conversation, so the line doesn't offer one.
public struct OpenClawComposerReplacementAccess: Sendable {
    public let canUnarchive: Bool
    public let restore: OpenClawWorktreeRestoreAction?

    public init(canUnarchive: Bool, restore: OpenClawWorktreeRestoreAction?) {
        self.canUnarchive = canUnarchive
        self.restore = restore
    }

    /// The conversation's creator or one of its admins (ui/src/lib/session-method-access.ts).
    static func managesRow(_ row: OpenClawChatSessionEntry) -> Bool {
        row.sharingRole == .owner || row.sharingRole == .admin
    }

    /// An operator administrator, or someone who manages the row and holds a write grant.
    static func allows(scopes: Set<String>, managesRow: Bool) -> Bool {
        scopes.contains("operator.admin") ||
            (managesRow && (scopes.contains("operator.write") || scopes.contains("operator.sessions.write")))
    }

    /// Unarchiving is a session patch the Gateway reserves to the same people.
    public static func allowsUnarchive(_ row: OpenClawChatSessionEntry, scopes: Set<String>) -> Bool {
        self.allows(scopes: scopes, managesRow: self.managesRow(row))
    }
}

/// Acquire the line's actions on the connection that advertised them. A changed route cannot receive the old tap.
public protocol OpenClawWorktreeRestoreTransport: OpenClawChatTransport {
    func prepareComposerReplacement(_ row: OpenClawChatSessionEntry) async -> OpenClawComposerReplacementAccess
}

public struct OpenClawWorktreeRestoreAction: Sendable {
    public let target: OpenClawWorktreeRestoreTarget
    public let send: @Sendable () async throws -> Data

    public init(target: OpenClawWorktreeRestoreTarget, send: @escaping @Sendable () async throws -> Data) {
        self.target = target
        self.send = send
    }
}

/// Where the chat is with restoring its workspace. The row's `worktreeState` says whether the workspace is
/// back; this only remembers the tap and its outcome.
enum ChatWorktreeRestorePhase: Equatable {
    case idle
    case restoring(sessionKey: String)
    case failed(sessionKey: String)
}

extension OpenClawChatViewModel {
    /// Sends the prepared restore. On success the session row reports the workspace back and the line leaves;
    /// on failure the line offers the restore again.
    func restoreWorktree(_ action: OpenClawWorktreeRestoreAction) async {
        let restoring = ChatWorktreeRestorePhase.restoring(sessionKey: action.target.sessionKey)
        guard self.healthOK, self.worktreeRestorePhase != restoring else { return }
        self.worktreeRestorePhase = restoring
        do {
            _ = try await action.send()
            self.worktreeRestorePhase = .idle
            self.refreshSessions()
        } catch {
            chatUILogger.error("worktree restore failed")
            self.worktreeRestorePhase = .failed(sessionKey: action.target.sessionKey)
        }
    }
}

#if os(iOS)
/// Feeds an archived chat or a removed workspace into the chat's status strip, which stands in the composer's
/// place while it lasts.
/// The restore is prepared on the current connection, so the line offers it only to someone who can restore.
struct ChatComposerReplacementStrip: ViewModifier {
    /// What the line's actions depend on: the chat, whether it is archived, its workspace, and the connection.
    private struct Preparation: Equatable {
        let sessionKey: String?
        let archived: Bool
        let target: OpenClawWorktreeRestoreTarget?
        let connected: Bool
    }

    private struct Prepared {
        let id = UUID()
        let preparation: Preparation
        let access: OpenClawComposerReplacementAccess
    }

    /// The line shows the same text before and after a reconnect, so its actions are republished whenever
    /// they are prepared again.
    private struct Publication: Equatable {
        let status: OpenClawChatStatus?
        let preparedID: UUID?
    }

    let viewModel: OpenClawChatViewModel
    @State private var prepared: Prepared?

    func body(content: Content) -> some View {
        let row = self.viewModel.activeSessionEntry()
        let target = row.flatMap(OpenClawWorktreeRestoreTarget.init)
        let preparation = Preparation(
            sessionKey: row?.key,
            archived: row?.isArchived == true,
            target: target,
            connected: self.viewModel.healthOK)
        let preparedHere = self.prepared.flatMap { $0.preparation == preparation ? $0 : nil }
        let action = preparedHere?.access.restore
        let canRestore: Bool? = target == nil ? false : preparedHere.map { $0.access.restore != nil }
        let status = ChatComposerReplacement.status(
            row: row,
            phase: self.viewModel.worktreeRestorePhase,
            canUnarchive: preparedHere?.access.canUnarchive == true,
            canRestore: canRestore,
            fresh: target?.fresh == true,
            unarchive: { [viewModel = self.viewModel] in
                if let row { viewModel.setSessionArchived(row, archived: false) }
            },
            restore: { [viewModel = self.viewModel] in
                if let action { await viewModel.restoreWorktree(action) }
            })
        let strip = self.viewModel.statusStrip
        return content
            .task(id: preparation) {
                guard let row, ChatComposerReplacement.replacesComposer(row) else { return }
                let transport = self.viewModel.transport as? any OpenClawWorktreeRestoreTransport
                let access = await transport?.prepareComposerReplacement(row)
                    ?? OpenClawComposerReplacementAccess(canUnarchive: false, restore: nil)
                guard !Task.isCancelled else { return }
                self.prepared = Prepared(preparation: preparation, access: access)
            }
            .onChange(of: Publication(status: status, preparedID: preparedHere?.id), initial: true) { _, publication in
                if let status = publication.status {
                    strip.post(status)
                } else {
                    strip.clear(ChatComposerReplacement.stripID)
                }
            }
    }
}
#endif
