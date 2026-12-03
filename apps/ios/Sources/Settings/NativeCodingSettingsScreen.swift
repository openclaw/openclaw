import OpenClawChatUI
import SwiftUI

/// Settings › Coding: which pull request pills the chat shows, and where this device opens pull requests.
struct NativeCodingSettingsScreen: View {
    @AppStorage(OpenClawPullRequestPillFilter.defaultsKey)
    private var pullRequestPills = OpenClawPullRequestPillFilter.all
    @AppStorage(OpenClawPullRequestOpenTarget.defaultsKey)
    private var openPullRequestsIn = OpenClawPullRequestOpenTarget.openClaw

    var body: some View {
        Form {
            Section {
                Picker(selection: self.$pullRequestPills) {
                    Text("All").font(OpenClawType.body).tag(OpenClawPullRequestPillFilter.all)
                    Text("Open and drafts").font(OpenClawType.body).tag(OpenClawPullRequestPillFilter.openAndDrafts)
                    Text("None").font(OpenClawType.body).tag(OpenClawPullRequestPillFilter.none)
                } label: {
                    Text("Pull request pills").font(SettingsType.label)
                }
                .settingsMenuPicker()
                .accessibilityIdentifier("coding-pull-request-pills")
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
            }
        }
        .navigationTitle("Coding")
    }
}
