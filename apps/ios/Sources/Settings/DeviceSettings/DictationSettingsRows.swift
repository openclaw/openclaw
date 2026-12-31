import OpenClawChatUI
import OpenClawKit
import SwiftUI

/// Chat dictation's engine, and the voice packs it has downloaded.
struct DictationSettingsRows: View {
    let localeID: String
    @AppStorage(DictationPackStore.enginePreferenceKey) private var engine = DictationPackStore.Engine.device
    private let store = DictationPackStore.shared

    var body: some View {
        Picker(selection: self.$engine) {
            Text("On this device").font(OpenClawType.body).tag(DictationPackStore.Engine.device)
            Text("System").font(OpenClawType.body).tag(DictationPackStore.Engine.system)
        } label: {
            Text("Dictation engine").font(SettingsType.label)
        }
        .settingsMenuPicker()
        .accessibilityIdentifier("LocalDeviceSettings.dictationEngine")
        if self.engine == .device, self.store.pack(localeID: self.localeID) == nil {
            SettingsDescriptionRow(
                "Voice pack",
                description: .verbatim(DictationPackStore.uncoveredText(localeID: self.localeID))) {}
        }
        ForEach(self.store.visiblePacks(localeID: self.localeID)) { pack in
            SettingsDescriptionRow(
                .verbatim(self.store.languageNames(of: pack)),
                description: .verbatim(self.store.statusText(of: pack)))
            {
                self.action(for: pack)
            }
        }
    }

    @ViewBuilder
    private func action(for pack: DictationPack) -> some View {
        switch self.store.status(of: pack) {
        case .notDownloaded:
            self.downloadButton(for: pack)
        case .failed:
            VStack(alignment: .trailing, spacing: 16) {
                self.downloadButton(for: pack)
                self.removeButton(for: pack)
            }
        case .downloading, .downloaded:
            self.removeButton(for: pack)
        }
    }

    private func downloadButton(for pack: DictationPack) -> some View {
        Button("Download") { self.store.download(pack) }
            .font(OpenClawType.body)
            .buttonStyle(.borderless)
    }

    private func removeButton(for pack: DictationPack) -> some View {
        Button("Remove", role: .destructive) { Task { await self.store.remove(pack) } }
            .font(OpenClawType.body)
            .buttonStyle(.borderless)
    }
}
