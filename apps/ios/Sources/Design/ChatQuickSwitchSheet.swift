import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import SwiftUI

/// What the pull-up shortcut lets the person switch from inside a chat.
enum ChatQuickSwitch: String, Identifiable {
    case agent
    case connection

    var id: String {
        self.rawValue
    }
}

/// A short native list of agents or saved connections, the current one checked. Choosing a row
/// switches the same way the sidebar does and closes the sheet.
struct ChatQuickSwitchSheet: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(GatewayConnectionController.self) private var gatewayController
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var registry = GatewaySettingsStore.GatewayRegistry.empty
    let kind: ChatQuickSwitch

    var body: some View {
        NavigationStack {
            List {
                switch self.kind {
                case .agent: self.agentRows
                case .connection: self.connectionRows
                }
            }
            .navigationTitle(self.kind == .agent ? String(localized: "Agents") : String(localized: "Connections"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                OpenClawSheetCloseItem(identifier: "chat-quick-switch-close") { self.dismiss() }
            }
        }
        .presentationDetents(self.dynamicTypeSize.isAccessibilitySize ? [.large] : [.medium, .large])
        .presentationDragIndicator(.visible)
        .onAppear { self.refreshRegistry() }
        .onReceive(NotificationCenter.default.publisher(for: GatewaySettingsStore.gatewayRegistryDidChange)
            .receive(on: DispatchQueue.main)) { _ in self.refreshRegistry() }
        .accessibilityIdentifier("chat-quick-switch-\(self.kind.rawValue)")
    }

    // MARK: Agents

    private var selectedAgentID: String {
        self.appModel.selectedAgentId?.trimmedNonEmpty
            ?? self.appModel.gatewayDefaultAgentId?.trimmedNonEmpty ?? ""
    }

    private var agentRows: some View {
        ForEach(self.appModel.displayAgents, id: \.id) { agent in
            let name = AgentIdentityPresentation.displayName(for: agent)
            let isSelected = agent.id == self.selectedAgentID
            Button {
                if !isSelected { self.appModel.setSelectedAgentId(agent.id) }
                self.dismiss()
            } label: {
                HStack(spacing: 12) {
                    self.agentAvatar(agent, name: name)
                    Text(verbatim: name)
                        .font(OpenClawType.body)
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    self.checkmark(isSelected)
                }
                .contentShape(Rectangle())
            }
            .accessibilityAddTraits(isSelected ? .isSelected : [])
            .accessibilityIdentifier("chat-quick-switch-agent-\(agent.id)")
        }
    }

    private func agentAvatar(_ agent: AgentSummary, name: String) -> some View {
        let size: CGFloat = 30
        return ZStack {
            if let image = self.appModel.agentAvatarImage(for: agent.id) {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                Circle().fill(OpenClawBrand.carapaceElevated)
                // Initials only once the portrait is known to be missing, so they never flash before it.
                if self.appModel.knowsAgentAvatar(for: agent.id) {
                    Text(verbatim: AgentIdentityPresentation.badge(
                        avatarText: agent.identity?["emoji"]?.value as? String,
                        displayName: name))
                        .font(OpenClawType.avatar(size: 13))
                        .foregroundStyle(.white)
                        .minimumScaleFactor(0.6)
                        .lineLimit(1)
                }
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .accessibilityHidden(true)
    }

    // MARK: Connections

    private var connectionSwitch: GatewayConnectionSwitch {
        GatewayConnectionSwitch(
            appModel: self.appModel,
            gatewayController: self.gatewayController,
            registry: self.registry)
    }

    @ViewBuilder
    private var connectionRows: some View {
        let switcher = self.connectionSwitch
        ForEach(self.registry.entries) { entry in
            let isSelected = GatewayStableIdentifier.matches(entry.stableID, switcher.currentID)
            Button {
                self.dismiss()
                if !isSelected { switcher(entry.stableID) }
            } label: {
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: entry.displayName)
                            .font(OpenClawType.body)
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        if let address = self.registry.distinguishingAddress(for: entry) {
                            Text(verbatim: address)
                                .font(OpenClawType.footnote)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 8)
                    self.checkmark(isSelected)
                }
                .contentShape(Rectangle())
            }
            .disabled(switcher.isSwitching)
            .accessibilityAddTraits(isSelected ? .isSelected : [])
            .accessibilityIdentifier("chat-quick-switch-connection-\(entry.id)")
        }
    }

    private func refreshRegistry() {
        self.registry = self.appModel.loadDisplayedGatewayRegistry()
    }

    // MARK: Shared

    @ViewBuilder
    private func checkmark(_ isSelected: Bool) -> some View {
        if isSelected {
            Image(systemName: "checkmark")
                .font(.body.weight(.semibold))
                .foregroundStyle(.tint)
                .accessibilityHidden(true)
        }
    }
}
