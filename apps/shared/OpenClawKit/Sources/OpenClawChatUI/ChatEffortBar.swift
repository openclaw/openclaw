#if os(iOS)
import SwiftUI

/// The phone effort bar: the level on a draggable track with one stop per level the model offers, and
/// the speed when the model has speed options. Only levels show; the name on the right follows the drag.
struct ChatEffortBar: View {
    let viewModel: OpenClawChatViewModel
    /// In the model sheet's Effort page the bar sits in a list row, which draws its own card.
    var isSheetPage = false
    @State private var preview = ChatEffortPreview()

    var body: some View {
        let options = self.viewModel.showsThinkingPicker ? self.viewModel.thinkingLevelOptions : []
        let current = OpenClawChatViewModel.normalizedThinkingLevel(self.viewModel.thinkingLevel)
        let selectedIndex = options.firstIndex { OpenClawChatViewModel.normalizedThinkingLevel($0.id) == current }
        let shownIndex = self.preview.index(in: options) ?? selectedIndex
        let level = shownIndex.map { options[$0].displayLabel }
            ?? OpenClawChatThinkingLevelOption.displayLabel(for: self.viewModel.thinkingLevel)
        let lockReason = self.viewModel.composerPhoneEffortLockReason
        let showsInlineSpeed = !self.isSheetPage && self.viewModel.showsFastModeControls
        // Saves happen in the background; only a missing permission locks the controls.
        let isEnabled = lockReason == nil
        VStack(alignment: .leading, spacing: 10) {
            if !options.isEmpty {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text("Effort")
                        .font(self.isSheetPage ? OpenClawChatTypography.settingsBody :
                            OpenClawChatTypography.body(size: 15, weight: .regular, relativeTo: .subheadline))
                        .foregroundStyle(self.isSheetPage ? Color.primary : OpenClawChatTheme.muted)
                    Spacer(minLength: 8)
                    Text(verbatim: level)
                        .font(self.isSheetPage ? OpenClawChatTypography.settingsBody :
                            OpenClawChatTypography.body(size: 15, weight: .semibold, relativeTo: .subheadline))
                        .foregroundStyle(self.isSheetPage ? Color(uiColor: .secondaryLabel) : Color.primary)
                        .accessibilityIdentifier("chat-effort-bar-level")
                }
                .accessibilityHidden(true)
                if options.count > 1 {
                    ChatEffortTrack(
                        count: options.count,
                        index: shownIndex,
                        valueLabel: level,
                        onPreview: { index in self.preview.levelID = index.map { options[$0].id } },
                        onCommit: { selection in
                            guard let index = self.preview.finish(selection, in: options) else { return }
                            guard index != selectedIndex || self.viewModel.thinkingOverrideIsInherited else { return }
                            self.viewModel.selectThinkingLevel(options[index].id)
                        })
                        .disabled(!isEnabled)
                } else {
                    // One level: nothing to choose, but VoiceOver still reads it.
                    Color.clear.frame(height: 0)
                        .accessibilityElement()
                        .accessibilityLabel(Text("Effort"))
                        .accessibilityValue(Text(verbatim: level))
                }
            }
            if showsInlineSpeed {
                ChatEffortSpeedRow(viewModel: self.viewModel, isSheetPage: false)
            }
            if let lockReason {
                Text(verbatim: lockReason)
                    .font(OpenClawChatTypography.body(size: 13, weight: .regular, relativeTo: .footnote))
                    .foregroundStyle(OpenClawChatTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("chat-effort-bar-locked")
            }
        }
        .padding(.horizontal, self.isSheetPage ? 0 : 16)
        .padding(.top, self.isSheetPage ? 6 : 14)
        .padding(.bottom, showsInlineSpeed && lockReason == nil ? 8 : 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .modifier(ChatEffortBarSurface(isSheetPage: self.isSheetPage))
        .onChange(of: options) { _, levels in self.preview.reconcile(with: levels) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-effort-bar")
    }

    static func speedLabel(_ option: String) -> String {
        switch option {
        case "on": String(localized: "Fast")
        case "ultrafast": String(localized: "Ultrafast")
        default: String(localized: "Standard")
        }
    }
}

struct ChatEffortPreview {
    enum Selection {
        case release
        case adjustment(Int)
    }

    var levelID: String?

    func index(in levels: [OpenClawChatThinkingLevelOption]) -> Int? {
        guard levels.count > 1, let levelID else { return nil }
        return levels.firstIndex { $0.id == levelID }
    }

    mutating func reconcile(with levels: [OpenClawChatThinkingLevelOption]) {
        if self.index(in: levels) == nil { self.levelID = nil }
    }

    mutating func finish(_ selection: Selection, in levels: [OpenClawChatThinkingLevelOption]) -> Int? {
        defer { self.levelID = nil }
        switch selection {
        case .release: return self.index(in: levels)
        case let .adjustment(index): return levels.indices.contains(index) ? index : nil
        }
    }
}

/// The composer presents these choices inline; the model sheet presents them in a Settings-style row.
struct ChatEffortSpeedRow: View {
    let viewModel: OpenClawChatViewModel
    let isSheetPage: Bool

    var body: some View {
        let options = self.viewModel.composerSpeedOptions
        if options.isEmpty {
            if let saved = self.viewModel.currentSessionEntry()?.fastMode {
                self.savedSpeed(saved)
            }
        } else if self.isSheetPage {
            self.picker(options)
                .pickerStyle(.menu)
                .font(OpenClawChatTypography.settingsBody)
                .tint(Color(uiColor: .secondaryLabel))
        } else {
            HStack(spacing: 12) {
                Text("Speed")
                    .font(OpenClawChatTypography.body(size: 15, weight: .regular, relativeTo: .subheadline))
                    .foregroundStyle(OpenClawChatTheme.muted)
                    .accessibilityHidden(true)
                Spacer(minLength: 8)
                self.picker(options)
                    .pickerStyle(.segmented)
                    .controlSize(.large)
                    .fixedSize()
            }
            .frame(minHeight: ChatEffortBarMetrics.touch)
        }
    }

    private func savedSpeed(_ speed: OpenClawChatFastMode) -> some View {
        let name = switch speed {
        case .off: String(localized: "Standard")
        case .on: String(localized: "Fast")
        case .automatic: String(localized: "Auto")
        case .ultrafast: String(localized: "Ultrafast")
        }
        return VStack(alignment: .leading, spacing: 4) {
            LabeledContent {
                Text(verbatim: name).font(OpenClawChatTypography.settingsBody)
            } label: {
                Text("Saved speed").font(OpenClawChatTypography.settingsBody)
            }
            Text("Speed options aren’t available for this model.")
                .font(OpenClawChatTypography.footnote)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            Button {
                self.viewModel.selectFastMode(OpenClawChatViewModel.inheritedThinkingSelectionID)
            } label: {
                Text("Use default speed")
                    .font(OpenClawChatTypography.settingsBody)
                    .frame(minHeight: ChatEffortBarMetrics.touch)
            }
            .buttonStyle(.borderless)
            .disabled(self.viewModel.composerPhoneEffortLockReason != nil)
            .accessibilityIdentifier("chat-effort-speed-reset")
        }
    }

    private func picker(_ options: [String]) -> some View {
        Picker(selection: Binding(
            get: { self.viewModel.composerSpeedSelection },
            set: { self.viewModel.selectFastMode($0) }))
        {
            ForEach(options, id: \.self) { option in
                let title = Text(verbatim: ChatEffortBar.speedLabel(option))
                if self.isSheetPage, let bolt = ChatSpeedBolt(rawValue: option) {
                    Label { title } icon: { bolt.image }.tag(option)
                } else {
                    title.tag(option)
                }
            }
        } label: {
            Text("Speed").font(OpenClawChatTypography.settingsBody).foregroundStyle(.primary)
        } currentValueLabel: {
            let selection = self.viewModel.composerSpeedSelection
            let title = Text(verbatim: ChatEffortBar.speedLabel(selection))
            if self.isSheetPage, let icon = ChatSpeedBolt(rawValue: selection)?.closedRowIcon {
                Label { title } icon: { Image(uiImage: icon) }
            } else {
                title
            }
        }
        .disabled(self.viewModel.composerPhoneEffortLockReason != nil)
        .accessibilityIdentifier("chat-effort-bar-speed")
    }
}

extension ChatSpeedBolt {
    /// The closed menu row draws its icon at the artwork's own size, flush against the name. The zap
    /// artwork has no side bearing like an SF Symbol, so a transparent trailing margin gives it the
    /// same gap to the name that a system icon has.
    fileprivate var closedRowIcon: UIImage? {
        guard let image = UIImage(named: self.assetName, in: .module, with: nil) else { return nil }
        let size = CGSize(width: image.size.width + 1.5, height: image.size.height)
        return UIGraphicsImageRenderer(size: size)
            .image { _ in image.draw(at: .zero) }
            .withRenderingMode(.alwaysTemplate)
    }
}

/// A track with one stop per level and a thumb that snaps to the nearest stop when released.
private struct ChatEffortTrack: View {
    let count: Int
    /// Nil when the current level is not one the model lists: the thumb waits at the first stop, dimmed.
    let index: Int?
    let valueLabel: String
    let onPreview: (Int?) -> Void
    let onCommit: (ChatEffortPreview.Selection) -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.isEnabled) private var isEnabled
    @ScaledMetric(relativeTo: .body) private var height: CGFloat = 32
    @State private var width: CGFloat = 0
    @GestureState private var isDragging = false

    var body: some View {
        GeometryReader { geometry in
            let thumbWidth = ChatEffortBarMetrics.thumbWidth
            let travel = max(1, geometry.size.width - thumbWidth - 6)
            let position = CGFloat(self.index ?? 0) / CGFloat(max(1, self.count - 1))
            let thumbX = 3 + travel * position
            ZStack(alignment: .leading) {
                Capsule().fill(Color.primary.opacity(0.06))
                if self.index != nil {
                    Capsule()
                        .fill(Color.primary.opacity(0.08))
                        .frame(width: thumbX + thumbWidth + 3)
                }
                ForEach(0..<self.count, id: \.self) { stop in
                    Circle()
                        .fill(OpenClawChatTheme.placeholder.opacity(0.8))
                        .frame(width: 4, height: 4)
                        .position(
                            x: 3 + thumbWidth / 2 + travel * CGFloat(stop) / CGFloat(max(1, self.count - 1)),
                            y: geometry.size.height / 2)
                }
                Capsule()
                    .fill(OpenClawChatTheme.assistantText)
                    .opacity(self.index == nil ? 0.35 : 1)
                    .frame(width: thumbWidth, height: geometry.size.height - 6)
                    .shadow(color: .black.opacity(0.2), radius: 2, y: 1)
                    .offset(x: thumbX)
                    .animation(self.reduceMotion ? nil : .snappy(duration: 0.18), value: self.index)
            }
            // Drawn as one layer: on the glass surface, vibrant fills would let the stops show through.
            .compositingGroup()
            .opacity(self.isEnabled ? 1 : 0.4)
        }
        .frame(height: self.height)
        // The track draws at 32 pt; the touch target reaches 44.
        .padding(.vertical, max(0, (ChatEffortBarMetrics.touch - self.height) / 2))
        .contentShape(Rectangle())
        .gesture(DragGesture(minimumDistance: 0)
            .updating(self.$isDragging) { _, dragging, _ in dragging = true }
            .onChanged { value in
                self.onPreview(self.stop(at: value.location.x))
            }
            .onEnded { _ in self.onCommit(.release) })
        .onChange(of: self.isDragging) { _, dragging in
            if !dragging { self.onPreview(nil) }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { self.width = $0 }
        .sensoryFeedback(.selection, trigger: self.index)
        .accessibilityRepresentation {
            Slider(
                value: Binding(
                    get: { Double(self.index ?? 0) },
                    set: { self.onCommit(.adjustment(Int($0.rounded()))) }),
                in: 0...Double(self.count - 1),
                step: 1)
            {
                Text("Effort")
            }
            .accessibilityValue(Text(verbatim: self.valueLabel))
        }
        .accessibilityIdentifier("chat-effort-bar-slider")
    }

    private func stop(at location: CGFloat) -> Int {
        let travel = max(1, self.width - ChatEffortBarMetrics.thumbWidth - 6)
        let fraction = min(1, max(0, (location - 3 - ChatEffortBarMetrics.thumbWidth / 2) / travel))
        return Int((fraction * CGFloat(self.count - 1)).rounded())
    }
}

/// The floating bar's surface over the composer; none in a sheet list row.
private struct ChatEffortBarSurface: ViewModifier {
    let isSheetPage: Bool

    func body(content: Content) -> some View {
        if self.isSheetPage {
            content
        } else {
            content.modifier(CleanChatComposerSurface(cornerRadius: ChatEffortBarMetrics.radius))
        }
    }
}

enum ChatEffortBarMetrics {
    static let radius: CGFloat = 26
    static let thumbWidth: CGFloat = 38
    static let touch: CGFloat = 44
}

extension OpenClawChatViewModel {
    /// The effort chip's VoiceOver value: the level, and the speed when it is not Standard.
    var composerPhoneEffortLabel: String {
        guard self.showsThinkingPicker else { return ChatEffortBar.speedLabel(self.composerSpeedSelection) }
        let level = self.thinkingLevelOptions.first { $0.id == self.thinkingLevel }?.displayLabel
            ?? OpenClawChatThinkingLevelOption.displayLabel(for: self.thinkingLevel)
        switch self.composerSpeedSelection {
        case "on": return String(format: String(localized: "%@, Fast"), level)
        case "ultrafast": return String(format: String(localized: "%@, Ultrafast"), level)
        default: return level
        }
    }
}

extension OpenClawChatThinkingLevelOption {
    /// The level's name as the Control UI writes it (ui/src/lib/chat/thinking.ts); catalogs send raw ids.
    @MainActor
    var displayLabel: String {
        Self.displayLabel(for: self.id, fallback: self.label)
    }

    @MainActor
    static func displayLabel(for id: String, fallback: String? = nil) -> String {
        switch OpenClawChatViewModel.normalizedThinkingLevel(id) {
        case "off": String(localized: "Off")
        case "adaptive": String(localized: "Adaptive")
        case "minimal": String(localized: "Minimal")
        case "low": String(localized: "Low")
        case "medium": String(localized: "Medium")
        case "high": String(localized: "High")
        case "xhigh": String(localized: "Extra high")
        case "max": String(localized: "Max")
        case "ultra": String(localized: "Ultra")
        default:
            (fallback?.trimmedNonEmpty ?? id).prefix(1).uppercased() + (fallback?.trimmedNonEmpty ?? id).dropFirst()
        }
    }
}
#endif
