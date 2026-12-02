import OpenClawChatUI
import OpenClawKit
import SwiftUI

/// The swipe-up shortcut's Switch connection: a short native list of saved connections, the current one
/// checked. Choosing a row switches the same way the sidebar does and closes the sheet.
struct ChatConnectionSwitchSheet: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(GatewayConnectionController.self) private var gatewayController
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var registry = GatewaySettingsStore.GatewayRegistry.empty

    var body: some View {
        NavigationStack {
            List {
                self.connectionRows
            }
            .navigationTitle(String(localized: "Connections"))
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
        .accessibilityIdentifier("chat-quick-switch-connection")
    }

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
