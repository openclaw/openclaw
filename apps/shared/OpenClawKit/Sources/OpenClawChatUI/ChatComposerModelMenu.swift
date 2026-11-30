#if os(iOS)
import SwiftUI
import UIKit

/// The phone composer's one model control: the provider's mark, the model's name and, muted after it, the
/// effort level the next reply runs at. A tap opens a system menu with a Model submenu (recent models and the full
/// model sheet) nearest the chip, then the levels and the speed.
struct ChatComposerModelMenu: View {
    let viewModel: OpenClawChatViewModel
    let isFocused: Bool
    @Environment(\.openClawChatComposerPanels) private var panels
    @AccessibilityFocusState private var hasVoiceOverFocus: Bool

    /// Models the menu offers before "All models": favorites first, then recents, each once.
    static let recentLimit = 5

    var body: some View {
        Menu {
            self.menuContent
        } label: {
            self.chipLabel
        }
        .menuIndicator(.hidden)
        .tint(.primary)
        .accessibilityFocused(self.$hasVoiceOverFocus)
        .accessibilityLabel(Text("Model"))
        .accessibilityValue(Text(verbatim: self.viewModel.composerInlineModelLabel))
        // The level and speed read right after the name, as the chip shows them.
        .accessibilityCustomContent(
            AccessibilityCustomContentKey(Text("Effort"), id: "effort"),
            self.levelLabel.map { Text(verbatim: $0) },
            importance: .high)
        .accessibilityCustomContent(
            AccessibilityCustomContentKey(Text("Speed"), id: "speed"),
            self.speedDescription,
            importance: .high)
        .accessibilityHint(Text(verbatim: self.lockHint ?? ""))
        .accessibilityIdentifier("chat-composer-inline-model")
        // VoiceOver closing the effort bar (opened from the status strip) comes back to this control.
        .onChange(of: self.panels?.effortChipFocusRequest) { _, _ in self.hasVoiceOverFocus = true }
    }

    @ViewBuilder
    private var menuContent: some View {
        // A menu opened from the bottom of the screen lists its first item nearest the chip. The Model row comes
        // first so it stays in view when a long list of levels scrolls above the keyboard.
        Section {
            Menu {
                self.modelsSection
                Button {
                    self.openModelSheet()
                } label: {
                    Label("All models…", systemImage: "square.grid.2x2")
                }
            } label: {
                self.modelSubmenuLabel
            }
        }
        self.effortSection
        self.speedSection
    }

    private var modelSubmenuLabel: some View {
        let asset = self.markAsset
        return Label {
            Text("Model")
            Text(verbatim: self.viewModel.composerInlineModelLabel)
        } icon: {
            if let asset {
                Image(asset).renderingMode(.template)
            }
        }
    }

    private var chipLabel: ChatComposerModelChipLabel {
        let bolt: ChatSpeedBolt? = self.viewModel.selectedModelSupportsFastMode
            ? ChatSpeedBolt(rawValue: self.viewModel.composerSpeedSelection)
            : nil
        // Closed, the chip drops the family word beside the maker's mark; the menu keeps the full name.
        return ChatComposerModelChipLabel(
            name: self.viewModel.composerInlineModelChipName,
            markAsset: self.markAsset,
            level: self.levelLabel,
            speedBolt: bolt)
    }

    private var speedDescription: Text? {
        guard self.viewModel.selectedModelSupportsFastMode else { return nil }
        return Text(verbatim: ChatEffortBar.speedLabel(self.viewModel.composerSpeedSelection))
    }

    private var showsEffortLevels: Bool {
        self.viewModel.showsThinkingPicker && self.viewModel.thinkingLevelOptions.count > 1
    }

    // MARK: - Menu sections

    @ViewBuilder
    private var effortSection: some View {
        let viewModel = self.viewModel
        if self.showsEffortLevels {
            let selection = Binding<String>(
                get: { self.currentLevelID ?? "" },
                set: { id in
                    guard id != self.currentLevelID || viewModel.thinkingOverrideIsInherited else { return }
                    viewModel.selectThinkingLevel(id)
                })
            Section {
                Picker(selection: selection) {
                    ForEach(viewModel.thinkingLevelOptions, id: \.id) { option in
                        Text(verbatim: option.displayLabel).tag(option.id)
                    }
                } label: {
                    Text("Effort")
                }
                .pickerStyle(.inline)
                .disabled(viewModel.composerPhoneEffortLockReason != nil)
                if let reason = viewModel.composerPhoneEffortLockReason {
                    Text(verbatim: reason)
                }
            } header: {
                Text("Effort")
            }
        }
    }

    @ViewBuilder
    private var speedSection: some View {
        if self.viewModel.selectedModelSupportsFastMode {
            Section {
                ChatEffortSpeedPicker(viewModel: self.viewModel, showsMenuIcons: true)
                    .pickerStyle(.inline)
                    .disabled(self.viewModel.composerPhoneEffortLockReason != nil)
                if let reason = self.viewModel.composerPhoneEffortLockReason, !self.showsEffortLevels {
                    Text(verbatim: reason)
                }
            } header: {
                Text("Speed")
            }
        }
    }

    @ViewBuilder
    private var modelsSection: some View {
        let models = self.recentModels
        if !models.isEmpty {
            let selection = Binding<String>(
                get: { models.first { self.viewModel.isCurrentPickerModel($0) }?.selectionID ?? "" },
                set: { selectionID in
                    guard let model = models.first(where: { $0.selectionID == selectionID }),
                          !self.viewModel.isCurrentPickerModel(model) else { return }
                    self.viewModel.selectModel(selectionID)
                })
            Picker(selection: selection) {
                ForEach(models) { model in
                    self.modelItem(model).tag(model.selectionID)
                }
            } label: {
                Text("Models")
            }
            .pickerStyle(.inline)
            .disabled(self.viewModel.composerModelChoicesLocked)
        }
    }

    private func modelItem(_ model: OpenClawChatModelChoice) -> some View {
        let name = OpenClawChatViewModel.shortModelLabel(
            name: model.name,
            provider: model.provider,
            modelID: model.modelID)
        let asset = ChatProviderMarks.markProviderID(provider: model.provider, modelID: model.modelID)
            .flatMap(ChatProviderMarks.assetName(for:))
        return Label {
            Text(verbatim: name)
        } icon: {
            if let asset {
                Image(asset).renderingMode(.template)
            }
        }
    }

    // MARK: - Derived state

    private var recentModels: [OpenClawChatModelChoice] {
        let catalog = self.viewModel.modelPickerCatalog()
        var seen = Set<String>()
        let models = (catalog.favorites + catalog.recents).filter {
            self.viewModel.modelUnavailableDescription($0) == nil && seen.insert($0.selectionID).inserted
        }
        return Array(models.prefix(Self.recentLimit))
    }

    private var currentLevelID: String? {
        let current = OpenClawChatViewModel.normalizedThinkingLevel(self.viewModel.thinkingLevel)
        return self.viewModel.thinkingLevelOptions
            .first { OpenClawChatViewModel.normalizedThinkingLevel($0.id) == current }?.id
    }

    /// The level after the name: only for a model that offers levels, and only one the Gateway reports.
    private var levelLabel: String? {
        guard self.viewModel.showsThinkingPicker, !self.viewModel.isWaitingForComposerModelName else { return nil }
        let current = self.currentLevelID
        return self.viewModel.thinkingLevelOptions.first { $0.id == current }?.compactLabel
    }

    private var markAsset: String? {
        guard let ref = self.viewModel.composerInlineModelRef,
              let provider = ChatProviderMarks.markProviderID(provider: ref.provider, modelID: ref.modelID)
        else { return nil }
        return ChatProviderMarks.assetName(for: provider)
    }

    private var lockHint: String? {
        if !self.viewModel.composerModelMutationAvailable {
            return String(localized: "You don’t have permission to change the model.")
        }
        return self.viewModel.composerPhoneEffortLockReason
    }

    private func openModelSheet() {
        self.panels?.toggle(.model, composerFocused: self.isFocused)
        // The draft's text view treats a false focus request as no request; end editing instead.
        UIApplication.shared.sendAction(
            #selector(UIResponder.resignFirstResponder),
            to: nil,
            from: nil,
            for: nil)
    }
}

/// The model control's label: the provider's mark, the name, the muted effort level and speed bolt, and a
/// chevron. The shield's 44 pt target already leaves visible space before it. Only the name truncates.
private struct ChatComposerModelChipLabel: View {
    let name: String
    /// The provider's ProviderIcon-* asset; a provider without a shipped mark shows only the name.
    let markAsset: String?
    let level: String?
    let speedBolt: ChatSpeedBolt?
    /// Leaves room for an identifiable prefix, the ellipsis and the chevron at the default text size.
    @ScaledMetric(relativeTo: .callout) private var minimumWidth: CGFloat = 64
    /// One point under the name's size, like the Control UI's trigger mark beside its label.
    @ScaledMetric(relativeTo: .callout) private var markSize: CGFloat = 14
    @ScaledMetric(relativeTo: .callout) private var markGap: CGFloat = 5
    @ScaledMetric(relativeTo: .callout) private var levelGap: CGFloat = 4
    @ScaledMetric(relativeTo: .callout) private var boltSize: CGFloat = 11

    var body: some View {
        HStack(spacing: 3) {
            HStack(spacing: 0) {
                if let markAsset {
                    // Ink like the name: the chat composer keeps brand color out of its chrome.
                    Image(markAsset)
                        .renderingMode(.template)
                        .resizable()
                        .scaledToFit()
                        .frame(width: self.markSize, height: self.markSize)
                        .padding(.trailing, self.markGap)
                        .accessibilityHidden(true)
                }
                // One point under the other composer labels, so the name sits back next to the draft.
                Text(self.name)
                    .lineLimit(1)
                    .truncationMode(.tail)
                if self.level != nil || self.speedBolt != nil {
                    HStack(spacing: 2) {
                        if let level {
                            Text(verbatim: level)
                        }
                        if let speedBolt {
                            speedBolt.image
                                .renderingMode(.template)
                                .resizable()
                                .scaledToFit()
                                .frame(width: self.boltSize, height: self.boltSize)
                        }
                    }
                    .foregroundStyle(CleanChatComposerMetrics.footerMutedInk)
                    .lineLimit(1)
                    .fixedSize()
                    .padding(.leading, self.levelGap)
                    .accessibilityHidden(true)
                }
            }
            .font(OpenClawChatTypography.body(size: 15, weight: .medium, relativeTo: .callout))
            Image(systemName: "chevron.down")
                .font(OpenClawChatTypography.composerChevronGlyph)
                .opacity(0.8)
                .fixedSize()
                .accessibilityHidden(true)
        }
        .foregroundStyle(CleanChatComposerMetrics.footerInk)
        .padding(.trailing, 1)
        .frame(
            minWidth: self.minimumWidth + (self.markAsset == nil ? 0 : self.markSize + self.markGap),
            minHeight: CleanChatComposerMetrics.controlTouchSize)
        .contentShape(Rectangle())
    }
}
#endif
