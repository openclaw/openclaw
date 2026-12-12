import Foundation
import OpenClawKit

/// One conversation the share sheet can send to.
struct ShareDestinationChoice: Equatable {
    let sessionKey: String
    let title: String
}

/// How the sheet's title shows who receives the share. The app's icon never stands in for the
/// agent: without the agent's avatar the title names the app instead.
enum ShareRecipientLook: Equatable {
    case avatar(name: String, image: Data)
    case badge(name: String, text: String)
    case app

    static func resolve(
        contactName: String?,
        contactAvatar: Data?,
        recent: ShareRecentDestinations?) -> ShareRecipientLook
    {
        guard let name = (contactName ?? recent?.agentName)?.trimmedNonEmpty else { return .app }
        if let image = contactAvatar ?? recent?.agentAvatar {
            return .avatar(name: name, image: image)
        }
        if let badge = recent?.agentBadge?.trimmedNonEmpty {
            return .badge(name: name, text: badge)
        }
        return .app
    }
}

/// Which conversations the sheet offers, in a fixed order: the agent's main chat first,
/// then the sessions the app saw most recently for the same agent.
enum ShareDestinationPlan {
    /// Conversation chips in the "To" row, the main chat included; "+" comes on top of these.
    static let maximumConversationChips = 5

    static func choices(
        homeKey: String,
        recent: ShareRecentDestinations?,
        limit: Int = maximumConversationChips) -> [ShareDestinationChoice]
    {
        // Another agent's sessions are not reachable from this destination.
        let sessions = self.sharesAgent(homeKey: homeKey, recent: recent) ? recent?.sessions ?? [] : []
        let homeTitle = sessions.first { $0.sessionKey == homeKey }?.title
            ?? NSLocalizedString("Main chat", comment: "Share extension title of the agent's main conversation")
        var seen: Set<String> = [homeKey]
        let others = sessions.compactMap { session -> ShareDestinationChoice? in
            guard seen.insert(session.sessionKey).inserted,
                  let title = session.title.trimmedNonEmpty else { return nil }
            return ShareDestinationChoice(sessionKey: session.sessionKey, title: title)
        }
        return [ShareDestinationChoice(sessionKey: homeKey, title: homeTitle)] + others.prefix(max(limit - 1, 0))
    }

    /// The saved list belongs to this main chat when the app saved it for the same key, or for the same agent.
    static func sharesAgent(homeKey: String, recent: ShareRecentDestinations?) -> Bool {
        guard let recent else { return false }
        if recent.homeSessionKey == homeKey { return true }
        guard let homeAgent = self.agentID(of: homeKey), let recentAgent = recent.agentID else { return false }
        return homeAgent == recentAgent.lowercased()
    }

    /// A bare main chat key ("main") names the agent the app had selected when it saved the route.
    static func homeAgentID(homeKey: String, recent: ShareRecentDestinations?) -> String? {
        self.agentID(of: homeKey) ?? (self.sharesAgent(homeKey: homeKey, recent: recent) ? recent?.agentID : nil)
    }

    /// The same key shape the app uses when it starts a new chat; the Gateway creates the
    /// session the first time a request names it.
    static func newSessionKey(agentID: String?, id: UUID = UUID()) -> String {
        let base = "ios-\(id.uuidString.lowercased())"
        guard let agentID = agentID?.trimmedNonEmpty?.lowercased() else { return base }
        return "agent:\(agentID):\(base)"
    }

    static func agentID(of sessionKey: String) -> String? {
        let parts = sessionKey.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count >= 3, parts[0] == "agent", !parts[1].isEmpty else { return nil }
        return parts[1].lowercased()
    }

    /// Only the main chat uses the saved delivery route. Replies in other sessions are not sent through it.
    static func deliversToSavedRoute(selectedKey: String, routeSessionKey: String, isAddressed: Bool) -> Bool {
        !isAddressed && selectedKey == routeSessionKey
    }
}
