import Foundation

/// When the chat can't take a message, the composer leaves and one status strip line takes its place
/// (ui/src/pages/chat/chat-pane-session-creation.ts): one sentence and any action that resolves it. It gives way
/// only to the connection.
struct ChatComposerReplacement {
    static let stripID = "composer-replacement"

    /// Whether the composer gives its place to the line: an archived chat, or a workspace that can't be restored.
    /// Sending a message restores any other removed workspace.
    static func replacesComposer(_ row: OpenClawChatSessionEntry?) -> Bool {
        guard let row else { return false }
        if row.isArchived { return true }
        return row.worktreeState == "unavailable"
    }

    /// `canUnarchive` is whether this person may unarchive the chat.
    @MainActor
    static func status(
        row: OpenClawChatSessionEntry?,
        canUnarchive: Bool,
        unarchive: @escaping @MainActor @Sendable () async -> Void) -> OpenClawChatStatus?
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
        return status(
            String(localized: "Workspace removed · Ask an admin"),
            tone: .info,
            systemImage: "folder.badge.minus")
    }
}
