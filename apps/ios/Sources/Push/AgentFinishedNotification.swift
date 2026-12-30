import Foundation

struct AgentFinishedNotification: Equatable {
    static let storageKey = "notifications.agentFinished.enabled"

    static var preference: Bool? {
        guard NotificationServingPreference.isEnabled() else { return false }
        return UserDefaults.standard.object(forKey: self.storageKey) as? Bool
    }

    static var enabled: Bool {
        self.preference == true
    }

    let gatewayDeviceID: String
    let sessionID: String

    init?(userInfo: [AnyHashable: Any]) {
        guard let payload = userInfo["openclaw"] as? [String: Any],
              payload["kind"] as? String == "agent.finished",
              let gateway = payload["gatewayDeviceId"] as? String, !gateway.isEmpty,
              let session = payload["sessionId"] as? String, UUID(uuidString: session) != nil
        else { return nil }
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
