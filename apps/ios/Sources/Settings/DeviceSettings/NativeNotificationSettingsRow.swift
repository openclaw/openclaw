import SwiftUI
import UIKit
import UserNotifications

struct NativeNotificationSettingsRow: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage(NotificationServingPreference.storageKey)
    private var servingEnabled = NotificationServingPreference.defaultEnabled
    @State private var authorization: UNAuthorizationStatus?
    @State private var isVisible = false
    @State private var actionTask: Task<Void, Never>?
    @State private var resumesActivation = false
    @State private var errorText: String?
    @State private var consent = IOSDeviceSettingsConsentPresenter()
    @State private var consentAnchor = UIView(frame: .zero)
    @State private var pendingValue: Bool?

    private var enrollmentEnabled: Bool {
        self.servingEnabled &&
            (!PushBuildConfig.current.usesOpenClawHostedRelay || PushEnrollmentConsent.disclosureAccepted)
    }

    /// The switch shows what this iPhone will do: on once iOS allows alerts and the app is set up
    /// to receive them. While a change is in flight it holds the value the person chose.
    private var isOn: Bool {
        if let pendingValue { return pendingValue }
        guard let authorization else { return false }
        return NotificationDeliveryChoice.isOn(
            authorization: authorization,
            servingEnabled: self.servingEnabled,
            usesHostedRelay: PushBuildConfig.current.usesOpenClawHostedRelay,
            disclosureAccepted: PushEnrollmentConsent.disclosureAccepted)
    }

    /// Setup progress once the choice is on. The switch keeps the person's choice; this line
    /// says when this iPhone can't receive alerts yet.
    private var delivery: NotificationDeliveryState {
        NotificationDeliveryState.resolve(
            choiceOn: self.isOn && self.pendingValue == nil,
            inputs: .current(self.appModel))
    }

    private var statusText: String? {
        if let errorText { return errorText }
        switch self.delivery {
        case .off, .ready: return nil
        case .waitingForGateway: return String(localized: "Waiting for OpenClaw")
        case .waitingForApple: return String(localized: "Waiting for Apple")
        case .notReady: return String(localized: "Not ready")
        }
    }

    var body: some View {
        Group {
            self.toggle
            // Registration didn't go through while everything it needs is here: retry it in place,
            // without turning alerts off or unregistering this iPhone.
            if self.delivery == .notReady {
                Button {
                    self.activate(openSettingsIfDenied: false)
                } label: {
                    Text("Try Again").font(SettingsType.label)
                }
                .disabled(self.actionTask != nil)
                .accessibilityIdentifier("NativeSettings.Notifications.Retry")
            }
        }
        .background(NativeNotificationConsentAnchor(view: self.consentAnchor))
        .onAppear { self.isVisible = true }
        .onDisappear {
            self.isVisible = false
            self.actionTask?.cancel()
            self.actionTask = nil
            self.pendingValue = nil
            self.consent.cancel()
        }
        .task { await self.refreshAuthorization() }
        .onChange(of: self.scenePhase) { _, phase in
            guard phase == .active else { return }
            if self.resumesActivation {
                self.resumesActivation = false
                self.activate(openSettingsIfDenied: false)
            } else {
                Task { await self.refreshAuthorization() }
            }
        }
    }

    private var toggle: some View {
        Toggle(isOn: Binding(
            get: { self.isOn },
            set: { enabled in
                if enabled {
                    self.activate(openSettingsIfDenied: true)
                } else {
                    self.deactivate()
                }
            })) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Allow Notifications").font(SettingsType.label)
                    if let statusText = self.statusText {
                        Text(verbatim: statusText)
                            .font(SettingsType.description)
                            .foregroundStyle(SettingsInk.secondary)
                    }
                }
            }
            .tint(OpenClawBrand.switchOn)
                .disabled(self.actionTask != nil)
                .accessibilityIdentifier("NativeSettings.Notifications")
    }

    private func refreshAuthorization() async {
        let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        guard !Task.isCancelled else { return }
        self.authorization = status
    }

    private func activate(openSettingsIfDenied: Bool) {
        guard self.actionTask == nil else { return }
        self.errorText = nil
        self.pendingValue = true
        self.actionTask = Task { @MainActor in
            defer {
                self.actionTask = nil
                self.pendingValue = nil
            }
            let authorization = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
            guard !Task.isCancelled, self.isVisible else { return }
            self.authorization = authorization
            if authorization == .denied, openSettingsIfDenied {
                self.resumesActivation = true
                let opened = await IOSDeviceSettingsActions.openNotificationSettings()
                if !opened {
                    self.resumesActivation = false
                    self.errorText = String(localized: "Couldn’t open iOS Settings.")
                }
                return
            }
            let status = await IOSDeviceSettingsActions.activateNativeNotifications(
                authorization: authorization,
                confirmDisclosure: {
                    await self.consent.confirm(.notificationEnrollment, from: self.consentAnchor)
                },
                isCurrent: { !Task.isCancelled && self.isVisible })
            guard !Task.isCancelled, self.isVisible else { return }
            if let status {
                self.authorization = status
            } else {
                await self.refreshAuthorization()
            }
            self.pendingValue = nil
            if let authorization = self.authorization,
               SettingsNotificationStatus(authorization).allowsNotifications,
               self.enrollmentEnabled
            {
                await self.appModel
                    .retryNotificationRegistration(shouldContinue: { !Task.isCancelled && self.isVisible })
                NotificationDeliveryInputs.fixtureDidRetry()
            }
        }
    }

    /// Off stops this iPhone from receiving alerts, the same action the Dashboard's device page
    /// uses. iOS keeps its permission; turning back on doesn't ask again.
    private func deactivate() {
        guard self.actionTask == nil else { return }
        self.errorText = nil
        self.pendingValue = false
        self.actionTask = Task { @MainActor in
            defer {
                self.actionTask = nil
                self.pendingValue = nil
            }
            _ = await IOSDeviceSettingsActions.setNotificationsEnabled(
                false,
                confirmDisclosure: { false },
                isCurrent: { !Task.isCancelled && self.isVisible })
            await self.refreshAuthorization()
        }
    }
}

private struct NativeNotificationConsentAnchor: UIViewRepresentable {
    let view: UIView

    func makeUIView(context _: Context) -> UIView {
        self.view
    }

    func updateUIView(_: UIView, context _: Context) {}
}
