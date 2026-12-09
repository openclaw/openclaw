#if os(iOS)
import SwiftUI

/// The model sheet's floating bar: a search button and the effort for the next reply. Search opens a field
/// across the whole bar; clearing it or leaving it empty brings the effort back.
struct ChatModelPickerDock: View {
    let viewModel: OpenClawChatViewModel
    @Binding var query: String
    @Binding var isSearching: Bool
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @FocusState private var searchFocused: Bool
    /// The effort slider's position while a finger is on it; it saves when the finger lifts.
    @State private var previewIndex: Int?
    @State private var isDragging = false
    /// The search button matches the effort capsule, which grows with the text size.
    @State private var capsuleHeight: CGFloat?
    @ScaledMetric(relativeTo: .body) private var height: CGFloat = 54
    @ScaledMetric(relativeTo: .body) private var glyphSize: CGFloat = 15
    @ScaledMetric(relativeTo: .subheadline) private var boltSize: CGFloat = 11

    var body: some View {
        Group {
            if self.isSearching {
                self.searchField
            } else if self.dynamicTypeSize.isAccessibilitySize {
                // Large text needs the width: the effort takes its own row and search becomes a labeled bar.
                VStack(spacing: 8) {
                    if self.effortOptions.count > 1 { self.effortCapsule }
                    self.searchButton
                }
            } else {
                HStack(spacing: 8) {
                    self.searchButton
                    if self.effortOptions.count > 1 {
                        self.effortCapsule
                    } else {
                        Spacer(minLength: 0)
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 8)
        .padding(.bottom, 8)
    }

    @ViewBuilder
    private var searchButton: some View {
        if self.dynamicTypeSize.isAccessibilitySize {
            Button {
                self.isSearching = true
            } label: {
                Label("Search models", systemImage: "magnifyingglass")
                    .font(OpenClawChatTypography.settingsBody)
                    .foregroundStyle(Color.primary)
                    .padding(.horizontal, 18)
                    .frame(maxWidth: .infinity, minHeight: self.height, alignment: .leading)
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .modifier(ChatModelPickerGlass(shape: Capsule()))
            .accessibilityIdentifier("chat-model-picker-search")
        } else {
            let side = max(self.height, self.capsuleHeight ?? 0)
            Button {
                self.isSearching = true
            } label: {
                Image(systemName: "magnifyingglass")
                    .font(OpenClawChatTypography.body(size: self.glyphSize, weight: .regular, relativeTo: .body))
                    .foregroundStyle(Color.primary)
                    .frame(width: side, height: side)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .modifier(ChatModelPickerGlass(shape: Circle()))
            .accessibilityLabel(Text("Search models"))
            .accessibilityIdentifier("chat-model-picker-search")
        }
    }

    private var searchField: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass")
                .font(OpenClawChatTypography.body(size: self.glyphSize, weight: .regular, relativeTo: .body))
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            TextField(text: self.$query, prompt: Text("Search models")) {
                Text("Search models")
            }
            .font(OpenClawChatTypography.settingsBody)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .submitLabel(.search)
            .focused(self.$searchFocused)
            .accessibilityIdentifier("chat-model-picker-search-field")
            Button {
                self.closeSearch()
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .font(OpenClawChatTypography.body(size: 17, weight: .regular, relativeTo: .body))
                    .foregroundStyle(.tertiary)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Close search"))
            .accessibilityIdentifier("chat-model-picker-search-close")
        }
        .padding(.leading, 18)
        .padding(.trailing, 6)
        .frame(maxWidth: .infinity, minHeight: max(self.height, self.capsuleHeight ?? 0))
        .modifier(ChatModelPickerGlass(shape: Capsule()))
        .onAppear { self.searchFocused = true }
        .onChange(of: self.searchFocused) { _, focused in
            if !focused, self.query.isEmpty { self.closeSearch() }
        }
    }

    private var effortCapsule: some View {
        let options = self.effortOptions
        let selected = self.selectedIndex
        let shown = self.previewIndex ?? selected
        let level = shown.map { options[$0].displayLabel }
            ?? OpenClawChatThinkingLevelOption.displayLabel(for: self.viewModel.thinkingLevel)
        let lockReason = self.viewModel.composerPhoneEffortLockReason
        return VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .center, spacing: 6) {
                Text("Effort")
                    .font(OpenClawChatTypography.body(size: 14, weight: .regular, relativeTo: .subheadline))
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                Spacer(minLength: 8)
                Text(verbatim: level)
                    .font(OpenClawChatTypography.body(size: 14, weight: .semibold, relativeTo: .subheadline))
                    .foregroundStyle(Color.primary)
                    .accessibilityHidden(true)
                if self.viewModel.selectedModelSupportsFastMode {
                    self.speedMenu(locked: lockReason != nil)
                }
            }
            Slider(
                value: Binding(
                    get: { Double(shown ?? 0) },
                    set: { value in
                        let index = Int(value.rounded())
                        // VoiceOver's adjust has no drag; it saves at once.
                        if self.isDragging { self.previewIndex = index } else { self.commit(index) }
                    }),
                in: 0...Double(options.count - 1),
                step: 1)
            {
                Text("Effort")
            } onEditingChanged: { editing in
                self.isDragging = editing
                if !editing, let index = self.previewIndex {
                    self.previewIndex = nil
                    self.commit(index)
                }
            }
            .disabled(lockReason != nil)
            .accessibilityValue(Text(verbatim: level))
            .accessibilityHint(Text(verbatim: lockReason ?? ""))
            .accessibilityIdentifier("chat-model-picker-effort-slider")
        }
        .padding(.horizontal, 18)
        .padding(.top, 8)
        .padding(.bottom, 5)
        .frame(maxWidth: .infinity, minHeight: self.height)
        .modifier(ChatModelPickerGlass(shape: Capsule()))
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { self.capsuleHeight = $0 }
        .onChange(of: self.viewModel.thinkingLevelOptions) { _, _ in self.previewIndex = nil }
    }

    /// Speed beside the level: a small native menu with the app's speed names and bolts.
    private func speedMenu(locked: Bool) -> some View {
        let selection = self.viewModel.composerSpeedSelection
        return Menu {
            ChatEffortSpeedPicker(viewModel: self.viewModel, showsMenuIcons: true)
                .pickerStyle(.inline)
        } label: {
            HStack(spacing: 3) {
                // Fast shows its bolt and Ultrafast its two; Standard, like the composer chip, shows none.
                if let bolt = ChatSpeedBolt(rawValue: selection) {
                    bolt.image
                        .renderingMode(.template)
                        .resizable()
                        .scaledToFit()
                        .frame(width: self.boltSize, height: self.boltSize)
                }
                Image(systemName: "chevron.up.chevron.down")
                    .font(OpenClawChatTypography.body(size: 9, weight: .semibold, relativeTo: .caption2))
            }
            .foregroundStyle(Color.primary)
        }
        .buttonStyle(.bordered)
        .buttonBorderShape(.capsule)
        .controlSize(.mini)
        .tint(Color.secondary)
        .disabled(locked)
        .accessibilityLabel(Text("Speed"))
        .accessibilityValue(Text(verbatim: ChatEffortBar.speedLabel(selection)))
        .accessibilityIdentifier("chat-model-picker-speed")
    }

    private var effortOptions: [OpenClawChatThinkingLevelOption] {
        self.viewModel.showsThinkingPicker ? self.viewModel.thinkingLevelOptions : []
    }

    private var selectedIndex: Int? {
        let current = OpenClawChatViewModel.normalizedThinkingLevel(self.viewModel.thinkingLevel)
        return self.effortOptions.firstIndex { OpenClawChatViewModel.normalizedThinkingLevel($0.id) == current }
    }

    private func commit(_ index: Int) {
        let options = self.effortOptions
        guard options.indices.contains(index),
              index != self.selectedIndex || self.viewModel.thinkingOverrideIsInherited
        else { return }
        self.viewModel.selectThinkingLevel(options[index].id)
    }

    private func closeSearch() {
        self.query = ""
        self.searchFocused = false
        self.isSearching = false
    }
}

/// The bar's controls float on interactive glass, like the chat's other floating controls.
private struct ChatModelPickerGlass<S: Shape>: ViewModifier {
    let shape: S

    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.glassEffect(.regular.interactive(), in: self.shape)
        } else {
            content.background(.regularMaterial, in: self.shape)
        }
    }
}
#endif
