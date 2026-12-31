import Foundation
import Observation
import OpenClawKit

enum NativeToolSettingsKind {
    case skills
    case plugins

    var title: String {
        self == .skills ? String(localized: "Skills") : String(localized: "Plugins")
    }

    var detailTitle: String {
        self == .skills ? String(localized: "Skill") : String(localized: "Plugin")
    }

    var searchPrompt: String {
        self == .skills ? String(localized: "Search skills") : String(localized: "Search plugins")
    }

    var readMethod: String {
        self == .skills ? "skills.status" : "plugins.list"
    }

    var updateMethod: String {
        self == .skills ? "skills.update" : "plugins.setEnabled"
    }
}

/// One word for where a plugin or skill stands, with the tone its list row draws it in.
struct NativeToolStatus: Equatable {
    enum Tone: Equatable {
        case ready
        case off
        case warning
        case failure
    }

    let tone: Tone
    let label: String

    var needsAttention: Bool {
        self.tone == .warning || self.tone == .failure
    }

    /// The same states as the Control UI Plugins page. A provider that is enabled but has not loaded
    /// yet is still Enabled: providers load when a run first needs them.
    static func plugin(_ plugin: NativeInstalledPlugin) -> NativeToolStatus {
        if plugin.state == "error" || plugin.runtime?.error != nil || plugin.error != nil {
            return NativeToolStatus(tone: .failure, label: String(localized: "Couldn’t load"))
        }
        if plugin.state == "needs-setup" {
            return NativeToolStatus(tone: .warning, label: String(localized: "Needs setup"))
        }
        if !plugin.enabled {
            return NativeToolStatus(tone: .off, label: String(localized: "Disabled"))
        }
        return NativeToolStatus(tone: .ready, label: String(localized: "Enabled"))
    }

    static func skill(_ skill: SkillStatus) -> NativeToolStatus {
        if skill.disabled {
            return NativeToolStatus(tone: .off, label: String(localized: "Disabled"))
        }
        if self.unavailableReason(skill) != nil {
            return NativeToolStatus(tone: .warning, label: String(localized: "Unavailable"))
        }
        return NativeToolStatus(tone: .ready, label: String(localized: "Available"))
    }

    nonisolated static func unavailableReason(_ skill: SkillStatus) -> String? {
        if skill.blockedByAllowlist == true {
            return String(localized: "Blocked by the skill allowlist.")
        }
        if skill.blockedByAgentFilter == true {
            return String(localized: "Not included in this agent’s skills.")
        }
        let missing = skill.missing
        if !missing.os.isEmpty {
            return String(localized: "Requires operating system: ") + missing.os.joined(separator: ", ")
        }
        if skill.platformIncompatible == true {
            return String(localized: "Not supported on this server’s operating system.")
        }
        if !missing.bins.isEmpty {
            return String(localized: "Missing programs: ") + missing.bins.joined(separator: ", ")
        }
        if !missing.anyBins.isEmpty {
            return String(localized: "Install one of these programs: ") + missing.anyBins.joined(separator: ", ")
        }
        if !missing.env.isEmpty {
            return String(localized: "Missing environment variables: ") + missing.env.joined(separator: ", ")
        }
        if !missing.config.isEmpty {
            return String(localized: "Needs configuration: ") + missing.config.joined(separator: ", ")
        }
        return skill.eligible || skill.disabled ? nil : String(localized: "Unavailable")
    }
}

struct NativeToolSearch {
    private let query: String

    init(query: String) {
        self.query = query.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var isEmpty: Bool {
        self.query.isEmpty
    }

    func filter<Item>(_ items: [Item], name: (Item) -> String) -> [Item] {
        guard !self.isEmpty else { return items }
        return items.filter { name($0).localizedStandardContains(self.query) }
    }
}

/// A list section: every row in it shares a state, so the rows don't repeat it.
struct NativeToolSection<Item: Identifiable>: Identifiable {
    let id: String
    let title: String
    let items: [Item]

    /// Plugins that need attention come first; skills that can't run here come last, since the
    /// phone can't fix them.
    static func plugins(_ plugins: [NativeInstalledPlugin]) -> [NativeToolSection<NativeInstalledPlugin>] {
        let grouped = Dictionary(grouping: plugins) { NativeToolStatus.plugin($0).tone }
        return [
            NativeToolSection<NativeInstalledPlugin>(
                id: "attention",
                title: String(localized: "Needs attention"),
                items: (grouped[.failure] ?? []) + (grouped[.warning] ?? [])),
            NativeToolSection<NativeInstalledPlugin>(
                id: "enabled",
                title: String(localized: "Enabled"),
                items: grouped[.ready] ?? []),
            NativeToolSection<NativeInstalledPlugin>(
                id: "disabled",
                title: String(localized: "Disabled"),
                items: grouped[.off] ?? []),
        ].filter { !$0.items.isEmpty }
    }

    static func skills(_ skills: [SkillStatus]) -> [NativeToolSection<SkillStatus>] {
        let grouped = Dictionary(grouping: skills) { NativeToolStatus.skill($0).tone }
        return [
            NativeToolSection<SkillStatus>(
                id: "available",
                title: String(localized: "Available"),
                items: grouped[.ready] ?? []),
            NativeToolSection<SkillStatus>(
                id: "disabled",
                title: String(localized: "Disabled"),
                items: grouped[.off] ?? []),
            NativeToolSection<SkillStatus>(
                id: "unavailable",
                title: String(localized: "Unavailable"),
                items: grouped[.warning] ?? []),
        ].filter { !$0.items.isEmpty }
    }
}

@MainActor
@Observable
final class NativeToolSettingsInventory {
    var skills: [SkillStatus] = []
    var plugins: [NativeInstalledPlugin] = []
    var route: GatewayNodeSessionRoute?
    var canEdit = false
    var isLoading = false
    var loadID = UUID()
    var hasLoaded = false
    var unconfirmedChanges: [String: Bool] = [:]
    var pendingID: String?
    var failure: String?
    var notice: String?
    var isOffline = false
}

struct NativeInstalledPluginsReport: Decodable {
    let plugins: [NativeInstalledPlugin]
    let mutationAllowed: Bool

    func mcpPluginID(for server: String) -> String? {
        let owners = self.plugins.filter { plugin in
            plugin.installed && plugin.enabled && plugin.mcpAuth?.contains { $0.serverName == server } == true
        }
        return owners.count == 1 ? owners.first?.id : nil
    }
}

struct NativePluginUpdateResult: Decodable {
    let restartRequired: Bool
    let warnings: [String]?
}

struct NativeInstalledPlugin: Decodable, Identifiable {
    struct Runtime: Decodable {
        let state: String
        let error: String?
    }

    let id: String
    let name: String
    let description: String?
    let installed: Bool
    let enabled: Bool
    let state: String
    let error: String?
    let runtime: Runtime?
    let version: String?
    let origin: String?
    let category: String?
    let packageName: String?
    let catalogId: String?
    struct MCPAuth: Decodable {
        let serverName: String
    }

    let mcpAuth: [MCPAuth]?

    /// Bundled plugins ship with OpenClaw itself.
    var sourceLabel: String {
        self.origin == "bundled" ? String(localized: "Built-in") : String(localized: "Installed")
    }

    var problem: String? {
        (self.runtime?.error ?? self.error)?.trimmedNonEmpty
    }
}

/// What a plugin adds, from `plugins.catalog.get`: the rows of the Provides section.
struct NativePluginCatalogDetail: Decodable {
    struct Detail: Decodable {
        struct Author: Decodable {
            let displayName: String?
            let handle: String?
            let official: Bool?
        }

        struct Skill: Decodable {
            let name: String
        }

        let author: Author?
        let providers: [String]?
        let channels: [String]?
        let contracts: [String: [String]]?
        let skills: [Skill]?
        let mcpServers: [String]?
    }

    let detail: Detail

    struct Capability: Identifiable, Equatable {
        let id: String
        let symbol: String
        let title: String
        /// Names the person can recognize; empty when the only name is the plugin's own ID.
        let names: [String]
    }

    /// Ordered like the Control UI's Capabilities section. Contracts that only wire the Gateway
    /// (usage, decisions, method dispatch) describe plumbing, not something a person uses.
    func capabilities(pluginID: String) -> [Capability] {
        let detail = self.detail
        func names(_ values: [String]?) -> [String] {
            (values ?? []).filter { $0 != pluginID }
        }
        var rows: [Capability] = []
        if let providers = detail.providers, !providers.isEmpty {
            rows.append(Capability(
                id: "models", symbol: "cpu", title: String(localized: "Models"), names: names(providers)))
        }
        if let tools = detail.contracts?["tools"], !tools.isEmpty {
            rows.append(Capability(
                id: "tools", symbol: "wrench.and.screwdriver", title: String(localized: "Tools"), names: tools))
        }
        if let channels = detail.channels, !channels.isEmpty {
            rows.append(Capability(
                id: "channels",
                symbol: "bubble.left.and.bubble.right",
                title: String(localized: "Chat channel"),
                names: names(channels)))
        }
        for family in Self.families {
            guard let values = detail.contracts?[family.key], !values.isEmpty else { continue }
            rows.append(Capability(id: family.key, symbol: family.symbol, title: family.title, names: []))
        }
        if let skills = detail.skills, !skills.isEmpty {
            rows.append(Capability(
                id: "skills",
                symbol: "text.book.closed",
                title: String(localized: "Skills"),
                names: skills.map(\.name)))
        }
        if let servers = detail.mcpServers, !servers.isEmpty {
            rows.append(Capability(
                id: "mcp", symbol: "server.rack", title: String(localized: "MCP servers"), names: servers))
        }
        return rows
    }

    private static var families: [(key: String, symbol: String, title: String)] {
        [
            ("speechProviders", "speaker.wave.2", String(localized: "Text to speech")),
            ("realtimeTranscriptionProviders", "waveform", String(localized: "Live transcription")),
            ("realtimeVoiceProviders", "phone", String(localized: "Realtime voice")),
            ("mediaUnderstandingProviders", "eye", String(localized: "Media understanding")),
            ("imageGenerationProviders", "photo", String(localized: "Image generation")),
            ("videoGenerationProviders", "film", String(localized: "Video generation")),
            ("musicGenerationProviders", "music.note", String(localized: "Music generation")),
            ("embeddingProviders", "point.3.connected.trianglepath.dotted", String(localized: "Embeddings")),
            ("webSearchProviders", "magnifyingglass", String(localized: "Web search")),
            ("webFetchProviders", "globe", String(localized: "Web fetching")),
            ("webContentExtractors", "doc.text.magnifyingglass", String(localized: "Web content extraction")),
            ("documentExtractors", "doc.text", String(localized: "Document extraction")),
            ("transcriptSourceProviders", "text.quote", String(localized: "Transcripts")),
            ("migrationProviders", "arrow.down.doc", String(localized: "Migration")),
        ]
    }
}
