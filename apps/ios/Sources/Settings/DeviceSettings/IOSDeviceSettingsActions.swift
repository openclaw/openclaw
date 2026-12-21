import Foundation
import OpenClawKit
import UIKit
import UserNotifications

@MainActor
enum IOSDeviceSettingsActions {
    struct Result {
        var registrationChanged = false
        var notificationStatus: UNAuthorizationStatus?
    }

    /// Native controls and the WebKit adapter share effects and consent; callers supply live authority.
    static func set(
        _ key: DeviceSettingKey,
        value: DeviceSettingValue,
        appModel: NodeAppModel,
        appearanceModel: AppAppearanceModel,
        confirm: @MainActor (IOSDeviceSettingsConsent) async -> Bool,
        isCurrent: @escaping @MainActor @Sendable () -> Bool) async throws -> Result
    {
        guard !Task.isCancelled, isCurrent() else { return Result() }
        let required = IOSDeviceSettingsConsent.required(for: key, value: value, locationMode: self.locationMode)
        if let required {
            guard await confirm(required) else { return Result() }
        }
        guard !Task.isCancelled, isCurrent(),
              IOSDeviceSettingsConsent.required(for: key, value: value, locationMode: self.locationMode) == required
        else { return Result() }
        return try await self.apply(
            key,
            value: value,
            appModel: appModel,
            appearanceModel: appearanceModel,
            confirm: confirm,
            isCurrent: isCurrent)
    }

    private static func apply(
        _ key: DeviceSettingKey,
        value: DeviceSettingValue,
        appModel: NodeAppModel,
        appearanceModel: AppAppearanceModel,
        confirm: @MainActor (IOSDeviceSettingsConsent) async -> Bool,
        isCurrent: @escaping @MainActor @Sendable () -> Bool) async throws -> Result
    {
        switch (key, value) {
        case let (.appearance, .string(raw)):
            if let preference = AppAppearancePreference(rawValue: raw) {
                appearanceModel.select(preference)
                Task { await appModel.syncAppearancePreferences() }
            }
        case let (.notificationsEnabled, .boolean(enabled)):
            guard enabled else {
                await self.deactivateNotifications(appModel: appModel, isCurrent: isCurrent)
                return Result()
            }
            let status = await self.enableNotifications(
                confirmDisclosure: { await confirm(.notificationEnrollment) }, isCurrent: isCurrent)
            return Result(notificationStatus: status)
        case let (.cameraEnabled, .boolean(enabled)):
            UserDefaults.standard.set(enabled, forKey: "camera.enabled")
            return Result(registrationChanged: true)
        case let (.keepAwakeEnabled, .boolean(enabled)):
            UserDefaults.standard.set(enabled, forKey: "screen.preventSleep")
        case let (.healthSummaryEnabled, .boolean(enabled)):
            if enabled {
                try await HealthAuthorization.enable(isCurrent: isCurrent)
            } else {
                HealthAuthorization.disable()
            }
            return Result(registrationChanged: true)
        case let (.wakeEnabled, .boolean(enabled)): appModel.setVoiceWakeEnabled(enabled)
        case let (.talkEnabled, .boolean(enabled)): appModel.setTalkEnabled(enabled)
        case let (.talkButtonEnabled, .boolean(enabled)):
            UserDefaults.standard.set(enabled, forKey: "talk.button.enabled")
        case let (.talkBackgroundEnabled, .boolean(enabled)):
            UserDefaults.standard.set(enabled, forKey: "talk.background.enabled")
        case let (.speakerphoneEnabled, .boolean(enabled)): appModel.setTalkSpeakerphoneEnabled(enabled)
        case let (.talkStartChimeEnabled, .boolean(enabled)):
            UserDefaults.standard.set(enabled, forKey: TalkChimePlayer.startPreferenceKey)
            return Result(registrationChanged: true)
        case let (.talkEndChimeEnabled, .boolean(enabled)):
            UserDefaults.standard.set(enabled, forKey: TalkChimePlayer.endPreferenceKey)
            return Result(registrationChanged: true)
        case let (.talkReplyChimeEnabled, .boolean(enabled)):
            UserDefaults.standard.set(enabled, forKey: TalkChimePlayer.replyPreferenceKey)
            return Result(registrationChanged: true)
        case let (.locationMode, .string(raw)):
            guard let mode = DeviceSettingsLocationMode(rawValue: raw) else { return Result() }
            return await Result(registrationChanged: self.applyLocationMode(
                mode.nativeMode,
                appModel: appModel,
                isCurrent: isCurrent))
        default:
            // Precision is system-owned on iOS; unsupported platform settings only republish current state.
            break
        }
        return Result()
    }

    static func requestPermission(
        _ permission: DeviceSettingsPermission,
        appModel: NodeAppModel,
        permissions: IOSDeviceSettingsPermissions,
        confirm: @MainActor (IOSDeviceSettingsConsent) async -> Bool,
        isCurrent: @escaping @MainActor @Sendable () -> Bool) async throws -> Result
    {
        guard !Task.isCancelled, isCurrent() else { return Result() }
        switch permission {
        case .notifications:
            let status = await IOSDeviceSettingsActions.requestNotificationPermission(
                confirmDisclosure: { await confirm(.notificationEnrollment) },
                isCurrent: isCurrent)
            return Result(notificationStatus: status)
        case .location:
            let mode = self.locationMode == .off ? .whileUsing : self.locationMode
            _ = await appModel.requestLocationPermissions(mode: mode, isCurrent: isCurrent)
            return Result(registrationChanged: true)
        default:
            try await permissions.request(permission, isCurrent: isCurrent)
            return Result(registrationChanged: [
                .camera,
                .microphone,
                .speechRecognition,
                .contacts,
                .calendars,
                .reminders,
                .photos,
            ]
                .contains(permission))
        }
    }

    private static var locationMode: OpenClawLocationMode {
        UserDefaults.standard.string(forKey: "location.enabledMode")
            .flatMap(OpenClawLocationMode.init(rawValue:)) ?? .off
    }

    static func applyLocationMode(
        _ mode: OpenClawLocationMode,
        appModel: NodeAppModel,
        isCurrent: @MainActor () -> Bool = { true }) async -> Bool
    {
        guard !Task.isCancelled, isCurrent() else { return false }
        let granted = await appModel.requestLocationPermissions(mode: mode, isCurrent: isCurrent)
        guard granted, !Task.isCancelled, isCurrent() else { return false }
        UserDefaults.standard.set(mode.rawValue, forKey: "location.enabledMode")
        return true
    }

    static func deactivateNotifications(
        appModel: NodeAppModel,
        isCurrent: @MainActor () -> Bool) async
    {
        guard !Task.isCancelled, isCurrent() else { return }
        UserDefaults.standard.set(false, forKey: NotificationServingPreference.storageKey)
        UIApplication.shared.unregisterForRemoteNotifications()
        await appModel.retryNotificationRegistration(shouldContinue: { true })
    }

    private static func enableNotifications(
        openSettingsWhenDenied: Bool = true,
        confirmDisclosure: @MainActor () async -> Bool,
        isCurrent: @escaping @MainActor @Sendable () -> Bool = { true }) async -> UNAuthorizationStatus?
    {
        guard !Task.isCancelled, isCurrent() else { return nil }
        guard await self.prepareNotificationEnrollment(
            confirmDisclosure: confirmDisclosure,
            isCurrent: isCurrent)
        else { return nil }
        let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        guard !Task.isCancelled, isCurrent() else { return nil }
        if status == .notDetermined {
            return await self.authorizeNotifications(isCurrent: isCurrent)
        }
        UserDefaults.standard.set(true, forKey: NotificationServingPreference.storageKey)
        self.registerForRemoteNotificationsIfEnrollmentReady(status: status)
        if openSettingsWhenDenied, !SettingsNotificationStatus(status).allowsNotifications {
            _ = await self.openNotificationSettings()
            return nil
        }
        return status
    }

    static func activateNativeNotifications(
        authorization: UNAuthorizationStatus,
        confirmDisclosure: @MainActor () async -> Bool,
        isCurrent: @escaping @MainActor @Sendable () -> Bool) async -> UNAuthorizationStatus?
    {
        guard !Task.isCancelled, isCurrent() else { return nil }
        var status = authorization
        if status == .notDetermined {
            guard let requestedStatus = await authorizeNotifications(
                enableServing: false, isCurrent: isCurrent)
            else { return nil }
            status = requestedStatus
        }
        guard SettingsNotificationStatus(status).allowsNotifications else { return status }
        return await self.enableNotifications(
            openSettingsWhenDenied: false, confirmDisclosure: confirmDisclosure, isCurrent: isCurrent)
    }

    static func openNotificationSettings() async -> Bool {
        guard !Task.isCancelled,
              let url = URL(string: UIApplication.openNotificationSettingsURLString)
        else { return false }
        return await UIApplication.shared.open(url)
    }

    static func requestNotificationPermission(
        confirmDisclosure: @MainActor () async -> Bool,
        isCurrent: @escaping @MainActor @Sendable () -> Bool = { true }) async -> UNAuthorizationStatus?
    {
        guard await self.prepareNotificationEnrollment(
            confirmDisclosure: confirmDisclosure,
            isCurrent: isCurrent)
        else { return nil }
        return await self.authorizeNotifications(isCurrent: isCurrent)
    }

    static func registerForRemoteNotificationsIfEnrollmentReady(status: UNAuthorizationStatus) {
        guard NotificationServingPreference.isEnabled(),
              !PushBuildConfig.current.usesOpenClawHostedRelay || PushEnrollmentConsent.disclosureAccepted,
              SettingsNotificationStatus(status).allowsNotifications
        else { return }
        #if DEBUG
        NotificationDeliveryInputs.tokenRequestedAgain = true
        #endif
        UIApplication.shared.registerForRemoteNotifications()
    }

    private static func prepareNotificationEnrollment(
        confirmDisclosure: @MainActor () async -> Bool,
        isCurrent: @MainActor () -> Bool) async -> Bool
    {
        guard !Task.isCancelled, isCurrent() else { return false }
        if PushBuildConfig.current.usesOpenClawHostedRelay, !PushEnrollmentConsent.disclosureAccepted {
            guard await confirmDisclosure(), !Task.isCancelled, isCurrent() else { return false }
            PushEnrollmentConsent.markDisclosureAccepted()
        }
        return true
    }

    private static func authorizeNotifications(
        enableServing: Bool = true,
        isCurrent: @escaping @MainActor @Sendable () -> Bool) async -> UNAuthorizationStatus?
    {
        guard !Task.isCancelled, isCurrent() else { return nil }
        let center = UNUserNotificationCenter.current()
        let granted = await PermissionRequestBridge.awaitRequest(isCurrent: isCurrent) { completion in
            center.requestAuthorization(options: [.alert, .badge, .sound]) { granted, _ in completion(granted) }
        }
        guard !Task.isCancelled, isCurrent() else { return nil }
        let status = await center.notificationSettings().authorizationStatus
        guard !Task.isCancelled, isCurrent() else { return nil }
        if enableServing {
            UserDefaults.standard.set(
                granted && SettingsNotificationStatus(status).allowsNotifications,
                forKey: NotificationServingPreference.storageKey)
            self.registerForRemoteNotificationsIfEnrollmentReady(status: status)
        }
        return status
    }
}
