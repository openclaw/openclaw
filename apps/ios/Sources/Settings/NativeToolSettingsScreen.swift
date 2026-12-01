import Foundation
import Observation
import OpenClawKit
import OpenClawProtocol
import SwiftUI

struct NativeToolSettingsScreen: View {
    enum Kind {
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

    let kind: Kind
    let agentID: String
    let agentName: String
    let gatewayName: String?
    var onTrySkill: ((String) -> Void)?

    init(
        kind: Kind,
        agentID: String,
        agentName: String,
        gatewayName: String?,
        initialQuery: String = "",
        onTrySkill: ((String) -> Void)? = nil)
    {
        self.kind = kind
        self.agentID = agentID
        self.agentName = agentName
        self.gatewayName = gatewayName
        self.onTrySkill = onTrySkill
        // Search opens this screen filtered to the skill or plugin it found.
        _query = State(initialValue: initialQuery)
    }

    @Environment(NodeAppModel.self) private var appModel
    @State private var query: String
    @State private var inventory = NativeToolSettingsInventory()
    @State private var artwork = NativeToolArtworkStore()

    private var connectionID: String {
        "\(self.appModel.operatorAuthorityGeneration)|\(self.agentID)"
    }

    var body: some View {
        Group {
            if self.inventory.isOffline {
                GatewayUnavailableView(
                    systemImage: self.kind == .skills ? "book" : "shippingbox",
                    firstSetupMessage: self.kind == .skills
                        ? String(localized: "Your skills are on your Gateway. Connect to see them.")
                        : String(localized: "Your plugins are on your Gateway. Connect to see them."),
                    offlineMessage: { host in
                        self.kind == .skills
                            ? String(format: String(localized: "Your skills are on %@. Reconnect to see them."), host)
                            : String(format: String(localized: "Your plugins are on %@. Reconnect to see them."), host)
                    },
                    reload: { Task { await self.load() } })
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    // Keeps the Settings page background the list would draw.
                    .background(Color(uiColor: .systemGroupedBackground))
            } else {
                self.inventoryList
            }
        }
        .navigationTitle(self.kind.title)
        .navigationBarTitleDisplayMode(.inline)
        .modifier(NativeToolAgentSubtitle(name: self.kind == .skills ? self.agentName.trimmedNonEmpty : nil))
        .task(id: self.connectionID) {
            self.inventory.route = nil
            self.inventory.skills = []
            self.inventory.plugins = []
            self.inventory.hasLoaded = false
            self.inventory.canEdit = false
            self.inventory.notice = nil
            self.artwork.reset()
            await self.load()
        }
    }

    private var inventoryList: some View {
        let search = NativeToolSearch(query: self.query)
        return List {
            if (self.inventory.isLoading && !self.inventory.hasLoaded) || self.inventory.failure != nil
                || self.inventory.notice != nil
            {
                Section {
                    if self.inventory.isLoading, !self.inventory.hasLoaded {
                        ProgressView().frame(maxWidth: .infinity)
                    }
                    NativeToolSettingsFeedback(inventory: self.inventory)
                }
            }
            if self.kind == .skills {
                self.sections(NativeToolSection<SkillStatus>.skills(
                    search.filter(self.inventory.skills, name: \.name)), search: search)
                { skill in
                    self.row(
                        artwork: .skill(emoji: skill.emoji),
                        name: skill.name,
                        detail: Self.unavailableReason(skill) ?? skill.description,
                        status: nil)
                }
            } else {
                self.sections(NativeToolSection<NativeInstalledPlugin>.plugins(
                    search.filter(self.inventory.plugins, name: \.name)), search: search)
                { plugin in
                    let status = NativeToolStatus.plugin(plugin)
                    self.row(
                        artwork: .plugin(id: plugin.id, category: plugin.category),
                        name: plugin.name,
                        detail: plugin.description,
                        status: status.needsAttention ? status : nil)
                }
            }
        }
        .listStyle(.insetGrouped)
        .searchable(
            text: self.$query,
            placement: .navigationBarDrawer(displayMode: .always),
            prompt: Text(self.kind.searchPrompt))
        .refreshable { await self.load() }
    }

    private func emptyLabel(for search: NativeToolSearch) -> LocalizedStringKey {
        if !search.isEmpty { return "No matches" }
        return self.kind == .skills ? "No skills available" : "No plugins installed"
    }

    @ViewBuilder
    private func sections<Item: Identifiable>(
        _ sections: [NativeToolSection<Item>],
        search: NativeToolSearch,
        @ViewBuilder row: @escaping (Item) -> some View) -> some View where Item.ID == String
    {
        ForEach(Array(sections.enumerated()), id: \.element.id) { index, section in
            Section {
                ForEach(section.items) { item in
                    NavigationLink {
                        self.detail(id: item.id)
                    } label: {
                        row(item)
                    }
                }
            } header: {
                SettingsSectionTitle(verbatim: section.title)
            } footer: {
                if index == sections.count - 1, self.inventory.hasLoaded, !self.inventory.canEdit {
                    SettingsFootnote("Read-only access")
                }
            }
        }
        if self.inventory.hasLoaded, sections.isEmpty {
            Text(self.emptyLabel(for: search))
                .font(SettingsType.label)
                .foregroundStyle(SettingsInk.secondary)
        }
    }

    /// Icon, name and one line under it: the description, or the problem when there is one.
    private func row(
        artwork: NativeToolArtwork.Subject,
        name: String,
        detail: String?,
        status: NativeToolStatus?) -> some View
    {
        HStack(spacing: 12) {
            NativeToolArtwork(subject: artwork, size: 32, store: self.artwork)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: name)
                    .font(SettingsType.label)
                    .lineLimit(1)
                if let status {
                    NativeToolStatusLabel(status: status)
                } else if let detail = detail?.trimmedNonEmpty {
                    Text(verbatim: detail)
                        .font(SettingsType.description)
                        .foregroundStyle(SettingsInk.secondary)
                        .lineLimit(1)
                }
            }
            .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
        }
        .padding(.vertical, 2)
    }

    private func detail(id: String) -> some View {
        NativeToolSettingsDetail(
            kind: self.kind,
            id: id,
            inventory: self.inventory,
            artwork: self.artwork,
            onTrySkill: self.onTrySkill,
            onSetEnabled: { enabled, id in await self.setEnabled(enabled, id: id) })
    }

    static func sourceLabel(_ source: String) -> String? {
        switch source {
        case "openclaw-workspace", "workspace": String(localized: "Agent workspace")
        case "openclaw-bundled": String(localized: "Built-in")
        case "openclaw-managed": String(localized: "Installed")
        case "openclaw-workshop": String(localized: "Skill Workshop")
        case "openclaw-library": String(localized: "Skill library")
        default: nil
        }
    }

    private func load() async {
        let loadID = UUID()
        self.inventory.loadID = loadID
        self.inventory.isLoading = true
        self.inventory.failure = nil
        self.inventory.isOffline = false
        defer {
            if self.inventory.loadID == loadID {
                self.inventory.isLoading = false
            }
        }
        let gateway = self.appModel.operatorSession
        guard let currentRoute = await gateway.currentRoute() else {
            guard self.inventory.loadID == loadID, !Task.isCancelled else { return }
            self.inventory.canEdit = false
            // Not connected: the page shows the connection state instead of an empty list with an error.
            self.inventory.isOffline = true
            return
        }
        do {
            let scopes = await gateway.currentOperatorScopes(ifCurrentRoute: currentRoute) ?? []
            guard self.inventory.loadID == loadID, !Task.isCancelled else { return }
            guard !scopes.isDisjoint(with: ["operator.read", "operator.write", "operator.admin"]) else {
                self.inventory.canEdit = false
                self.inventory
                    .failure = String(localized: "This connection doesn’t have permission to read these settings.")
                return
            }
            guard await gateway.supportsServerMethod(self.kind.readMethod, ifCurrentRoute: currentRoute) == true else {
                guard self.inventory.loadID == loadID, !Task.isCancelled else { return }
                self.inventory.canEdit = false
                self.inventory.failure = String(
                    localized: "This version of OpenClaw doesn’t support these settings. Update it and try again.")
                return
            }
            let params: [String: AnyCodable] = self.kind == .skills ? ["agentId": AnyCodable(self.agentID)] : [:]
            let data = try await gateway.request(
                method: self.kind.readMethod,
                params: params,
                ifCurrentRoute: currentRoute)
            let supportsUpdate = await gateway.supportsServerMethod(
                self.kind.updateMethod, ifCurrentRoute: currentRoute) == true
            guard self.inventory.loadID == loadID, !Task.isCancelled,
                  await gateway.currentRoute() == currentRoute else { return }
            if self.kind == .skills {
                self.inventory.skills = try JSONDecoder().decode(SkillsStatusReport.self, from: data).skills
                    .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
                self.inventory.canEdit = scopes.contains("operator.admin") && supportsUpdate
            } else {
                let report = try JSONDecoder().decode(NativeInstalledPluginsReport.self, from: data)
                self.inventory.plugins = report.plugins.filter(\.installed)
                    .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
                self.inventory.canEdit = scopes.contains("operator.admin") && supportsUpdate && report.mutationAllowed
            }
            self.inventory.route = currentRoute
            if self.kind == .plugins {
                self.artwork.connect(
                    loader: IOSSourceResourceLoader(
                        gateway: gateway,
                        connectionProvider: self.appModel.chatMediaConnection),
                    route: currentRoute)
            }
            self.inventory.hasLoaded = true
        } catch {
            guard self.inventory.loadID == loadID, !Task.isCancelled else { return }
            self.inventory.canEdit = false
            self.inventory.failure = error.localizedDescription
        }
    }

    private func setEnabled(_ enabled: Bool, id: String) async {
        guard self.inventory.canEdit, self.inventory.pendingID == nil, let route = self.inventory.route else { return }
        let identity = self.connectionID
        self.inventory.pendingID = id
        self.inventory.failure = nil
        self.inventory.notice = nil
        defer { self.inventory.pendingID = nil }
        let gateway = self.appModel.operatorSession
        guard await gateway.currentOperatorScopes(ifCurrentRoute: route)?.contains("operator.admin") == true,
              await gateway.supportsServerMethod(self.kind.updateMethod, ifCurrentRoute: route) == true
        else {
            self.inventory.canEdit = false
            self.inventory.failure = String(localized: "The connection changed. Refresh these settings and try again.")
            return
        }
        var params: [String: AnyCodable] = [
            kind == .skills ? "skillKey" : "pluginId": AnyCodable(id),
            "enabled": AnyCodable(enabled),
        ]
        if self.kind == .plugins {
            params["allowlistPolicy"] = AnyCodable("preserve")
        }
        do {
            let data = try await gateway.request(
                method: self.kind.updateMethod,
                params: params,
                ifCurrentRoute: route,
                distinguishPreDispatchRouteChange: true)
            guard self.connectionID == identity else { return }
            if self.kind == .plugins {
                let result = try JSONDecoder().decode(NativePluginUpdateResult.self, from: data)
                var messages = result.warnings ?? []
                if result.restartRequired {
                    messages.insert(String(localized: "Saved. Restart OpenClaw to apply this change."), at: 0)
                }
                self.inventory.notice = messages.isEmpty ? nil : messages.joined(separator: "\n")
            }
            // The write can be acknowledged before the runtime configuration is reloaded.
            for attempt in 0..<3 {
                guard self.connectionID == identity else { return }
                await self.load()
                guard self.connectionID == identity, self.inventory.failure == nil else { return }
                if self.enabledState(for: id) == enabled { return }
                if attempt < 2 { try await Task.sleep(for: .milliseconds(300)) }
            }
            if self.inventory.notice == nil {
                self.inventory.notice = String(localized: "Saved. Status hasn’t updated yet.")
            }
        } catch is CancellationError {
            return
        } catch {
            guard self.connectionID == identity else { return }
            self.inventory.failure = error.localizedDescription
        }
    }

    private func enabledState(for id: String) -> Bool? {
        switch self.kind {
        case .skills:
            self.inventory.skills.first(where: { $0.id == id }).map { !$0.disabled }
        case .plugins:
            self.inventory.plugins.first(where: { $0.id == id })?.enabled
        }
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

/// Skills belong to one agent, so its name sits under the title. Plugins belong to the whole
/// Gateway and get no subtitle.
private struct NativeToolAgentSubtitle: ViewModifier {
    let name: String?

    func body(content: Content) -> some View {
        if let name {
            content.navigationSubtitle(Text(verbatim: name))
        } else {
            content
        }
    }
}
