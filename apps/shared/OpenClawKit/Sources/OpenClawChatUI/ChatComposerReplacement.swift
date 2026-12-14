import Foundation

/// When the chat can't take a message, the composer leaves and one status strip line takes its place
/// (ui/src/pages/chat/chat-pane-session-creation.ts, chat-worktree-restore-notice.tsx): one sentence and the one
/// action that resolves it. It gives way only to the connection.
struct ChatComposerReplacement {
    static let stripID = "composer-replacement"

    /// Whether the composer gives its place to the line: an archived chat, or a workspace that isn't ready.
    static func replacesComposer(_ row: OpenClawChatSessionEntry?) -> Bool {
        guard let row else { return false }
        if row.isArchived { return true }
        guard let state = row.worktreeState else { return false }
        return state != "ready"
    }

    /// `canUnarchive` is whether this person may unarchive the chat; `canRestore` is whether they can restore
    /// the workspace, nil while it is unknown.
    @MainActor
    static func status(
        row: OpenClawChatSessionEntry?,
        phase: ChatWorktreeRestorePhase,
        canUnarchive: Bool,
        canRestore: Bool?,
        fresh: Bool,
        unarchive: @escaping @MainActor @Sendable () async -> Void,
        restore: @escaping @MainActor @Sendable () async -> Void) -> OpenClawChatStatus?
    {
        guard let row, self.replacesComposer(row) else { return nil }
        func status(
            _ text: String,
            tone: OpenClawChatStatus.Tone,
            systemImage: String? = nil,
            action: OpenClawChatStatus.Action? = nil) -> OpenClawChatStatus
        {
            OpenClawChatStatus(
                id: self.stripID,
                priority: OpenClawChatStatusPriority.composerReplacement,
                text: text,
                tone: tone,
                systemImage: systemImage,
                action: action,
                scope: .app)
        }
        // The button says what to do, so the sentence only states the fact.
        if row.isArchived {
            return status(
                String(localized: "This session is archived"),
                tone: .info,
                systemImage: "archivebox",
                action: canUnarchive
                    ? OpenClawChatStatus.Action(title: String(localized: "Unarchive"), perform: unarchive)
                    : nil)
        }
        if phase == .restoring(sessionKey: row.key) {
            return status(String(localized: "Restoring workspace…"), tone: .progress)
        }
        if phase == .failed(sessionKey: row.key), canRestore == true {
            return status(
                String(localized: "Workspace not restored"),
                tone: .error,
                systemImage: "exclamationmark.circle",
                action: OpenClawChatStatus.Action(title: String(localized: "Try again"), perform: restore))
        }
        // Unavailable can't be restored automatically, and only the creator or an administrator can restore.
        if row.worktreeState == "unavailable" || canRestore == false {
            return status(
                String(localized: "Workspace removed · Ask an admin"),
                tone: .info,
                systemImage: "folder.badge.minus")
        }
        let restoreTitle = fresh ? String(localized: "Restore fresh checkout") : String(localized: "Restore")
        return status(
            String(localized: "Workspace removed"),
            tone: .info,
            systemImage: "folder.badge.minus",
            action: canRestore == true ? OpenClawChatStatus.Action(title: restoreTitle, perform: restore) : nil)
    }
}
