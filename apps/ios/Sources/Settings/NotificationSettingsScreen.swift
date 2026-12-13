import SwiftUI
import UIKit
import UserNotifications

/// Settings › Notifications: the choices this app owns for this iPhone. Sounds, badges, banners
/// and Focus stay in iOS Settings, one row away.
struct NotificationSettingsScreen: View {
    @AppStorage(LiveActivityPreference.key) private var liveActivitiesEnabled = false
    @State private var actionTask: Task<Void, Never>?
    @State private var errorText: String?

    var body: some View {
        List {
            Section {
                NativeNotificationSettingsRow()
            }

            Section {
                // Like the Settings root, the row stays quiet once the feature is on.
                NavigationLink(value: SettingsRoute.liveActivities) {
                    HStack {
                        Text("Live Activities").font(SettingsType.label)
                        if !self.liveActivitiesEnabled {
                            Spacer(minLength: 8)
                            SettingsValueText("Off")
                        }
                    }
                }
                .accessibilityIdentifier("NotificationSettings.LiveActivities")
            }

            Section {
                Button {
                    self.openSystemSettings()
                } label: {
                    HStack {
                        Text("Open iOS Settings").font(SettingsType.label)
                        Spacer(minLength: 8)
                        SettingsRowAccessory(opensSystemSettings: true)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(self.actionTask != nil)
                .accessibilityIdentifier("NotificationSettings.OpenSystemSettings")
            } footer: {
                if let errorText {
                    SettingsFootnote(verbatim: errorText)
                }
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle("Notifications")
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier("NotificationSettings.Screen")
        .onDisappear {
            self.actionTask?.cancel()
            self.actionTask = nil
        }
    }

    private func openSystemSettings() {
        guard self.actionTask == nil else { return }
        self.errorText = nil
        self.actionTask = Task { @MainActor in
            defer { self.actionTask = nil }
            if await !(IOSDeviceSettingsActions.openNotificationSettings()) {
                self.errorText = String(localized: "Couldn’t open iOS Settings.")
            }
        }
    }
}

/// The Settings root row for Notifications. It says Off until iOS allows alerts and this iPhone is
/// set up to receive them, and nothing once they work.
struct NotificationSettingsHubRow: View {
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage(NotificationServingPreference.storageKey)
    private var servingEnabled = NotificationServingPreference.defaultEnabled
    @State private var authorization: UNAuthorizationStatus?

    private var isOff: Bool {
        guard let authorization else { return false }
        return !NotificationDeliveryChoice.isOn(
            authorization: authorization,
            servingEnabled: self.servingEnabled,
            usesHostedRelay: PushBuildConfig.current.usesOpenClawHostedRelay,
            disclosureAccepted: PushEnrollmentConsent.disclosureAccepted)
    }

    var body: some View {
        NavigationLink(value: SettingsRoute.notifications) {
            HStack {
                Label {
                    Text("Notifications").font(SettingsType.label)
                } icon: {
                    NativeSettingsRowIcon(systemName: "bell")
                }
                if self.isOff {
                    Spacer(minLength: 8)
                    SettingsValueText("Off")
                }
            }
        }
        .accessibilityIdentifier("SettingsHub.Notifications")
        .task(id: self.servingEnabled) { await self.refreshAuthorization() }
        .onChange(of: self.scenePhase) { _, phase in
            guard phase == .active else { return }
            Task { await self.refreshAuthorization() }
        }
    }

    private func refreshAuthorization() async {
        let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        guard !Task.isCancelled else { return }
        self.authorization = status
    }
}

/// Whether this iPhone is set to receive OpenClaw alerts: iOS allows them, the app's own switch is
/// on, and an official build has accepted the hosted relay disclosure.
enum NotificationDeliveryChoice {
    static func isOn(
        authorization: UNAuthorizationStatus,
        servingEnabled: Bool,
        usesHostedRelay: Bool,
        disclosureAccepted: Bool) -> Bool
    {
        SettingsNotificationStatus(authorization).allowsNotifications && servingEnabled &&
            (!usesHostedRelay || disclosureAccepted)
    }
}
