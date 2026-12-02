import Foundation

/// Where pulling up past the end of a chat goes, chosen in Settings > Chat.
/// Sessions is the default and the fallback whenever the saved choice has nothing to open.
enum ChatEndPullShortcut: String, CaseIterable, Identifiable {
    // Places to go first, switching last, so hiding the switch option leaves no gap.
    case sessions
    case mainChat
    case chatInfo
    case switchConnection

    static let storageKey = "openclaw.chat.endPullShortcut"
    /// Off until the person turns it on in Settings > Chat; while off, the pull does nothing.
    static let enabledKey = "openclaw.chat.endPullEnabled"

    var id: String {
        self.rawValue
    }

    var title: String {
        switch self {
        case .sessions: String(localized: "Sessions")
        case .mainChat: String(localized: "Main chat")
        case .switchConnection: String(localized: "Switch connection")
        case .chatInfo: String(localized: "Chat info")
        }
    }

    var systemImage: String {
        switch self {
        case .sessions: RootTabs.SidebarDestination.sessions.systemImage
        case .mainChat: "house"
        case .switchConnection: "antenna.radiowaves.left.and.right"
        case .chatInfo: "info"
        }
    }

    /// Sessions, Main chat and Chat info take the chat's place in the same column; Switch connection opens a sheet.
    var opensInPlace: Bool {
        switch self {
        case .sessions, .mainChat, .chatInfo: true
        case .switchConnection: false
        }
    }

    /// What can be chosen right now. Switching needs a second saved connection.
    static func choices(connectionCount: Int) -> [Self] {
        allCases.filter { $0.isAvailable(connectionCount: connectionCount) }
    }

    func isAvailable(connectionCount: Int) -> Bool {
        switch self {
        case .switchConnection: connectionCount > 1
        case .sessions, .mainChat, .chatInfo: true
        }
    }

    /// The saved value as Settings shows it. An unknown or no longer available choice reads as Sessions;
    /// that includes "switchAgent", which earlier builds offered. The saved value itself stays, so
    /// Switch connection comes back when a second connection does.
    static func resolved(stored: String, connectionCount: Int) -> Self {
        guard let saved = Self(rawValue: stored), saved.isAvailable(connectionCount: connectionCount)
        else { return .sessions }
        return saved
    }

    /// The destination in one chat. A choice with nothing to open from here goes to Sessions:
    /// Main chat from the main chat, and Chat info from a new chat that has no page yet.
    static func destination(
        stored: String,
        connectionCount: Int,
        isMainChat: Bool,
        hasInfoPage: Bool) -> Self
    {
        switch self.resolved(stored: stored, connectionCount: connectionCount) {
        case .mainChat where isMainChat: .sessions
        case .chatInfo where !hasInfoPage: .sessions
        case let shortcut: shortcut
        }
    }
}
