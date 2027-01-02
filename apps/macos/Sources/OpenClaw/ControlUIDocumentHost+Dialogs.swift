import AppKit
import UniformTypeIdentifiers
import WebKit

extension ControlUIDocumentHost {
    static func mediaCaptureDecision(
        _ decision: WKPermissionDecision,
        launchPlan: AppLaunchRuntimePlan = .current) -> WKPermissionDecision
    {
        guard decision == .prompt, !launchPlan.allowsActivation else { return decision }
        PermissionManager.reportDeferredRequest()
        return .deny
    }

    func confirm(
        message: String,
        host: String?,
        parent: NSWindow?,
        completionHandler: @escaping @MainActor @Sendable (Bool) -> Void)
    {
        let alert = Self.makeJavaScriptConfirmAlert(
            message: message,
            host: host)
        AppActivation.shared.presentAlert(alert, over: parent) { response in
            completionHandler(Self.javaScriptConfirmResult(for: response))
        }
    }

    static func openPanel(
        parameters: WKOpenPanelParameters,
        parent: NSWindow?,
        completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void)
    {
        guard AppLaunchRuntimePlan.current.allowsActivation else {
            Logger(subsystem: "ai.openclaw", category: "browser").warning(
                "File selection deferred by --no-activate. Relaunch without the flag to choose a file.")
            completionHandler(nil)
            return
        }
        let panel = self.makeOpenPanel(parameters: parameters)
        if let window = parent {
            panel.beginSheetModal(for: window) { response in
                completionHandler(response == .OK ? panel.urls : nil)
            }
            return
        }
        panel.begin { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    static func makeOpenPanel(parameters: WKOpenPanelParameters) -> NSOpenPanel {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.resolvesAliases = true
        panel.allowedContentTypes = self.acceptedContentTypes(for: parameters)
        return panel
    }

    /// WebKit resolves the input's `accept` attribute but exposes the result only through this private property.
    /// An empty result leaves the panel unrestricted.
    private static func acceptedContentTypes(for parameters: WKOpenPanelParameters) -> [UTType] {
        let key = "_allowedFileExtensions"
        guard parameters.responds(to: NSSelectorFromString(key)),
              let extensions = parameters.value(forKey: key) as? [String]
        else { return [] }
        return extensions.compactMap { UTType(filenameExtension: $0) }
    }

    static func makeJavaScriptConfirmAlert(
        message: String,
        host: String?) -> NSAlert
    {
        let alert = NSAlert()
        alert.messageText = "OpenClaw"
        if let host, !host.isEmpty {
            alert.informativeText = "\(host) is asking:\n\n\(message)"
        } else {
            alert.informativeText = message
        }
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        return alert
    }

    static func javaScriptConfirmResult(
        for response: NSApplication.ModalResponse)
        -> Bool
    {
        response == .alertFirstButtonReturn
    }
}
