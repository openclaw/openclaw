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
    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage(NotificationServingPreference.storageKey)
    private var servingEnabled = NotificationServingPreference.defaultEnabled
    @State private var authorization: UNAuthorizationStatus?

    /// Off until the choice is on, Not ready until this iPhone can receive alerts, then quiet.
    private var value: LocalizedStringKey? {
        guard let authorization else { return nil }
        let choiceOn = NotificationDeliveryChoice.isOn(
            authorization: authorization,
            servingEnabled: self.servingEnabled,
            usesHostedRelay: PushBuildConfig.current.usesOpenClawHostedRelay,
            disclosureAccepted: PushEnrollmentConsent.disclosureAccepted)
        switch NotificationDeliveryState.resolve(choiceOn: choiceOn, inputs: .current(self.appModel)) {
        case .off: return "Off"
        case .ready: return nil
        case .waitingForGateway, .waitingForApple, .notReady: return "Not ready"
        }
    }

    var body: some View {
        NavigationLink(value: SettingsRoute.notifications) {
            HStack {
                Label {
                    Text("Notifications").font(SettingsType.label)
                } icon: {
                    NativeSettingsRowIcon(systemName: "bell")
                }
                if let value = self.value {
                    Spacer(minLength: 8)
                    SettingsValueText(.localized(value))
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

/// What the app model knows about this iPhone's alert registration.
struct NotificationDeliveryInputs: Equatable {
    var gatewayConnected: Bool
    var hasDeviceToken: Bool
    var registrationSubmitted: Bool

    @MainActor
    static func current(_ appModel: NodeAppModel) -> Self {
        #if DEBUG
        if self.fixtureEnabled {
            // Only the Gateway connection is staged; the token and the retry are the app's own.
            return Self(
                gatewayConnected: true,
                hasDeviceToken: appModel.hasAPNsDeviceToken,
                registrationSubmitted: self.fixtureSubmitted)
        }
        #endif
        return Self(
            gatewayConnected: appModel.gatewayConnected,
            hasDeviceToken: appModel.hasAPNsDeviceToken,
            registrationSubmitted: appModel.hasSubmittedNotificationRegistration)
    }

    #if DEBUG
    /// Screenshot fixture without a Gateway: the connection is staged, and the registration counts
    /// as submitted only after the app model's retry ran with an Apple token.
    static let fixtureEnabled =
        ProcessInfo.processInfo.arguments.contains("--openclaw-screenshot-notification-registration-failure")
    @MainActor static var fixtureSubmitted = false
    /// Screenshot fixture: the token iOS sends for the launch request is lost, as when Apple
    /// doesn't answer. Tokens are accepted again once the app asks iOS for one from Settings.
    static let dropsLaunchToken = ProcessInfo.processInfo.arguments.contains("--openclaw-screenshot-apns-token-lost")
    @MainActor static var tokenRequestedAgain = false
    #endif
}

/// Setup progress for this iPhone once alerts are chosen.
enum NotificationDeliveryState: Equatable {
    case off
    case waitingForGateway
    case waitingForApple
    /// Everything registration needs is here, but it hasn't been submitted.
    case notReady
    case ready

    static func resolve(choiceOn: Bool, inputs: NotificationDeliveryInputs) -> Self {
        guard choiceOn else { return .off }
        if inputs.registrationSubmitted { return .ready }
        if !inputs.gatewayConnected { return .waitingForGateway }
        if !inputs.hasDeviceToken { return .waitingForApple }
        return .notReady
    }
}
