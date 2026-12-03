import Foundation

/// Where pulling up past the end of a chat goes, chosen in Settings > Chat.
/// Sessions is the default and the fallback whenever the saved choice has nothing to open.
enum ChatEndPullShortcut: String, CaseIterable, Identifiable {
    case sessions
    case mainChat
    case chatInfo
    case newChat

    static let storageKey = "openclaw.chat.endPullShortcut"
    /// Set once the preview in Settings > Chat is closed, or once the swipe has opened something:
    /// by then the person knows the gesture. Resetting onboarding clears it.
    static let previewDismissedKey = "openclaw.chat.endPullPreviewDismissed"
    /// Off until the person turns it on in Settings > Chat; while off, the pull does nothing.
    static let enabledKey = "openclaw.chat.endPullEnabled"

    var id: String {
        self.rawValue
    }

    var title: String {
        switch self {
        case .sessions: String(localized: "Sessions")
        case .mainChat: String(localized: "Main chat")
        case .chatInfo: String(localized: "Chat info")
        case .newChat: String(localized: "New chat")
        }
    }

    var systemImage: String {
        switch self {
        case .sessions: RootTabs.SidebarDestination.sessions.systemImage
        case .mainChat: "house"
        case .chatInfo: "info"
        case .newChat: "plus.bubble"
        }
    }

    static func dismissPreview(defaults: UserDefaults = .standard) {
        defaults.set(true, forKey: self.previewDismissedKey)
    }

    static func isPreviewDismissed(defaults: UserDefaults = .standard) -> Bool {
        defaults.bool(forKey: self.previewDismissedKey)
    }

    static func resetPreview(defaults: UserDefaults = .standard) {
        defaults.removeObject(forKey: self.previewDismissedKey)
    }

    /// The saved value as Settings shows it. An unknown value reads as Sessions; that includes
    /// "switchAgent" and "switchConnection", which earlier builds offered.
    static func resolved(stored: String) -> Self {
        Self(rawValue: stored) ?? .sessions
    }

    /// The destination in one chat. A choice with nothing to open from here goes to Sessions:
    /// Main chat from the main chat, Chat info from a new chat that has no page yet, and New chat
    /// from a new chat or while session actions are unavailable.
    static func destination(stored: String, isMainChat: Bool, hasInfoPage: Bool, canStartNewChat: Bool) -> Self {
        switch self.resolved(stored: stored) {
        case .mainChat where isMainChat: .sessions
        case .chatInfo where !hasInfoPage: .sessions
        case .newChat where !canStartNewChat: .sessions
        case let shortcut: shortcut
        }
    }
}
