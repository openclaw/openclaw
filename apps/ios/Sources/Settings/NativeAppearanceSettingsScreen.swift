import OpenClawKit
import SwiftUI

struct NativeAppearanceSettingsScreen: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(AppAppearanceModel.self) private var appearanceModel
    @Environment(\.colorScheme) private var colorScheme
    @ScaledMetric(relativeTo: .body) private var textScale = 1.0
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var choices = AppearanceChoices()
    @State private var preview: AppearanceChoices.Theme?
    /// The color picker's own value until it is saved.
    @State private var customColor: Color?

    private static let textMargin: CGFloat = 36

    var body: some View {
        ScrollViewReader { scroll in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    self.notice
                    self.themeSection
                    self.accentSection
                    self.deviceSection
                }
                .frame(maxWidth: 680)
                .padding(.bottom, 24)
            }
            .onChange(of: self.choices.failed) { _, failed in
                guard let failed else { return }
                scroll.scrollTo(failed)
                AccessibilityNotification.Announcement(String(localized: Self.failureText(failed))).post()
            }
        }
        .background(Color(uiColor: .systemGroupedBackground))
        .navigationTitle("Appearance")
        .navigationBarTitleDisplayMode(.inline)
        .fullScreenCover(item: self.$preview) { theme in
            AppearanceThemePreview(choices: self.choices, selectedID: theme.id) { id in
                self.preview = nil
                self.choices.save(.theme(id), to: self.appModel)
            }
        }
        .task(id: [
            AnyHashable(self.appModel.operatorAuthorityGeneration),
            AnyHashable(self.appModel.isOperatorGatewayConnected),
        ]) {
            self.preview = nil
            await self.choices.load(from: self.appModel)
        }
        .onChange(of: self.choices.selection.themeID) { _, id in
            // Imported in the Control UI while this screen was open.
            if !self.choices.themes.contains(where: { $0.id == id }) {
                Task { await self.choices.load(from: self.appModel) }
            }
        }
        .onChange(of: self.choices.shown.accent, initial: true) { self.choices.rememberCustomAccent() }
    }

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
    private func sectionHeader(
        _ title: LocalizedStringKey, failed: AppearanceChoices.Change?, top: CGFloat = 16) -> some View
    {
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
        .padding(.top, top)
        .padding(.bottom, 9)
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
                .id(failed)
        }
    }

    private static func failureText(_ failed: AppearanceChoices.Change) -> LocalizedStringResource {
        failed.isTheme ? "Couldn’t save your theme. Try again." : "Couldn’t save your accent. Try again."
    }

    private var themeSection: some View {
        let count = self.typeSize >= .xxLarge ? 2 : 3
        return VStack(alignment: .leading, spacing: 0) {
            self.sectionHeader("Theme", failed: self.choices.failed.flatMap { $0.isTheme ? $0 : nil }, top: 8)
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: count), spacing: 10) {
                ForEach(self.choices.themes) { theme in
                    let status = self.choices.status(of: .theme(theme.id))
                    Button { self.preview = theme } label: {
                        ThemeCard(
                            theme: theme,
                            colors: theme.appearance?.palette.colors(dark: self.colorScheme == .dark),
                            accent: theme.id == self.choices.shown.themeID ? Self.rgb(self.choices.shown.accent) : nil,
                            status: status,
                            scale: self.textScale)
                    }
                    .modifier(ChoiceButton(label: Text(verbatim: theme.name), status: status))
                    .accessibilityIdentifier("Appearance.Theme.\(theme.id)")
                }
            }
            .padding(.horizontal, OpenClawProMetric.pagePadding)
            .disabled(self.choices.access != .full)
        }
    }

    private var accentSection: some View {
        let columns = self.typeSize >= .xxLarge ? 4 : 6
        let presets = AppearanceChoices.accentPresets
        let cells = presets.count + 3
        return VStack(alignment: .leading, spacing: 0) {
            self.sectionHeader("Accent", failed: self.choices.failed.flatMap { $0.isTheme ? nil : $0 })
            Grid(horizontalSpacing: 0, verticalSpacing: 3) {
                ForEach(Array(stride(from: 0, to: cells, by: columns)), id: \.self) { start in
                    GridRow {
                        if start == 0 {
                            self.accentButton("Default", hex: nil).gridCellColumns(2)
                        }
                        ForEach(max(2, start)..<min(start + columns, cells), id: \.self) { cell in
                            if cell == cells - 1 {
                                if let custom = self.choices.customAccent, self.choices.shown.accent != custom,
                                   self.customColor == nil
                                {
                                    self.accentButton("Custom color", hex: custom)
                                } else {
                                    self.customPicker
                                }
                            } else {
                                let preset = presets[cell - 2]
                                self.accentButton(preset.name, hex: preset.hex)
                            }
                        }
                    }
                }
            }
            .padding(8)
            .appearanceCard()
            .disabled(self.choices.access != .full)
            if self.choices.access == .full {
                SettingsFootnote("Your theme and accent also apply in the Control UI.")
                    .foregroundStyle(SettingsInk.secondary)
                    .padding(.top, 9)
                    .padding(.horizontal, Self.textMargin)
            }
        }
    }

    private var customPicker: some View {
        let status = self.choices.customAccent.flatMap { self.choices.status(of: .accent($0)) }
        return ColorPicker("Custom color", selection: self.customColorBinding, supportsOpacity: false)
            .labelsHidden()
            .scaleEffect(1.25)
            .frame(width: 36, height: 36)
            .overlay {
                Circle()
                    .fill(self.customColor ?? Self.rgb(self.choices.customAccent)
                        .map { Color(appearanceRGB: $0) }
                        ?? Color(uiColor: .secondarySystemGroupedBackground))
                    .frame(width: 27, height: 27)
                    .overlay {
                        if status == .saving {
                            ProgressView().controlSize(.small)
                        } else if status == .selected {
                            Image(systemName: "checkmark")
                                .font(.system(size: 14, weight: .bold))
                                .foregroundStyle(OpenClawBrand.accentFillForeground)
                        }
                    }
                    .allowsHitTesting(false)
            }
            .modifier(ChoiceRing(cornerRadius: 18, selected: status == .selected))
            .frame(maxWidth: .infinity, minHeight: 46)
            .accessibilityAddTraits(status == .selected ? .isSelected : [])
            .task(id: self.customColor) { await self.saveCustomColor() }
            .accessibilityIdentifier("Appearance.Accent.custom")
    }

    private func accentButton(_ name: LocalizedStringResource, hex: String?) -> some View {
        let status = self.choices.status(of: .accent(hex))
        return Button {
            self.choices.save(.accent(hex), to: self.appModel)
        } label: {
            AccentSwatch(title: hex == nil ? name : nil, rgb: Self.rgb(hex) ?? self.themeAccent, status: status)
                .frame(maxWidth: .infinity, minHeight: 46)
                .contentShape(Rectangle())
        }
        .modifier(ChoiceButton(label: Text(name), status: status))
        .accessibilityIdentifier("Appearance.Accent.\(hex ?? "theme")")
    }

    private var deviceSection: some View {
        @Bindable var appearance = ControlUIAppearance.shared
        return VStack(alignment: .leading, spacing: 0) {
            self.sectionHeader(UIDevice.current.userInterfaceIdiom == .pad ? "This iPad" : "This iPhone", failed: nil)
            VStack(spacing: 0) {
                Toggle(isOn: $appearance.useThemeFonts) {
                    Text("Use theme fonts").font(SettingsType.label)
                }
                .tint(OpenClawBrand.accentFill)
                .accessibilityIdentifier("Appearance.UseThemeFonts")
                .appearanceRow()
                Divider().padding(.leading, 16)
                self.modeRow
            }
            .appearanceCard()
        }
    }

    @ViewBuilder private var modeRow: some View {
        if let only = OpenClawAppearanceStore.shared.appearance.palette.onlyMode {
            HStack {
                Text("Mode").font(SettingsType.label)
                Spacer()
                Text(only == .dark ? "Dark only" : "Light only")
                    .font(SettingsType.value)
                    .foregroundStyle(SettingsInk.secondary)
            }
            .appearanceRow()
            .accessibilityElement(children: .combine)
        } else {
            Menu {
                Picker(selection: Binding(
                    get: { self.appearanceModel.preference },
                    set: { self.appearanceModel.select($0) }))
                {
                    ForEach(AppAppearancePreference.allCases) { mode in
                        Text(mode.title).font(SettingsType.label).tag(mode)
                    }
                } label: {
                    Text("Mode").font(SettingsType.label)
                }
                .pickerStyle(.inline)
            } label: {
                HStack {
                    Text("Mode").font(SettingsType.label)
                    Spacer()
                    Text(self.appearanceModel.preference.title)
                        .font(SettingsType.value)
                        .foregroundStyle(SettingsInk.secondary)
                    Image(systemName: "chevron.up.chevron.down")
                        .font(OpenClawType.captionSemiBold)
                        .foregroundStyle(.tertiary)
                }
                .appearanceRow()
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Mode"))
            .accessibilityValue(Text(self.appearanceModel.preference.title))
            .accessibilityIdentifier("Appearance.ColorMode")
        }
    }

    private var themeAccent: UInt32 {
        self.choices.shownPalette.colors(dark: self.colorScheme == .dark).accentFill
    }

    private var customColorBinding: Binding<Color> {
        Binding(
            get: { self.customColor ?? Color(appearanceRGB: Self.rgb(self.choices.shown.accent) ?? self.themeAccent) },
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

    let cornerRadius: CGFloat
    let selected: Bool

    func body(content: Content) -> some View {
        content.overlay {
            RoundedRectangle(cornerRadius: self.cornerRadius + Self.reach, style: .continuous)
                .strokeBorder(Color(uiColor: .label), lineWidth: 2)
                .padding(-Self.reach)
                .opacity(self.selected ? 1 : 0)
        }
    }
}

extension AppAppearancePreference {
    fileprivate var title: LocalizedStringResource {
        switch self {
        case .system: LocalizedStringResource("System")
        case .light: LocalizedStringResource("Light")
        case .dark: LocalizedStringResource("Dark")
        }
    }
}

extension View {
    fileprivate func appearanceCard() -> some View {
        self.background(Color(uiColor: .secondarySystemGroupedBackground), in: .rect(cornerRadius: 24))
            .padding(.horizontal, OpenClawProMetric.pagePadding)
    }

    fileprivate func appearanceRow() -> some View {
        self.padding(.horizontal, 16).padding(.vertical, 9).frame(minHeight: 52)
    }
}

private struct ThemeCard: View {
    let theme: AppearanceChoices.Theme
    let colors: OpenClawThemeColors?
    let accent: UInt32?
    let status: AppearanceChoices.Status?
    let scale: CGFloat

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        let face = self.theme.appearance?.typography.chatDisplay ?? OpenClawThemeTypography.native.chatDisplay
        let ink = self.colors.map { Color(appearanceRGB: $0.strongText) } ?? .primary
        let canvas = self.colors.map { Color(appearanceRGB: $0.canvas) } ?? Color(uiColor: .tertiarySystemFill)
        return VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 0) {
                if self.status == .saving {
                    ProgressView().controlSize(.small).tint(ink)
                } else if self.status == .selected {
                    Image(systemName: "checkmark")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(canvas)
                        .frame(width: 18, height: 18)
                        .background(ink, in: .circle)
                }
                Spacer(minLength: 0)
            }
            .frame(height: 18)
            .overlay(alignment: .trailing) {
                if let colors {
                    GeometryReader { proxy in
                        Capsule().fill(Color(appearanceRGB: self.accent ?? colors.accent).opacity(0.15))
                            .frame(width: proxy.size.width * 0.48, height: 15)
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .trailing)
                    }
                }
            }
            Spacer(minLength: 0)
            HStack(alignment: .bottom, spacing: 4) {
                Text(verbatim: self.theme.name)
                    .font(OpenClawType.themeName(in: face, size: 15 * self.scale))
                    .foregroundStyle(ink)
                    .lineLimit(2)
                    .minimumScaleFactor(0.75)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let colors {
                    Circle().fill(Color(appearanceRGB: self.accent ?? colors.accentFill))
                        .frame(width: 14, height: 14).padding(.bottom, 1)
                }
            }
        }
        .padding(EdgeInsets(top: 8, leading: 11, bottom: 9, trailing: 10))
        .frame(height: 70 * max(1, self.scale))
        .background(canvas, in: shape)
        .overlay { shape.strokeBorder(Color(uiColor: .separator), lineWidth: 0.5) }
        .contentShape(shape)
        .modifier(ChoiceRing(cornerRadius: 16, selected: self.status == .selected))
    }
}

private struct AccentSwatch: View {
    let title: LocalizedStringResource?
    let rgb: UInt32
    let status: AppearanceChoices.Status?

    var body: some View {
        HStack(spacing: 4) {
            if self.status == .saving {
                ProgressView().controlSize(.small).tint(self.ink)
            } else if self.status == .selected {
                Image(systemName: "checkmark").font(.system(size: self.title == nil ? 16 : 12, weight: .bold))
            }
            if let title {
                Text(title).font(OpenClawType.subheadSemiBold).minimumScaleFactor(0.75)
            }
        }
        .foregroundStyle(self.ink)
        .padding(.horizontal, self.title == nil ? 0 : 5)
        .frame(width: self.title == nil ? 36 : nil)
        .frame(maxWidth: self.title == nil ? 36 : .infinity, minHeight: 36)
        .background(Color(appearanceRGB: self.rgb), in: .capsule)
        .modifier(ChoiceRing(cornerRadius: 18, selected: self.status == .selected))
        .padding(.horizontal, self.title == nil ? 0 : 8)
    }

    private var ink: Color {
        var colors = OpenClawThemePalette.native.light
        colors.accentFill = self.rgb
        return Color(appearanceRGB: colors.accentFillInk(contrast: self.title == nil ? 3 : 4.5))
    }
}

extension Color {
    init(appearanceRGB rgb: UInt32) {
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
