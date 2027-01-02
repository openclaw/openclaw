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

    private var delivery: NotificationDeliveryState {
        let choiceOn = self.authorization.map {
            NotificationDeliveryChoice.isOn(
                authorization: $0,
                servingEnabled: self.servingEnabled,
                usesHostedRelay: PushBuildConfig.current.usesOpenClawHostedRelay,
                disclosureAccepted: PushEnrollmentConsent.disclosureAccepted)
        } ?? false
        return .resolve(choiceOn: choiceOn, inputs: .current(self.appModel))
    }

    private var statusText: String {
        if let errorText { return errorText }
        if self.isRetrying { return String(localized: "Trying again…") }
        switch self.delivery {
        case .off: return self
            .authorization == .denied ? String(localized: "Off in iOS Settings") : String(localized: "Off")
        case .ready: return String(localized: "Ready")
        case .waitingForGateway: return String(localized: "Waiting for OpenClaw")
        case .waitingForApple: return String(localized: "Waiting for Apple")
        case .unavailable: return String(localized: "This version can’t receive alerts.")
        case .notReady: return String(localized: "Not ready")
        }
    }

    var body: some View {
        self.notificationRow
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
            .task(id: self.delivery) {
                if self.delivery == .waitingForApple { await self.appModel.offerRegistrationRetryAfterDelay() }
            }
            .onChange(of: self.scenePhase) { _, phase in
                guard phase == .active else { return }
                if self.resumesActivation {
                    self.resumesActivation = false
                    self.activate(openSettingsIfDenied: false)
                } else {
                    Task { await self.refreshAuthorization() }
                }
            }
        self.completionRow
    }

    private var notificationRow: some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text("Allow Notifications").font(SettingsType.label)
                HStack(spacing: 8) {
                    Text(verbatim: self.statusText)
                        .font(SettingsType.description)
                        .foregroundStyle(SettingsInk.secondary)
                    if self.delivery == .notReady, !self.isRetrying {
                        Button("Try Again") { self.retry() }
                            .font(SettingsType.description)
                            .buttonStyle(.borderless)
                            .disabled(self.actionTask != nil)
                            .accessibilityIdentifier("NativeSettings.Notifications.Retry")
                    }
                }
            }
            Spacer(minLength: 8)
            if self.delivery == .unavailable {
                Menu {
                    Button("Turn Off for Future Versions") { self.deactivate() }
                        .font(SettingsType.label)
                        .accessibilityIdentifier("NativeSettings.Notifications.TurnOff")
                } label: {
                    Label("Notification Options", systemImage: "ellipsis.circle")
                        .font(SettingsType.label)
                        .labelStyle(.iconOnly)
                        .frame(minWidth: 44, maxHeight: .infinity)
                        .contentShape(Rectangle())
                }
                .disabled(self.actionTask != nil)
                .accessibilityIdentifier("NativeSettings.Notifications.Options")
            } else {
                Toggle(isOn: Binding(
                    get: { self.pendingValue ?? self.delivery.switchOn },
                    set: { enabled in
                        if enabled { self.activate(openSettingsIfDenied: true) } else { self.deactivate() }
                    })) {
                        Text("Allow Notifications").font(SettingsType.label)
                    }
                    .labelsHidden()
                        .tint(OpenClawBrand.switchOn)
                        .disabled(self.actionTask != nil || self.appModel.appleRegistrationFailure == .unavailable)
                        .accessibilityIdentifier("NativeSettings.Notifications")
            }
        }
    }

    @ViewBuilder private var completionRow: some View {
        if self.appModel.connection.operator.connectedInfo?.supportsAgentFinished == false, self.delivery == .ready {
            VStack(alignment: .leading, spacing: 2) {
                Text("Agent finished").font(SettingsType.label)
                Text("Update your Gateway to get these alerts.")
                    .font(SettingsType.description)
                    .foregroundStyle(SettingsInk.secondary)
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("NativeSettings.AgentFinished.Unsupported")
        } else {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Agent finished").font(SettingsType.label)
                    self.completionStatus
                }
                Spacer(minLength: 8)
                Toggle(isOn: self.$agentFinished) {
                    Text("Agent finished").font(SettingsType.label)
                }
                .labelsHidden()
                .tint(OpenClawBrand.switchOn)
                .disabled(self.actionTask != nil || (!self.agentFinished && self.delivery != .ready))
                .accessibilityIdentifier("NativeSettings.AgentFinished")
                .onChange(of: self.agentFinished) { _, _ in self.retryCompletion() }
            }
        }
    }

    private var completionStatus: some View {
        HStack(spacing: 8) {
            if self.agentFinished, self.delivery == .ready, self.isRetryingCompletion {
                Text("Saving…").font(SettingsType.description).foregroundStyle(SettingsInk.secondary)
            } else if self.delivery.showsCompletionRetry(
                enabled: self.agentFinished, pending: self.appModel.completionConfirmationPending)
            {
                Text("Not confirmed").font(SettingsType.description).foregroundStyle(SettingsInk.secondary)
                Button("Try Again") { self.retryCompletion() }
                    .font(SettingsType.description)
                    .buttonStyle(.borderless)
                    .disabled(self.actionTask != nil)
                    .accessibilityIdentifier("NativeSettings.AgentFinished.Retry")
            } else {
                Text("When a reply is ready").font(SettingsType.description).foregroundStyle(SettingsInk.secondary)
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
            await IOSDeviceSettingsActions.deactivateNotifications(
                appModel: self.appModel,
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
