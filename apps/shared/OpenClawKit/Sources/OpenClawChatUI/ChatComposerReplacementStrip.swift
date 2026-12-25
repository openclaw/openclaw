import Foundation
import SwiftUI

/// What the line standing in the composer's place may offer on the current connection: the Gateway refuses
/// an unarchive from anyone who doesn't manage the conversation, so the line doesn't offer it.
public struct OpenClawComposerReplacementAccess: Sendable {
    public let canUnarchive: Bool

    public init(canUnarchive: Bool) {
        self.canUnarchive = canUnarchive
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

/// Reads what the line may offer from the connection that carries the action.
public protocol OpenClawComposerReplacementTransport: OpenClawChatTransport {
    func prepareComposerReplacement(_ row: OpenClawChatSessionEntry) async -> OpenClawComposerReplacementAccess
}

#if os(iOS)
/// Feeds an archived chat or an unavailable workspace into the chat's status strip, which stands in the
/// composer's place while it lasts.
struct ChatComposerReplacementStrip: ViewModifier {
    /// What the line's actions depend on: the chat, whether it is archived, and the connection.
    private struct Preparation: Equatable {
        let sessionKey: String?
        let archived: Bool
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
        let preparation = Preparation(
            sessionKey: row?.key,
            archived: row?.isArchived == true,
            connected: self.viewModel.healthOK)
        let preparedHere = self.prepared.flatMap { $0.preparation == preparation ? $0 : nil }
        let status = ChatComposerReplacement.status(
            row: row,
            canUnarchive: preparedHere?.access.canUnarchive == true,
            unarchive: { [viewModel = self.viewModel] in
                if let row { viewModel.setSessionArchived(row, archived: false) }
            })
        let strip = self.viewModel.statusStrip
        return content
            .task(id: preparation) {
                guard let row, ChatComposerReplacement.replacesComposer(row) else { return }
                let transport = self.viewModel.transport as? any OpenClawComposerReplacementTransport
                let access = await transport?.prepareComposerReplacement(row)
                    ?? OpenClawComposerReplacementAccess(canUnarchive: false)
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
