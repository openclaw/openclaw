import Foundation

enum ChatSessionNavigation {
    enum AliasOwner: Hashable {
        case unowned
        case agent(String)
    }

    static func aliasOwner(key: String, agentID: String?) -> AliasOwner? {
        let payloadAgent = ChatPayloadDecoding.trimmedNonEmptyString(agentID)?.lowercased()
        let keyAgent = OpenClawChatSessionKey.agentID(from: key)
        if let payloadAgent, let keyAgent, payloadAgent != keyAgent { return nil }
        return (payloadAgent ?? keyAgent).map(AliasOwner.agent) ?? .unowned
    }

    static func unwrappedAlias(_ key: String) -> String? {
        let parts = key.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0] == "agent" else { return nil }
        return String(parts[2])
    }

    static func normalizedKey(
        _ key: String, agentID: String?, routing: OpenClawChatSessionRoutingContract.Components?) -> String
    {
        OpenClawChatSessionKey.comparisonKey(self.comparisonKey(
            key, agentID: agentID, scope: routing?.scope, mainKey: routing?.mainKey))
    }

    static func primaryKey(agentID: String, mainKey: String) -> String {
        "agent:\(agentID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()):\(mainKey)"
    }

    static func comparisonKey(_ key: String, agentID: String?, scope: String?, mainKey: String?) -> String {
        guard let mainKey else { return key }
        let normalized = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if normalized == "global", scope == "global", let agentID {
            return self.primaryKey(agentID: agentID, mainKey: mainKey)
        }
        let parts = normalized.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
        if parts.count == 3, parts[0] == "agent", parts[2] == "main" || parts[2] == mainKey {
            return self.primaryKey(agentID: String(parts[1]), mainKey: mainKey)
        }
        return key
    }
}
