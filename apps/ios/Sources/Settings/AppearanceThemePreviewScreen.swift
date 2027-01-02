import OpenClawChatUI
import OpenClawKit
import SwiftUI

struct AppearanceThemePreview: View {
    let choices: AppearanceChoices
    @State var selectedID: String
    let apply: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Environment(AppAppearanceModel.self) private var appearanceModel
    @ScaledMetric(relativeTo: .title3) private var nameSize = 20.0

    var body: some View {
        let selected = self.choices.themes.first { $0.id == self.selectedID }
        let current = selected.flatMap { self.choices.sample(for: $0) } ?? .native
        let colors = self.colors(for: current)
        return NavigationStack {
            TabView(selection: self.$selectedID) {
                ForEach(self.choices.themes) { theme in
                    self.page(theme).tag(theme.id)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .always))
            .indexViewStyle(.page(backgroundDisplayMode: .interactive))
            .background(Color(appearanceRGB: colors.canvas).ignoresSafeArea())
            .navigationTitle("Preview")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                OpenClawSheetCloseItem(identifier: "Appearance.Preview.Close") { self.dismiss() }
                if self.choices.access == .full {
                    ToolbarItem(placement: .confirmationAction) {
                        Button {
                            self.apply(self.selectedID)
                        } label: {
                            Text("Apply")
                                .font(OpenClawType.headline)
                                .foregroundStyle(Color(appearanceRGB: colors.accentFillInk(contrast: 4.5)))
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(Color(appearanceRGB: colors.accentFill))
                        .disabled(selected?.isLoading != false)
                        .accessibilityIdentifier("Appearance.Preview.Apply")
                    }
                }
            }
        }
        .preferredColorScheme(self.scheme(for: current))
    }

    @ViewBuilder private func page(_ theme: AppearanceChoices.Theme) -> some View {
        if let sample = self.choices.sample(for: theme) {
            self.conversation(theme, sample: sample)
        } else {
            VStack(spacing: 12) {
                Text(verbatim: theme.name).font(OpenClawType.headline)
                if theme.isLoading {
                    ProgressView().accessibilityLabel(Text("Loading preview"))
                } else {
                    Text("Preview unavailable").font(OpenClawType.body)
                    if self.choices.access == .full {
                        Text("You can still apply this theme to your profile.")
                            .font(OpenClawType.subhead)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 24)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color(uiColor: .systemBackground))
        }
    }

    private func conversation(_ theme: AppearanceChoices.Theme, sample: OpenClawAppearance) -> some View {
        let colors = self.colors(for: sample)
        let canvas = Color(appearanceRGB: colors.canvas)
        return VStack(spacing: 0) {
            OpenClawChatAppearanceSample(
                typography: sample.typography,
                text: Color(appearanceRGB: colors.text),
                bubble: canvas.mix(with: Color(appearanceRGB: colors.accent), by: 0.15, in: .device))
            Text(verbatim: theme.name)
                .font(OpenClawType.themeName(in: sample.typography.chatDisplay, size: self.nameSize))
                .foregroundStyle(Color(appearanceRGB: colors.strongText))
                .multilineTextAlignment(.center)
                .lineLimit(2)
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 34)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("Appearance.Preview.Name")
        }
        .background(canvas)
    }

    private func scheme(for appearance: OpenClawAppearance) -> ColorScheme? {
        switch appearance.palette.onlyMode {
        case .dark: .dark
        case .light: .light
        case nil: self.appearanceModel.preference.colorScheme
        }
    }

    private func colors(for appearance: OpenClawAppearance) -> OpenClawThemeColors {
        appearance.palette.colors(dark: (self.scheme(for: appearance) ?? self.colorScheme) == .dark)
    }
}
