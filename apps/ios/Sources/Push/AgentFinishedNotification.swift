import Foundation

enum AgentFinishedNotification {
    static let storageKey = "notifications.agentFinished.enabled"

    static var preference: Bool? {
        guard NotificationServingPreference.isEnabled() else { return false }
        return UserDefaults.standard.object(forKey: self.storageKey) as? Bool
    }

    static var enabled: Bool {
        self.preference == true
    }
}

struct ChatPushNotification: Equatable {
    private enum Kind: String {
        case agentFinished = "agent.finished"
        case explicit = "push.test"
    }

    private let kind: Kind
    let gatewayDeviceID: String
    let sessionID: String

    var canOpen: Bool {
        switch self.kind {
        case .agentFinished: AgentFinishedNotification.enabled
        case .explicit: NotificationServingPreference.isEnabled()
        }
    }

    init?(userInfo: [AnyHashable: Any], forTap: Bool = false) {
        guard let payload = userInfo["openclaw"] as? [String: Any],
              let raw = payload["kind"] as? String, let kind = Kind(rawValue: raw),
              forTap || kind == .agentFinished,
              let gateway = payload["gatewayDeviceId"] as? String, !gateway.isEmpty,
              let session = payload["sessionId"] as? String, UUID(uuidString: session) != nil
        else { return nil }
        self.kind = kind
        self.gatewayDeviceID = gateway
        self.sessionID = session
    }

    var lookupJSON: String {
        #"{"sessionId":"\#(self.sessionID)","allowMissing":true}"#
    }

    static func resolvedKey(_ data: Data) -> String? {
        struct Resolution: Decodable {
            let ok: Bool
            let key: String?
        }
        guard let result = try? JSONDecoder().decode(Resolution.self, from: data), result.ok,
              let key = result.key, !key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { return nil }
        return key
    }
}
