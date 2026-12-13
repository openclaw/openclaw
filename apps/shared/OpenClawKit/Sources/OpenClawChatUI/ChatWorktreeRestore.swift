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
    private let creatorOwnsRow: Bool

    public init?(_ row: OpenClawChatSessionEntry) {
        guard row.worktreeState == "removed-snapshot" || row.worktreeState == "removed-fresh",
              let id = row.worktree?.id?.trimmedNonEmpty
        else { return nil }
        self.worktreeID = id
        self.sessionKey = row.key
        self.fresh = row.worktreeState == "removed-fresh"
        self.creatorOwnsRow = row.sharingRole == .owner
    }

    /// The Gateway restores for an administrator or the conversation's creator only.
    public func allows(scopes: Set<String>) -> Bool {
        scopes.contains("operator.admin") || self.creatorOwnsRow
    }

    public static let method = "worktrees.restore"
    public var request: OpenClawChatGatewayRequest {
        OpenClawChatGatewayRequest(
            method: Self.method,
            params: ["id": AnyCodable(self.worktreeID), "sessionKey": AnyCodable(self.sessionKey)],
            timeoutMs: 310_000)
    }
}

/// Acquire the restore on the connection that advertised it. A changed route cannot receive the old tap.
public protocol OpenClawWorktreeRestoreTransport: OpenClawChatTransport {
    func prepareWorktreeRestore(_ target: OpenClawWorktreeRestoreTarget) async -> OpenClawWorktreeRestoreAction?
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
            chatUILogger.error("worktree restore failed: \(error.localizedDescription, privacy: .public)")
            self.worktreeRestorePhase = .failed(sessionKey: action.target.sessionKey)
        }
    }
}

#if os(iOS)
/// Feeds an archived chat or a removed workspace into the chat's status strip, which stands in the composer's
/// place while it lasts.
/// The restore is prepared on the current connection, so the line offers it only to someone who can restore.
struct ChatComposerReplacementStrip: ViewModifier {
    private struct Preparation: Equatable {
        let target: OpenClawWorktreeRestoreTarget?
        let connected: Bool
    }

    let viewModel: OpenClawChatViewModel
    @State private var prepared: (target: OpenClawWorktreeRestoreTarget, action: OpenClawWorktreeRestoreAction?)?

    func body(content: Content) -> some View {
        let row = self.viewModel.activeSessionEntry()
        let target = row.flatMap(OpenClawWorktreeRestoreTarget.init)
        let preparedHere = self.prepared.flatMap { $0.target == target ? $0 : nil }
        let action = preparedHere?.action
        let canRestore: Bool? = target == nil ? false : preparedHere.map { $0.action != nil }
        let status = ChatComposerReplacement.status(
            row: row,
            phase: self.viewModel.worktreeRestorePhase,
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
            .task(id: Preparation(target: target, connected: self.viewModel.healthOK)) {
                guard let target else { return }
                let transport = self.viewModel.transport as? any OpenClawWorktreeRestoreTransport
                let action = await transport?.prepareWorktreeRestore(target)
                guard !Task.isCancelled else { return }
                self.prepared = (target, action)
            }
            .onChange(of: status, initial: true) { _, status in
                if let status { strip.post(status) } else { strip.clear(ChatComposerReplacement.stripID) }
            }
    }
}
#endif
