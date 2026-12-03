import OpenClawChatUI
import SwiftUI

/// Settings › Coding: whether the chat shows pull request pills, and where this device opens pull requests.
struct NativeCodingSettingsScreen: View {
    @AppStorage(OpenClawPullRequestPills.showKey) private var showsPullRequestPills = true
    @AppStorage(OpenClawPullRequestOpenTarget.defaultsKey)
    private var openPullRequestsIn = OpenClawPullRequestOpenTarget.openClaw

    var body: some View {
        Form {
            Section {
                Toggle(isOn: self.$showsPullRequestPills) {
                    Text("Pull request pills")
                        .font(SettingsType.label)
                }
                .tint(OpenClawBrand.switchOn)
                .accessibilityIdentifier("coding-show-pull-request-pills")
            } footer: {
                SettingsFootnote("Each chat’s pull requests appear as pills above the message box.")
            }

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
