import Foundation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import SwiftUI

struct NativeToolSettingsFeedback: View {
    let inventory: NativeToolSettingsInventory

    var body: some View {
        if let failure = self.inventory.failure {
            Text(verbatim: failure).font(SettingsType.description).foregroundStyle(OpenClawBrand.danger)
        }
        if let notice = self.inventory.notice {
            Text(verbatim: notice).font(SettingsType.description).foregroundStyle(SettingsInk.secondary)
        }
    }
}

/// "● Enabled": a dot in the state's color beside its word. Only attention states color the word.
struct NativeToolStatusLabel: View {
    let status: NativeToolStatus

    var body: some View {
        HStack(spacing: 6) {
            Circle().fill(self.dot).frame(width: 7, height: 7)
            Text(verbatim: self.status.label)
                .font(SettingsType.description)
                .foregroundStyle(self.status.needsAttention ? self.dot : SettingsInk.secondary)
                .lineLimit(1)
        }
        .accessibilityElement(children: .combine)
    }

    private var dot: Color {
        switch self.status.tone {
        case .ready: Color(uiColor: .systemGreen)
        case .off: OpenClawBrand.textTertiary
        case .warning: OpenClawBrand.warn
        case .failure: OpenClawBrand.danger
        }
    }
}

/// A plugin or skill page: who it is and whether it's on, then what it does, then the details.
struct NativeToolSettingsDetail: View {
    let kind: NativeToolSettingsKind
    let id: String
    let inventory: NativeToolSettingsInventory
    let artwork: NativeToolArtworkStore
    let onTrySkill: ((String) -> Void)?
    let onSetEnabled: (Bool, String) async -> Void

    @Environment(NodeAppModel.self) private var appModel
    @State private var catalog: NativePluginCatalogDetail?
    @State private var pendingTarget: Bool?
    @State private var confirmingDisable = false
    @State private var titleScrolledAway = false

    var body: some View {
        if self.kind == .skills {
            self.skillPage
        } else {
            self.pluginPage
        }
    }

    // MARK: - Plugin

    private var pluginPage: some View {
        let plugin = self.inventory.plugins.first(where: { $0.id == self.id })
        return self.page(title: plugin?.name) {
            if let plugin {
                let status = NativeToolStatus.plugin(plugin)
                self.hero(
                    artwork: .plugin(id: plugin.id, category: plugin.category),
                    name: plugin.name,
                    byline: plugin.origin == "bundled" ? "OpenClaw" : plugin.sourceLabel,
                    verified: plugin.origin == "bundled")
                // The switch below is the on/off state; only a problem earns a line of its own.
                if let problem = plugin.problem ?? (status.tone == .failure ? status.label : nil) {
                    self.problem(problem, tone: status.tone)
                } else if plugin.state == "needs-setup" {
                    self.problem(
                        String(localized: "This plugin needs more setup before it can be enabled."),
                        tone: .warning)
                }
                self.enabledSection(isOn: plugin.enabled, confirmsDisable: true)
                self.about(plugin.description)
                Section {
                    if let version = plugin.version?.trimmedNonEmpty {
                        NativeToolInfoRow(symbol: "tag", label: Text("Version"), value: version)
                    }
                    NativeToolInfoRow(symbol: "shippingbox", label: Text("Source"), value: plugin.sourceLabel)
                    if let package = plugin.packageName?.trimmedNonEmpty {
                        NativeToolInfoRow(symbol: "cube", label: Text("Package"), value: package)
                    }
                } header: {
                    SettingsSectionTitle("Information")
                }
                // Loads after the page opens, so it comes last and moves nothing above it.
                let capabilities = self.catalog?.capabilities(pluginID: plugin.id) ?? []
                if !capabilities.isEmpty {
                    Section {
                        ForEach(capabilities) { NativeToolCapabilityRow(capability: $0) }
                    } header: {
                        SettingsSectionTitle("Provides")
                    }
                }
            }
        }
        .task(id: plugin?.catalogId) { await self.loadCatalog(plugin?.catalogId) }
        .confirmationDialog(
            Text(verbatim: String(
                format: String(localized: "Disable %@?"),
                plugin?.name ?? self.kind.detailTitle)),
            isPresented: self.$confirmingDisable,
            titleVisibility: .visible)
        {
            Button(role: .destructive) { self.apply(false) } label: { Text("Disable").font(OpenClawType.body) }
            Button(role: .cancel) {} label: { Text("Cancel").font(OpenClawType.body) }
        } message: {
            Text("Everything it provides stops working until you enable it again.")
                .font(OpenClawType.footnote)
        }
    }

    // MARK: - Skill

    private var skillPage: some View {
        let skill = self.inventory.skills.first(where: { $0.id == self.id })
        return self.page(title: skill?.name) {
            if let skill {
                let unavailableReason = NativeToolStatus.unavailableReason(skill)
                self.hero(
                    artwork: .skill(emoji: skill.emoji),
                    name: skill.name,
                    byline: Self.skillByline(skill),
                    verified: false)
                if let unavailableReason, !skill.disabled {
                    self.problem(unavailableReason, tone: .warning)
                }
                if unavailableReason == nil || skill.disabled {
                    self.enabledSection(isOn: !skill.disabled, confirmsDisable: false)
                }
                self.about(skill.description)
                if let homepage = skill.homepage.flatMap(Self.webURL) {
                    Section {
                        Link(destination: homepage) {
                            HStack(spacing: 12) {
                                Image(systemName: "safari").font(OpenClawType.body)
                                    .foregroundStyle(SettingsInk.secondary).frame(width: 24)
                                Text("Website").font(SettingsType.label).foregroundStyle(Color.primary)
                                Spacer(minLength: 12)
                                Text(verbatim: homepage.host() ?? homepage.absoluteString)
                                    .font(SettingsType.value).foregroundStyle(SettingsInk.secondary)
                                    .lineLimit(1).truncationMode(.middle)
                                Image(systemName: "arrow.up.right").font(OpenClawType.footnote)
                                    .foregroundStyle(SettingsInk.secondary)
                            }
                        }
                    } header: {
                        SettingsSectionTitle("Information")
                    }
                }
            }
        }
        .safeAreaBar(edge: .bottom) {
            if let skill, let onTrySkill, skill.eligible, !skill.disabled {
                Button {
                    onTrySkill(String.localizedStringWithFormat(String(localized: "Use the %@ skill."), skill.name))
                } label: {
                    OpenClawFloatingActionLabel("Try in chat", systemImage: "bubble.left")
                        .frame(maxWidth: .infinity)
                }
                .openClawFloatingAction()
                .disabled(self.inventory.pendingID != nil || self.inventory.isLoading)
                .padding(.horizontal, 16).padding(.bottom, 6)
            }
        }
    }

    private static func skillByline(_ skill: SkillStatus) -> String? {
        if let owner = skill.clawhub?.ownerHandle?.trimmedNonEmpty {
            return "@" + owner.trimmingCharacters(in: CharacterSet(charactersIn: "@"))
        }
        return Self.sourceLabel(skill.source)
    }

    private static func sourceLabel(_ source: String) -> String? {
        switch source {
        case "openclaw-workspace", "workspace": String(localized: "Agent workspace")
        case "openclaw-bundled": String(localized: "Built-in")
        case "openclaw-managed": String(localized: "Installed")
        case "openclaw-workshop": String(localized: "Skill Workshop")
        case "openclaw-library": String(localized: "Skill library")
        default: nil
        }
    }

    private static func webURL(_ raw: String) -> URL? {
        guard let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              ["http", "https"].contains(url.scheme?.lowercased() ?? ""), url.host() != nil
        else { return nil }
        return url
    }

    // MARK: - Shared sections

    private func page(title: String?, @ViewBuilder content: () -> some View) -> some View {
        List {
            content()
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(20)
        .contentMargins(.top, 4, for: .scrollContent)
        .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.contentInsets.top > 140 } action: {
            self.titleScrolledAway = $1
        }
        .navigationTitle(title ?? self.kind.detailTitle)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            // The name is large in the page; the bar shows it once that scrolls away.
            ToolbarItem(placement: .principal) {
                Text(verbatim: title ?? self.kind.detailTitle).font(OpenClawType.headline).lineLimit(1)
                    .opacity(self.titleScrolledAway ? 1 : 0)
                    .animation(.easeOut(duration: 0.15), value: self.titleScrolledAway)
                    .accessibilityHidden(!self.titleScrolledAway)
            }
        }
    }

    private func hero(
        artwork: NativeToolArtwork.Subject,
        name: String,
        byline: String?,
        verified: Bool) -> some View
    {
        Section {
            VStack(spacing: 12) {
                NativeToolArtwork(subject: artwork, size: 76, store: self.artwork)
                VStack(spacing: 4) {
                    Text(verbatim: name)
                        .font(OpenClawType.title2SemiBold)
                        .multilineTextAlignment(.center)
                        .lineLimit(2)
                        .accessibilityAddTraits(.isHeader)
                    if let byline {
                        HStack(spacing: 4) {
                            Text(verbatim: byline).font(OpenClawType.subhead)
                            if verified {
                                Image(systemName: "checkmark.seal.fill").font(OpenClawType.footnote)
                                    .accessibilityLabel(Text("Official"))
                            }
                        }
                        .foregroundStyle(SettingsInk.secondary)
                    }
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.top, 4)
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 0, trailing: 20))
        }
    }

    private func problem(_ text: String, tone: NativeToolStatus.Tone) -> some View {
        Section {
            Label {
                Text(verbatim: text).font(SettingsType.label)
            } icon: {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(tone == .failure ? OpenClawBrand.danger : OpenClawBrand.warn)
            }
        }
    }

    /// The on/off switch. Turning a plugin off asks first: everything it provides stops at once.
    /// The footer exists only when it has something to say; an empty one still takes up space.
    @ViewBuilder
    private func enabledSection(isOn: Bool, confirmsDisable: Bool) -> some View {
        if (self.inventory.hasLoaded && !self.inventory.canEdit) || self.inventory.failure != nil
            || self.inventory.notice != nil
        {
            Section {
                self.enabledToggle(isOn: isOn, confirmsDisable: confirmsDisable)
            } footer: {
                VStack(alignment: .leading, spacing: 4) {
                    if self.inventory.hasLoaded, !self.inventory.canEdit {
                        SettingsFootnote("Read-only access")
                    }
                    NativeToolSettingsFeedback(inventory: self.inventory)
                }
            }
        } else {
            Section {
                self.enabledToggle(isOn: isOn, confirmsDisable: confirmsDisable)
            }
        }
    }

    private func enabledToggle(isOn: Bool, confirmsDisable: Bool) -> some View {
        Toggle(isOn: Binding(
            get: { self.pendingTarget ?? isOn },
            set: { newValue in
                if !newValue, confirmsDisable {
                    self.confirmingDisable = true
                } else {
                    self.apply(newValue)
                }
            })) {
                HStack(spacing: 8) {
                    Text("Enabled").font(SettingsType.label)
                    if self.inventory.pendingID == self.id {
                        ProgressView().controlSize(.small)
                    }
                }
            }
            .tint(OpenClawBrand.switchOn)
                .disabled(!self.inventory.canEdit || self.inventory.pendingID != nil || self.inventory.isLoading)
    }

    @ViewBuilder
    private func about(_ description: String?) -> some View {
        if let description = description?.trimmedNonEmpty {
            Section {
                Text(verbatim: description)
                    .font(OpenClawType.body)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 4)
            } header: {
                SettingsSectionTitle("About")
            }
        }
    }

    // MARK: - Actions

    private func apply(_ enabled: Bool) {
        guard self.inventory.pendingID == nil else { return }
        self.pendingTarget = enabled
        Task {
            await self.onSetEnabled(enabled, self.id)
            self.pendingTarget = nil
        }
    }

    private func loadCatalog(_ catalogID: String?) async {
        guard let catalogID, self.catalog == nil, let route = self.inventory.route else { return }
        let gateway = self.appModel.operatorSession
        guard await gateway.supportsServerMethod("plugins.catalog.get", ifCurrentRoute: route) == true,
              let data = try? await gateway.request(
                  method: "plugins.catalog.get",
                  params: ["id": AnyCodable(catalogID)],
                  ifCurrentRoute: route),
              !Task.isCancelled,
              let detail = try? JSONDecoder().decode(NativePluginCatalogDetail.self, from: data)
        else { return }
        self.catalog = detail
    }
}

/// Label on the left keeps its width; the value truncates on one line at the right.
private struct NativeToolInfoRow: View {
    let symbol: String
    let label: Text
    let value: String

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: self.symbol).font(OpenClawType.body).foregroundStyle(SettingsInk.secondary)
                .frame(width: 24).accessibilityHidden(true)
            self.label.font(SettingsType.label).fixedSize()
            Spacer(minLength: 12)
            Text(verbatim: self.value).font(SettingsType.value).foregroundStyle(SettingsInk.secondary)
                .lineLimit(1).truncationMode(.middle)
        }
        .accessibilityElement(children: .combine)
    }
}

private struct NativeToolCapabilityRow: View {
    let capability: NativePluginCatalogDetail.Capability

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Image(systemName: self.capability.symbol).font(OpenClawType.body).foregroundStyle(SettingsInk.secondary)
                .frame(width: 24).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: self.capability.title).font(SettingsType.label)
                if !self.capability.names.isEmpty {
                    Text(verbatim: self.capability.names.joined(separator: ", "))
                        .font(SettingsType.description)
                        .foregroundStyle(SettingsInk.secondary)
                        .lineLimit(2)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }
}
