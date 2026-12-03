import OpenClawChatUI
import SwiftUI

/// Settings › Coding: where this device opens pull requests from the chat.
struct NativeCodingSettingsScreen: View {
    @AppStorage(OpenClawPullRequestOpenTarget.defaultsKey)
    private var openPullRequestsIn = OpenClawPullRequestOpenTarget.openClaw

    var body: some View {
        Form {
            Section {
                Picker(selection: self.$openPullRequestsIn) {
                    Text("OpenClaw").font(OpenClawType.body).tag(OpenClawPullRequestOpenTarget.openClaw)
                    Text("GitHub").font(OpenClawType.body).tag(OpenClawPullRequestOpenTarget.gitHub)
                } label: {
                    Text("Open pull requests in").font(SettingsType.label)
                }
                .settingsMenuPicker()
                .accessibilityIdentifier("coding-open-pull-requests")
            } footer: {
                if self.openPullRequestsIn == .gitHub {
                    SettingsFootnote("Pull requests open in the GitHub app if it’s installed, or in your browser.")
                }
            }
        }
        .navigationTitle("Coding")
    }
}
