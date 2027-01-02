import OpenClawChatUI
import OpenClawKit
import SwiftUI

/// Settings › Appearance. Light and dark belong to this device; `AppearanceChoices` owns the theme and the accent,
/// which belong to the person.
struct NativeAppearanceSettingsScreen: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(AppAppearanceModel.self) private var appearanceModel
    @Environment(\.colorScheme) private var colorScheme
    @ScaledMetric(relativeTo: .body) private var textScale = 1.0
    @State private var choices = AppearanceChoices()
    /// The color picker's own value until it is saved.
    @State private var customColor: Color?

    private static let textMargin: CGFloat = 36

    var body: some View {
        VStack(spacing: 0) {
            self.stage
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    self.colorModePicker
                    self.notice
                    self.themeSection
                    self.accentSection
                }
                .padding(.top, 16)
                .padding(.bottom, 24)
            }
        }
        .background(Color(uiColor: .systemGroupedBackground))
        .navigationTitle("Appearance")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: [
            AnyHashable(self.appModel.operatorAuthorityGeneration),
            AnyHashable(self.appModel.isOperatorGatewayConnected),
        ]) { await self.choices.load(from: self.appModel) }
        .onChange(of: self.choices.selection.themeID) { _, id in
            // Imported in the Control UI while this screen was open.
            if !self.choices.themes.contains(where: { $0.id == id }) {
                Task { await self.choices.load(from: self.appModel) }
            }
        }
        .onChange(of: self.choices.shown.accent, initial: true) { self.choices.rememberCustomAccent() }
        .onChange(of: self.choices.failed) { _, failed in
            guard let failed else { return }
            AccessibilityNotification.Announcement(String(localized: Self.failureText(failed))).post()
        }
    }

    // MARK: - Preview

    private var stage: some View {
        let shape = RoundedRectangle(cornerRadius: 26, style: .continuous)
        return OpenClawChatAppearanceSample(
            agentName: self.appModel.activeAgentName, userAccent: OpenClawBrand.accent)
            .containerRelativeFrame(.vertical) { height, _ in min(332, height * 0.5) }
            .clipShape(shape)
            .overlay { shape.strokeBorder(Color(uiColor: .separator), lineWidth: 0.5) }
            .padding(.horizontal, OpenClawProMetric.pagePadding)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(verbatim: String(
                format: String(localized: "Preview of %@"), self.choices.shown.displayName)))
            .accessibilityAddTraits(.isImage)
    }

    // MARK: - Light and dark

    private var colorModePicker: some View {
        let onlyMode = OpenClawAppearanceStore.shared.appearance.palette.onlyMode
        return ZStack {
            Picker(selection: Binding(
                get: { self.appearanceModel.preference },
                set: { self.appearanceModel.select($0) }))
            {
                Text("System").tag(AppAppearancePreference.system)
                Text("Light").tag(AppAppearancePreference.light)
                Text("Dark").tag(AppAppearancePreference.dark)
            } label: {
                Text("Color mode").font(SettingsType.label)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .accessibilityIdentifier("Appearance.ColorMode")
            // Keeps its space, so nothing moves between themes.
            .opacity(onlyMode == nil ? 1 : 0)
            .accessibilityHidden(onlyMode != nil)
            .disabled(onlyMode != nil)
            if let onlyMode {
                Text(onlyMode == .dark
                    ? "This theme only has a dark version"
                    : "This theme only has a light version")
                    .font(OpenClawType.subhead)
                    .foregroundStyle(SettingsInk.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 4)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Color(uiColor: .tertiarySystemFill), in: .rect(cornerRadius: 18, style: .continuous))
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, OpenClawProMetric.pagePadding)
    }

    // MARK: - Connection

    @ViewBuilder private var notice: some View {
        switch self.choices.access {
        case nil, .full:
            EmptyView()
        case .readOnly:
            self.noticeText("This connection can’t change your theme or accent.")
        case .offline:
            self.noticeText("Connect to OpenClaw to change your theme and accent.")
        case .outdatedGateway:
            self.noticeText("Update OpenClaw to change your theme and accent here.")
        case .unreadable:
            self.noticeText("Couldn’t load your themes.")
            Button { Task { await self.choices.load(from: self.appModel) } } label: {
                Text("Try again")
                    .font(OpenClawType.footnoteSemiBold)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .padding(.horizontal, Self.textMargin)
        }
    }

    private func noticeText(_ text: LocalizedStringKey) -> some View {
        SettingsFootnote(text)
            .foregroundStyle(SettingsInk.secondary)
            .padding(.top, 10)
            .padding(.horizontal, Self.textMargin)
            .accessibilityIdentifier("Appearance.Notice")
    }

    /// The failure sits beside the title of the choice that did not save, or under it in large text.
    private func sectionHeader(_ title: LocalizedStringKey, failed: AppearanceChoices.Change?) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                self.sectionTitle(title)
                Spacer(minLength: 0)
                self.failure(failed)
            }
            VStack(alignment: .leading, spacing: 2) {
                self.sectionTitle(title)
                self.failure(failed)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 22)
        .padding(.bottom, 9 - ChoiceRing.reach)
        .padding(.horizontal, Self.textMargin)
    }

    private func sectionTitle(_ title: LocalizedStringKey) -> some View {
        SettingsSectionTitle(title)
            .foregroundStyle(SettingsInk.secondary)
            .accessibilityAddTraits(.isHeader)
    }

    @ViewBuilder private func failure(_ failed: AppearanceChoices.Change?) -> some View {
        if let failed {
            Text(Self.failureText(failed))
                .font(SettingsType.footnote)
                .accessibilityIdentifier("Appearance.Failure")
        }
    }

    private static func failureText(_ failed: AppearanceChoices.Change) -> LocalizedStringResource {
        failed.isTheme ? "Couldn’t save your theme. Try again." : "Couldn’t save your accent. Try again."
    }

    // MARK: - Theme

    private var themeSection: some View {
        @Bindable var appearance = ControlUIAppearance.shared
        return VStack(alignment: .leading, spacing: 0) {
            self.sectionHeader("Theme", failed: self.choices.failed.flatMap { $0.isTheme ? $0 : nil })
            ScrollViewReader { rail in
                ScrollView(.horizontal) {
                    HStack(spacing: 10) {
                        ForEach(self.choices.themes) { self.themeCard($0) }
                    }
                    .padding(.horizontal, OpenClawProMetric.pagePadding)
                    .padding(.vertical, ChoiceRing.reach)
                }
                .scrollIndicators(.hidden)
                .onChange(of: self.choices.themes.map(\.id), initial: true) {
                    rail.scrollTo(self.choices.shown.themeID, anchor: .center)
                }
                .onChange(of: self.choices.shown.themeID) { _, id in
                    withAnimation { rail.scrollTo(id, anchor: .center) }
                }
            }
            .disabled(self.choices.access != .full)
            Toggle(isOn: $appearance.useThemeFonts) {
                Text("Use theme fonts").font(SettingsType.label)
            }
            .tint(OpenClawBrand.switchOn)
            .frame(minHeight: 44)
            .padding(.top, 8)
            .padding(.horizontal, Self.textMargin)
            .accessibilityIdentifier("Appearance.UseThemeFonts")
        }
    }

    private func themeCard(_ theme: AppearanceChoices.Theme) -> some View {
        let status = self.choices.status(of: .theme(theme.id))
        return Button {
            self.choices.save(.theme(theme.id), to: self.appModel)
        } label: {
            ThemeCard(
                name: theme.name,
                colors: theme.appearance?.palette.colors(dark: self.colorScheme == .dark),
                face: theme.appearance?.typography.chatDisplay,
                accent: theme.id == self.choices.shown.themeID ? Self.rgb(self.choices.shown.accent) : nil,
                status: status,
                textScale: self.textScale)
        }
        .modifier(ChoiceButton(label: Text(verbatim: theme.name), status: status))
        .accessibilityIdentifier("Appearance.Theme.\(theme.id)")
        .id(theme.id)
    }

    // MARK: - Accent

    private var accentSection: some View {
        VStack(alignment: .leading, spacing: 0) {
            self.sectionHeader("Accent", failed: self.choices.failed.flatMap { $0.isTheme ? nil : $0 })
            HStack(spacing: 0) {
                ScrollView(.horizontal) {
                    HStack(spacing: 0) {
                        self.accentButton("Theme", hex: nil)
                        ForEach(AppearanceChoices.accentPresets, id: \.hex) { preset in
                            self.accentButton(preset.name, hex: preset.hex)
                        }
                        if let customAccent = self.choices.customAccent {
                            self.accentButton("Custom", hex: customAccent)
                        }
                    }
                    .padding(.leading, OpenClawProMetric.pagePadding - ChoiceRing.reach)
                    .padding(.trailing, 20)
                }
                .scrollIndicators(.hidden)
                .mask {
                    HStack(spacing: 0) {
                        Color.black
                        LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing)
                            .frame(width: 26)
                    }
                }
                ColorPicker("Custom color", selection: self.customColorBinding, supportsOpacity: false)
                    .labelsHidden()
                    .frame(minWidth: 44, minHeight: 44)
                    .padding(.trailing, OpenClawProMetric.pagePadding - ChoiceRing.reach)
                    .task(id: self.customColor) { await self.saveCustomColor() }
                    .accessibilityIdentifier("Appearance.Accent.custom")
            }
            .disabled(self.choices.access != .full)
            if self.choices.access == .full {
                SettingsFootnote("Your theme and accent also apply in the Control UI.")
                    .foregroundStyle(SettingsInk.secondary)
                    .padding(.top, 12 - ChoiceRing.reach)
                    .padding(.horizontal, Self.textMargin)
            }
        }
    }

    private func accentButton(_ name: LocalizedStringResource, hex: String?) -> some View {
        let status = self.choices.status(of: .accent(hex))
        return Button {
            self.choices.save(.accent(hex), to: self.appModel)
        } label: {
            AccentSwatch(
                title: hex == nil ? name : nil,
                rgb: Self.rgb(hex) ?? self.themeAccent,
                status: status,
                textScale: self.textScale)
        }
        .modifier(ChoiceButton(label: Text(name), status: status))
        .accessibilityIdentifier("Appearance.Accent.\(hex ?? "theme")")
    }

    private var themeAccent: UInt32 {
        self.choices.shownPalette.colors(dark: self.colorScheme == .dark).accentFill
    }

    private var customColorBinding: Binding<Color> {
        Binding(
            get: { self.customColor ?? Color(rgb: Self.rgb(self.choices.shown.accent) ?? self.themeAccent) },
            set: { self.customColor = $0 })
    }

    /// The system color picker reports every step of a drag; only the color it rests on is saved.
    private func saveCustomColor() async {
        guard let customColor else { return }
        try? await Task.sleep(for: .milliseconds(400))
        guard !Task.isCancelled else { return }
        await self.choices.save(.accent(customColor.accentHex), to: self.appModel).value
        guard !Task.isCancelled else { return }
        self.customColor = nil
    }

    private static func rgb(_ hex: String?) -> UInt32? {
        hex.flatMap { UInt32($0.dropFirst(), radix: 16) }
    }
}

/// A swatch that reads as its name, whether it is chosen and whether it is being saved.
private struct ChoiceButton: ViewModifier {
    let label: Text
    let status: AppearanceChoices.Status?

    func body(content: Content) -> some View {
        content
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(self.label)
            .accessibilityValue(self.status == .saving ? Text("Saving") : Text(verbatim: ""))
            .accessibilityAddTraits(self.status == .selected ? [.isButton, .isSelected] : .isButton)
    }
}

/// The outline around the chosen item.
private struct ChoiceRing: ViewModifier {
    static let reach: CGFloat = 5

    @Environment(\.colorSchemeContrast) private var contrast
    let cornerRadius: CGFloat
    let selected: Bool

    func body(content: Content) -> some View {
        content.overlay {
            RoundedRectangle(cornerRadius: self.cornerRadius + Self.reach, style: .continuous)
                .strokeBorder(Color(uiColor: .label), lineWidth: 2)
                .padding(-Self.reach)
                .opacity(self.selected ? (self.contrast == .increased ? 1 : 0.55) : 0)
        }
    }
}

/// A theme as its name in its own typeface, on its own canvas, with its accent.
private struct ThemeCard: View {
    let name: String
    /// Nil until the theme's definition arrives.
    let colors: OpenClawThemeColors?
    let face: OpenClawFontFace?
    let accent: UInt32?
    let status: AppearanceChoices.Status?
    let textScale: CGFloat

    var body: some View {
        let scale = min(self.textScale, 1.8)
        let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        let face = self.face ?? OpenClawThemeTypography.native.chatDisplay
        let nameSize = 17 * self.textScale
        let nameFont = OpenClawType.themeNameUIFont(in: face, size: nameSize)
        let nameWidth = (self.name as NSString).size(withAttributes: [.font: nameFont]).width.rounded(.up)
        let ink = self.colors.map { Color(rgb: $0.strongText) } ?? .primary
        Text(verbatim: self.name)
            .font(OpenClawType.themeName(in: face, size: nameSize))
            .foregroundStyle(ink)
            .lineLimit(2)
            .minimumScaleFactor(0.7)
            .multilineTextAlignment(.leading)
            .padding(EdgeInsets(top: 30 * scale, leading: 13, bottom: 11, trailing: 14))
            .frame(
                width: min(max(nameWidth + 28, 128 * scale), 176 * scale),
                height: 88 * scale,
                alignment: .bottomLeading)
            .background(self.colors.map { Color(rgb: $0.canvas) } ?? Color(uiColor: .tertiarySystemFill), in: shape)
            .overlay { shape.strokeBorder(Color(uiColor: .separator), lineWidth: 0.5) }
            .overlay(alignment: .topTrailing) {
                Group {
                    if self.status == .saving {
                        ProgressView().controlSize(.small).tint(ink)
                    } else if let colors {
                        Circle().fill(Color(rgb: self.accent ?? colors.accentFill))
                    }
                }
                .frame(width: 18 * scale, height: 18 * scale)
                .padding(10)
            }
            .contentShape(shape)
            .modifier(ChoiceRing(cornerRadius: 18, selected: self.status == .selected))
    }
}

/// An accent as a circle, or the theme's own as a labeled pill.
private struct AccentSwatch: View {
    let title: LocalizedStringResource?
    let rgb: UInt32
    let status: AppearanceChoices.Status?
    let textScale: CGFloat

    var body: some View {
        let size = 34 * min(self.textScale, 1.8)
        Group {
            if let title {
                Text(title)
                    .font(OpenClawType.subheadSemiBold)
                    .foregroundStyle(self.ink(contrast: 4.5))
                    .opacity(self.status == .saving ? 0 : 1)
                    .padding(.horizontal, 14)
                    .frame(minHeight: size)
            } else {
                Color.clear.frame(width: size, height: size)
            }
        }
        .background(Color(rgb: self.rgb), in: .capsule)
        .overlay {
            if self.status == .saving {
                ProgressView().controlSize(.small).tint(self.ink(contrast: 3))
            }
        }
        .modifier(ChoiceRing(cornerRadius: size / 2, selected: self.status == .selected))
        .padding(ChoiceRing.reach)
        .contentShape(Rectangle())
    }

    private func ink(contrast: Double) -> Color {
        var colors = OpenClawThemePalette.native.light
        colors.accentFill = self.rgb
        return Color(rgb: colors.accentFillInk(contrast: contrast))
    }
}

extension Color {
    fileprivate init(rgb: UInt32) {
        self.init(
            red: Double(rgb >> 16 & 0xFF) / 255,
            green: Double(rgb >> 8 & 0xFF) / 255,
            blue: Double(rgb & 0xFF) / 255)
    }

    /// The `#rrggbb` the Gateway stores; colors outside sRGB are clipped.
    fileprivate var accentHex: String {
        let color = self.resolve(in: EnvironmentValues())
        let channels = [color.red, color.green, color.blue].map { Int((min(max($0, 0), 1) * 255).rounded()) }
        return String(format: "#%02x%02x%02x", channels[0], channels[1], channels[2])
    }
}
