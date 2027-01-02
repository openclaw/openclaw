import AppKit

extension AppNavigationActions {
    /// Opens another window for the frontmost Gateway without showing the Gateway picker.
    static func newWindow() {
        let generation = self.presentationGeneration
        if let source = self.selectedGatewayTarget {
            self.openGateway(source, newWindow: true)
            return
        }
        Task { @MainActor in
            do {
                let entries = try await DashboardGatewayCatalog.loadEntries()
                guard generation == self.presentationGeneration else { return }
                guard !entries.isEmpty else {
                    AppNavigationActions.openConnection()
                    return
                }
                let preferred = MacGatewaySelectionPreferences.shared.target
                guard
                    let target = AppNavigationActions.newWindowTarget(
                        entries: entries, preferred: preferred)
                else { return }
                self.openGateway(target, newWindow: true)
            } catch {
                guard generation == self.presentationGeneration else { return }
                let alert = NSAlert(error: error)
                alert.messageText = "Could Not Open Gateway Window"
                AppActivation.shared.presentAlert(alert)
            }
        }
    }

    /// Resolves the fallback Gateway from the catalog: the preferred target when present, otherwise the first entry.
    static func newWindowTarget(
        entries: [DashboardGatewayEntry],
        preferred: DashboardGatewayTarget) -> DashboardGatewayTarget?
    {
        let preferredID = preferred.bridgeID
        let entry = entries.first { $0.id == preferredID } ?? entries.first
        return entry.flatMap { DashboardGatewayTarget(bridgeID: $0.id) }
    }

    /// Closes the focused window without first asking a hosted page to close a panel.
    static func closeWindow() {
        self.closeWindow(keyWindow: NSApp.keyWindow, mainWindow: NSApp.mainWindow)
    }

    static func closeWindow(keyWindow: NSWindow?, mainWindow: NSWindow?) {
        (keyWindow ?? mainWindow)?.performClose(nil)
    }
}
