import SwiftUI
import UIKit
import UserNotifications

struct NativeNotificationSettingsRow: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage(NotificationServingPreference.storageKey)
    private var servingEnabled = NotificationServingPreference.defaultEnabled
    @AppStorage(AgentFinishedNotification.storageKey) private var agentFinished = false
    @State private var authorization: UNAuthorizationStatus?
    @State private var isVisible = false
    @State private var isRetryingCompletion = false
    @State private var actionTask: Task<Void, Never>?
    @State private var resumesActivation = false
    @State private var errorText: String?
    @State private var consent = IOSDeviceSettingsConsentPresenter()
    @State private var consentAnchor = UIView(frame: .zero)
    @State private var pendingValue: Bool?
    @State private var isRetrying = false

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

    /// Setup can be retried in place once the choice is on and only this iPhone's side is missing:
    /// the Apple token or the registration itself. A missing Gateway connection retries on its own.
    private var canRetry: Bool {
        self.delivery == .waitingForApple || self.delivery == .notReady
    }

    var body: some View {
        self.toggle
            // Lifecycle and the consent anchor live on the switch, which is always present.
            // Modifiers on the Group would also attach to the retry row and run when it goes away.
                .background(NativeNotificationConsentAnchor(view: self.consentAnchor))
                .onAppear { self.isVisible = true }
                .onDisappear {
                    self.isVisible = false
                    self.actionTask?.cancel()
                    self.actionTask = nil
                    self.pendingValue = nil
                    self.isRetrying = false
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
        // Asks iOS for the Apple token again and resubmits the registration, without turning
        // alerts off or unregistering this iPhone. The row stays while the retry runs.
        if self.canRetry || self.isRetrying {
            Button {
                self.retry()
            } label: {
                HStack {
                    Text("Try Again").font(SettingsType.label)
                    if self.isRetrying {
                        Spacer(minLength: 8)
                        ProgressView().controlSize(.small)
                    }
                }
            }
            .disabled(self.actionTask != nil)
            .accessibilityIdentifier("NativeSettings.Notifications.Retry")
        }

        if self.appModel.connection.operator.connectedInfo?.supportsAgentFinished == false {
            self.completionLabel(unsupported: true)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("NativeSettings.AgentFinished.Unsupported")
        } else {
            VStack(alignment: .listRowSeparatorLeading, spacing: 4) {
                Toggle(isOn: self.$agentFinished) {
                    self.completionLabel(unsupported: false)
                }
                .tint(OpenClawBrand.switchOn)
                .disabled(!self.servingEnabled || (!self.agentFinished && !self.canEnableCompletion))
                .accessibilityIdentifier("NativeSettings.AgentFinished")
                .onChange(of: self.agentFinished) { _, _ in self.retryCompletion() }
                if self.appModel.completionConfirmationPending || self.isRetryingCompletion {
                    HStack(spacing: 8) {
                        if self.appModel.gatewayConnected {
                            Button("Retry") { self.retryCompletion() }
                                .font(SettingsType.label)
                                .buttonStyle(.borderless)
                                .disabled(self.isRetryingCompletion)
                                .accessibilityIdentifier("NativeSettings.AgentFinished.Retry")
                        }
                        Group {
                            if self.isRetryingCompletion {
                                Text("Saving…")
                            } else {
                                Text(self.appModel
                                    .gatewayConnected ? "Not confirmed by Gateway" : "Waiting for OpenClaw")
                            }
                        }
                        .font(SettingsType.description)
                        .foregroundStyle(SettingsInk.secondary)
                    }
                    .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
                }
            }
        }
    }

    private func retryCompletion() {
        self.isRetryingCompletion = true
        Task { @MainActor in
            defer { self.isRetryingCompletion = false }
            await self.appModel.retryNotificationRegistration(shouldContinue: { true })
        }
    }

    private func completionLabel(unsupported: Bool) -> some View {
        Label {
            VStack(alignment: .leading, spacing: 2) {
                Text("Agent finished")
                    .font(SettingsType.label)
                    .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
                if unsupported {
                    Text("Update your Gateway to get these alerts.")
                        .font(SettingsType.description)
                        .foregroundStyle(SettingsInk.secondary)
                }
            }
        } icon: {
            NativeSettingsRowIcon(systemName: "checkmark.bubble")
        }
    }

    private var canEnableCompletion: Bool {
        guard let authorization, self.enrollmentEnabled else { return false }
        return SettingsNotificationStatus(authorization).allowsNotifications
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
            await self.runActivation(openSettingsIfDenied: openSettingsIfDenied)
        }
    }

    /// The choice is already on, so the switch keeps its value while setup reruns.
    private func retry() {
        guard self.actionTask == nil else { return }
        self.errorText = nil
        self.isRetrying = true
        self.actionTask = Task { @MainActor in
            defer {
                self.actionTask = nil
                self.isRetrying = false
            }
            await self.runActivation(openSettingsIfDenied: false)
        }
    }

    private func runActivation(openSettingsIfDenied: Bool) async {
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
