import Foundation
import OpenClawKit
import UIKit

enum IOSDeviceSettingsConsent: Equatable {
    case voiceWake
    case camera
    case healthSummary
    case locationAlways
    case notificationEnrollment

    static func required(
        for key: DeviceSettingKey,
        value: DeviceSettingValue,
        locationMode: OpenClawLocationMode) -> Self?
    {
        switch (key, value) {
        case (.wakeEnabled, .boolean(true)): .voiceWake
        case (.cameraEnabled, .boolean(true)): .camera
        case (.healthSummaryEnabled, .boolean(true)): .healthSummary
        case (.locationMode, .string("always")) where locationMode != .always: .locationAlways
        default: nil
        }
    }

    var title: String {
        switch self {
        case .voiceWake: String(localized: "Enable continuous microphone listening?")
        case .camera: String(localized: "Allow OpenClaw to use this device's camera?")
        case .healthSummary: String(localized: "Share Apple Health summaries with OpenClaw?")
        case .locationAlways: String(localized: "Allow location access at any time?")
        case .notificationEnrollment: String(localized: "Enable OpenClaw Hosted Push Relay?")
        }
    }

    var detail: String {
        switch self {
        case .voiceWake:
            String(localized: "Voice Wake will continuously listen for wake phrases through this device's microphone.")
        case .camera:
            String(
                localized: """
                OpenClaw can request photos and video from this device's camera, subject to iOS permission.
                """)
        case .healthSummary:
            String(localized: """
            OpenClaw reads steps, sleep, resting heart rate, and workouts from Apple Health only when a summary is \
            requested. Only the aggregate leaves this device through OpenClaw to your configured AI provider; \
            raw samples stay on this device and results may remain in chat history.
            """)
        case .locationAlways:
            String(localized: "OpenClaw can request this device's location even when the app isn’t in use.")
        case .notificationEnrollment:
            String(localized: "Enabling this sends delivery data through OpenClaw's hosted push relay.")
        }
    }
}

@MainActor
final class IOSDeviceSettingsConsentPresenter {
    private var alert: UIAlertController?
    private var continuation: CheckedContinuation<Bool, Never>?

    func confirm(_ consent: IOSDeviceSettingsConsent, from webView: UIView?) async -> Bool {
        await self.confirm(
            title: consent.title,
            detail: consent.detail,
            declineLabel: String(localized: "Cancel"),
            acceptLabel: String(localized: "Allow"),
            from: webView?.window)
    }

    /// Nil when nothing was asked, so the caller can ask again later.
    func confirmDictationDownload(_ pack: DictationPack, languageID: String) async -> Bool? {
        let window = UIApplication.shared.connectedScenes
            .compactMap { ($0 as? UIWindowScene)?.keyWindow }.first
        guard window != nil else { return nil }
        let accepted = await withTaskCancellationHandler {
            await self.confirm(
                title: String(localized: "Dictate on this device?"),
                detail: pack.offerText(localeID: languageID),
                declineLabel: String(localized: "Not now"),
                acceptLabel: String(localized: "Download"),
                prefersAccept: true,
                from: window)
        } onCancel: {
            Task { @MainActor in self.cancel() }
        }
        return Task.isCancelled ? nil : accepted
    }

    private func confirm(
        title: String,
        detail: String,
        declineLabel: String,
        acceptLabel: String,
        prefersAccept: Bool = false,
        from window: UIWindow?) async -> Bool
    {
        guard !Task.isCancelled, self.alert == nil, var presenter = window?.rootViewController else { return false }
        while let presented = presenter.presentedViewController {
            presenter = presented
        }
        guard !presenter.isBeingDismissed else { return false }
        // UIAlertController owns system typography and keyboard-default behavior for native consent.
        let alert = UIAlertController(title: title, message: detail, preferredStyle: .alert)
        let cancel = UIAlertAction(title: declineLabel, style: .cancel) { [weak self, weak alert] _ in
            guard let self, self.alert === alert else { return }
            self.complete(false)
        }
        alert.addAction(cancel)
        let accept = UIAlertAction(title: acceptLabel, style: .default) { [weak self, weak alert] _ in
            guard let self, self.alert === alert else { return }
            self.complete(true)
        }
        alert.addAction(accept)
        alert.preferredAction = prefersAccept ? accept : cancel
        self.alert = alert
        return await withCheckedContinuation { continuation in
            self.continuation = continuation
            presenter.present(alert, animated: true)
        }
    }

    func cancel() {
        self.alert?.dismiss(animated: false)
        self.complete(false)
    }

    private func complete(_ allowed: Bool) {
        let continuation = self.continuation
        self.continuation = nil
        self.alert = nil
        continuation?.resume(returning: allowed)
    }
}
