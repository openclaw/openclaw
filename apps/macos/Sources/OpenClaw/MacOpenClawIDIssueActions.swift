import AppKit
import OpenClawKit

/// Runs an OpenClaw ID issue's action the same way from Settings, the dashboard and the status menu.
@MainActor
enum MacOpenClawIDIssueActions {
    static func perform(_ action: MacOpenClawIDConnectionIssue.Action, over window: NSWindow? = nil) {
        let store = MacOpenClawIDDeviceStore.shared
        switch action {
        case .signInAgain: self.signInAgain(over: window)
        case .reconnect, .checkAccess: MacOpenClawIDSignInPresenter.shared.present(.reconnect)
        case .viewRequest, .connectAnother: MacOpenClawIDSignInPresenter.shared.present()
        case .resumeTools: MacOpenClawIDSignInPresenter.shared.presentTools()
        case .declineTools: store.reconnect.setToolsOffer(hostname: nil)
        case .tryAgain: self.tryAgain()
        case .removePairing: self.confirmRemoval(store: store, over: window)
        case .update:
            guard !DashboardManager.shared.checkForUpdates() else { return }
            self.alert(
                String(localized: "Updates aren’t available in this build"),
                String(localized: "Install the latest OpenClaw release, then open it again."),
                over: window)
        }
    }

    private static func tryAgain() {
        MacOpenClawIDOperatorRoute.shared.stop()
        MacNodeModeCoordinator.shared.refresh()
        Task { await GatewayEndpointStore.shared.refresh() }
    }

    private static func signInAgain(over window: NSWindow?) {
        Task { @MainActor in
            do {
                try await MacOpenClawIDDeviceStore.shared.signInAgain()
            } catch {
                guard let message = MacOpenClawIDConnectionIssue.signInFailure(error) else { return }
                self.alert(String(localized: "Couldn’t Sign In"), message, over: window)
            }
        }
    }

    private static func confirmRemoval(store: MacOpenClawIDDeviceStore, over window: NSWindow?) {
        guard let device = store.load(), store.reconnect.retirement(of: device) != nil else {
            AppNavigationActions.openConnection()
            return
        }
        let alert = NSAlert()
        alert.messageText = Self.removalTitle(claw: device.hostname)
        alert.informativeText = Self.removalMessage
        alert.addButton(withTitle: String(localized: "Remove"))
        alert.addButton(withTitle: String(localized: "Cancel"))
        AppActivation.shared.presentAlert(alert, over: window) { response in
            guard response == .alertFirstButtonReturn else { return }
            Task { @MainActor in await store.removeRetired(device) }
        }
    }

    static func removalTitle(claw: String) -> String {
        String(format: String(localized: "Remove the saved pairing for %@?"), claw)
    }

    static var removalMessage: String {
        String(localized: """
        This only removes the saved pairing on this Mac. The claw’s earlier identity is already gone, so \
        nothing changes on the claw.
        """)
    }

    private static func alert(_ title: String, _ message: String, over window: NSWindow?) {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = title
        alert.informativeText = message
        AppActivation.shared.presentAlert(alert, over: window)
    }
}
