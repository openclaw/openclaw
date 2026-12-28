import Foundation

/// The last model list the phone loaded, per server and agent, kept on the device so the model sheet opens
/// with content at once, offline too. Only what the sheet shows is kept: names, providers and capabilities,
/// never credentials. A small per-server value in UserDefaults, like the sidebar's per-server choices.
enum ChatModelCatalogCache {
    private static func slot(_ agentID: String) -> String {
        let id = agentID.lowercased()
        return id == "default" ? "agent:default" : id.replacingOccurrences(of: ".", with: "%2e")
    }

    static func key(scope: String, agentID: String?) -> String {
        "openclaw.chat.modelCatalog.\(scope).\(agentID.map(self.slot) ?? ":unknown")"
    }

    private static func keys(prefix: String, slot: String?, defaults: UserDefaults) -> [String] {
        defaults.dictionaryRepresentation().keys.filter { key in
            guard key.utf8.starts(with: prefix.utf8) else { return false }
            let suffix = String(key.dropFirst(prefix.count))
            guard !suffix.contains("."), suffix != "default" else { return false }
            return slot == nil || self.slot(suffix) == slot
        }
    }

    static func retire(in key: String?, agentID: String?, defaults: UserDefaults = .standard) {
        guard let key, let dot = key.lastIndex(of: ".") else { return }
        let prefix = String(key[...dot])
        for match in self.keys(prefix: prefix, slot: agentID.map(self.slot), defaults: defaults) {
            defaults.removeObject(forKey: match)
        }
        if agentID != nil { defaults.removeObject(forKey: prefix + ":unknown") }
    }

    static func load(_ key: String, defaults: UserDefaults = .standard) -> [OpenClawChatModelChoice]? {
        var data = defaults.data(forKey: key)
        if data == nil, !key.hasSuffix(".:unknown"), let dot = key.lastIndex(of: ".") {
            let prefix = String(key[...dot])
            let matches = self.keys(prefix: prefix, slot: String(key.dropFirst(prefix.count)), defaults: defaults)
            if matches.count == 1, let legacy = matches.first { data = defaults.data(forKey: legacy) }
        }
        guard let data else { return nil }
        return try? JSONDecoder().decode([OpenClawChatModelChoice].self, from: data)
    }

    static func store(_ choices: [OpenClawChatModelChoice], key: String, defaults: UserDefaults = .standard) {
        guard let data = try? JSONEncoder().encode(choices) else { return }
        defaults.set(data, forKey: key)
    }
}

extension OpenClawChatViewModel {
    /// The cache slot for the current server and agent; nil when the app has no server identity.
    var modelCatalogCacheKey: String? {
        guard let scope = self.modelCatalogCacheScopeOverride
            ?? (self.transcriptCache as? OpenClawChatSQLiteTranscriptCache)?.gatewayID
        else { return nil }
        return ChatModelCatalogCache.key(scope: scope, agentID: self.currentSessionSnapshot().deliveryAgentID)
    }
}
