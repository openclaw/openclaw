import OpenClawKit
import SwiftUI

/// Quick Chat dictation's engine, and the voice packs it has downloaded.
struct QuickChatDictationSettingsView: View {
    @AppStorage(DictationPackStore.enginePreferenceKey) private var engine = DictationPackStore.Engine.device
    private let store = DictationPackStore.shared
    private let localeID = Locale.current.identifier

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Picker("Dictation engine", selection: self.$engine) {
                Text("On this device").tag(DictationPackStore.Engine.device)
                Text("System").tag(DictationPackStore.Engine.system)
            }
            if self.engine == .device, self.store.pack(localeID: self.localeID) == nil {
                Text(verbatim: DictationPackStore.uncoveredText(localeID: self.localeID))
                    .foregroundStyle(.secondary)
            }
            ForEach(self.store.visiblePacks(localeID: self.localeID)) { pack in
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: self.store.languageNames(of: pack))
                        Text(verbatim: self.store.statusText(of: pack))
                            .font(.callout)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    self.action(for: pack)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func action(for pack: DictationPack) -> some View {
        switch self.store.status(of: pack) {
        case .notDownloaded:
            self.downloadButton(for: pack)
        case .failed:
            self.downloadButton(for: pack)
            self.removeButton(for: pack)
        case .downloading, .downloaded:
            self.removeButton(for: pack)
        }
    }

    private func downloadButton(for pack: DictationPack) -> some View {
        Button("Download") { self.store.download(pack) }
    }

    private func removeButton(for pack: DictationPack) -> some View {
        Button("Remove") { Task { await self.store.remove(pack) } }
    }
}
