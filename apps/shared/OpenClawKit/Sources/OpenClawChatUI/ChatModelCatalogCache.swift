import Foundation

/// The last model list the phone loaded, per server and agent, kept on the device so the model sheet opens
/// with content at once, offline too. Only what the sheet shows is kept: names, providers and capabilities,
/// never credentials. A small per-server value in UserDefaults, like the sidebar's per-server choices.
enum ChatModelCatalogCache {
    private static func prefix(scope: String) -> String { "openclaw.chat.modelCatalog.\(scope)." }

    private static func slot(_ agentID: String?) -> String? {
        let id = ChatPayloadDecoding.trimmedNonEmptyString(agentID)?.lowercased()
        return id == "default" ? "agent:default" : id
    }

    static func key(scope: String, agentID: String?) -> String {
        self.prefix(scope: scope) + (self.slot(agentID) ?? "default")
    }

    static func retire(scope: String?, agentID: String?, defaults: UserDefaults = .standard) {
        guard let scope else { return }
        let prefix = self.prefix(scope: scope)
        let target = self.slot(agentID)
        for key in defaults.dictionaryRepresentation().keys where key.hasPrefix(prefix) {
            let slot = key.dropFirst(prefix.count).lowercased()
            guard !slot.contains("."), target == nil || slot == target || slot == "default" else { continue }
            defaults.removeObject(forKey: key)
        }
    }

    static func load(_ key: String, defaults: UserDefaults = .standard) -> [OpenClawChatModelChoice]? {
        guard let data = defaults.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode([OpenClawChatModelChoice].self, from: data)
    }

    static func store(_ choices: [OpenClawChatModelChoice], key: String, defaults: UserDefaults = .standard) {
        guard let data = try? JSONEncoder().encode(choices) else { return }
        defaults.set(data, forKey: key)
    }
}

extension OpenClawChatViewModel {
    var modelCatalogCacheScope: String? {
        self.modelCatalogCacheScopeOverride ?? (self.transcriptCache as? OpenClawChatSQLiteTranscriptCache)?.gatewayID
    }

    /// The cache slot for the current server and agent; nil when the app has no server identity.
    var modelCatalogCacheKey: String? {
        guard let scope = self.modelCatalogCacheScope else { return nil }
        return ChatModelCatalogCache.key(scope: scope, agentID: self.currentSessionSnapshot().deliveryAgentID)
    }
}
