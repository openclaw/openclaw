import ClockKit
import SwiftUI

struct WatchFacePackage {
    let file: URL
    let preview: UIImage
    let includesLobster: Bool

    static func xLarge(in bundle: Bundle = .main) -> Self? {
        let names = bundle.bundleIdentifier == "ai.openclawfoundation.app"
            ? ["X-Large-Lobster", "X-Large"] : ["X-Large"]
        for name in names {
            guard let file = bundle.url(forResource: name, withExtension: "watchface", subdirectory: "WatchFaces"),
                  let image = bundle.url(forResource: name, withExtension: "png", subdirectory: "WatchFaces"),
                  let preview = UIImage(contentsOfFile: image.path)
            else { continue }
            return Self(file: file, preview: preview, includesLobster: name == "X-Large-Lobster")
        }
        return nil
    }
}

struct WatchFaceSetupSection: View {
    @State private var adding = false
    @State private var outcome: String?
    private let face = WatchFacePackage.xLarge()

    var body: some View {
        Section {
            HStack(spacing: 16) {
                self.example
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 5) {
                    Text(verbatim: "X-Large")
                        .font(OpenClawType.headlineBold)
                    Text("Tap the lobster under the time to start Talk on Watch.")
                        .font(SettingsType.description)
                        .foregroundStyle(SettingsInk.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            if let face = self.face {
                Button {
                    self.open(face)
                } label: {
                    HStack(spacing: 12) {
                        if let glyph = UIImage(named: "AddAppleWatchFace") {
                            Image(uiImage: glyph)
                                .renderingMode(.template)
                                .accessibilityHidden(true)
                        } else {
                            Image(uiImage: face.preview)
                                .resizable()
                                .scaledToFit()
                                .frame(width: 38, height: 46)
                                .accessibilityHidden(true)
                        }
                        if face.includesLobster {
                            Text("Add Apple Watch Face").font(SettingsType.label)
                        } else {
                            Text("Open red X-Large in Watch").font(SettingsType.label)
                        }
                        if self.adding { ProgressView() }
                    }
                }
                .disabled(self.adding)
                .accessibilityIdentifier("Settings.Watch.XLarge")
            }
        } header: {
            SettingsSectionTitle("Watch face")
        } footer: {
            VStack(alignment: .leading, spacing: 6) {
                if let outcome {
                    SettingsFootnote(verbatim: outcome)
                }
                if self.face?.includesLobster != true {
                    SettingsFootnote(
                        """
                        Start with X-Large, then add the lobster on your watch. \
                        Touch and hold the face, tap Edit, swipe to Complications, \
                        and tap the middle slot. Choose OpenClaw → Lobster and press the Digital Crown to save.
                        """)
                }
            }
        }

        Section {
            DisclosureGroup("Set up Infograph") {
                Text("""
                Add Infograph from the Face Gallery in Watch. On your watch, touch and hold the face, \
                tap Edit, and swipe to Complications. Tap each corner and choose OpenClaw.
                """)
                Label("Top left: Chat", systemImage: "bubble.left.fill")
                Label("Top right: Lobster for Talk", systemImage: "phone.fill")
                Label("Bottom right: Dictate", systemImage: "mic.fill")
                Text("Press the Digital Crown to save, then tap the face.")
            }
            .font(SettingsType.description)
            .accessibilityIdentifier("Settings.Watch.Infograph")
        }
    }

    @ViewBuilder private var example: some View {
        if let face, face.includesLobster {
            Image(uiImage: face.preview)
                .resizable()
                .scaledToFit()
                .frame(width: 98, height: 118)
        } else {
            let red = Color(red: 1, green: 0.18, blue: 0.27)
            VStack(spacing: 0) {
                Text(verbatim: "10:09")
                    .font(OpenClawType.title1)
                    .monospacedDigit()
                    .lineLimit(1)
                    .minimumScaleFactor(0.5)
                    .foregroundStyle(red)
                    .frame(width: 85, height: 37)
                LobsterPortrait(tint: red)
                    .frame(width: 73, height: 73)
            }
            .dynamicTypeSize(.large)
            .frame(width: 98, height: 118)
            .background(.black, in: RoundedRectangle(cornerRadius: 26))
            .overlay(RoundedRectangle(cornerRadius: 26).strokeBorder(.gray.opacity(0.55), lineWidth: 2))
        }
    }

    private func open(_ face: WatchFacePackage) {
        guard !self.adding else { return }
        self.adding = true
        self.outcome = nil
        CLKWatchFaceLibrary().addWatchFace(at: face.file) { @Sendable error in
            let message = if let error = error as NSError?, error.domain == CLKWatchFaceLibrary.ErrorDomain,
                             error.code == CLKWatchFaceLibrary.ErrorCode.faceNotAvailable.rawValue
            {
                String(localized: "X-Large isn’t available on this watch. Use a circular slot on another face.")
            } else if error != nil {
                String(localized: "Couldn’t open X-Large. Choose it in the Watch app’s Face Gallery instead.")
            } else {
                String(localized: "Check My Faces in the Watch app.")
            }
            Task { @MainActor in
                self.adding = false
                self.outcome = message
            }
        }
    }
}
