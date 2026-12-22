import Foundation
import OpenClawKit
import WebKit

extension ControlUIDocumentHost {
    func installDocumentScripts() {
        self.installWindowChromeScript()
        let config = self.webView.configuration
        guard !config.websiteDataStore.isPersistent else { return }
        let script = "window.__OPENCLAW_TEMPORARY_WEBKIT_STORAGE__ = true;"
        config.userContentController.addUserScript(WKUserScript(
            source: Self.scopedDashboardScript(script, url: self.currentURL),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true))
    }

    func installNativeAuthScript() {
        let controller = self.webView.configuration.userContentController
        // WebKit only supports removing all scripts. Preserve other capabilities
        // and replace this owner's exact projection, including after disconnect.
        let scripts = controller.userScripts.filter { $0 !== self.nativeAuthScript }
        controller.removeAllUserScripts()
        for script in scripts {
            controller.addUserScript(script)
        }
        self.nativeAuthScript = Self.installNativeAuthScript(
            into: controller, url: self.currentURL, auth: self.auth)
    }

    private static func installNativeAuthScript(
        into userContentController: WKUserContentController,
        url: URL,
        auth: DashboardWindowAuth) -> WKUserScript?
    {
        var payload: [String: Any]
        switch auth {
        case .unauthenticated:
            return nil
        case let .nativeDevice(gatewayURL, _, _, credentials):
            payload = credentials ?? [:]
            payload["gatewayUrl"] = gatewayURL
            // Released UI must not prefer an earlier token over the accepted password.
            if payload["password"] != nil { payload["token"] = NSNull() }
            if credentials == nil {
                payload["token"] = NSNull()
                payload["password"] = NSNull()
            }
            // Released UI consumes shared fields; current UI uses the native signer.
            payload["nativeConnectAuth"] = true
        case let .browserIdentity(gatewayURL):
            // Explicit absence retires an earlier shared login at this browser origin.
            payload = ["gatewayUrl": gatewayURL, "token": NSNull(), "password": NSNull()]
        }
        guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return nil }
        let json = String(bytes: data, encoding: .utf8)!
        let script = """
        (() => {
          try {
            Object.defineProperty(window, "__OPENCLAW_NATIVE_CONTROL_AUTH__", {
              value: \(json),
              configurable: true,
            });
          } catch {}
        })();
        """
        let userScript = WKUserScript(
            source: Self.scopedDashboardScript(script, url: url),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true)
        userContentController.addUserScript(userScript)
        return userScript
    }

    /// The dashboard can visit its identity provider. Recheck in JavaScript,
    /// where execution occurs, so queued evaluations cannot disclose native data after a redirect.
    static func scopedDashboardScript(_ script: String, url: URL) -> String {
        """
        (() => {
          if (location.protocol !== "http:" && location.protocol !== "https:") return;
          if (location.origin !== \(WebViewJavaScriptSupport.jsValue(self.originString(for: url)))) return;
          const allowedPath = \(WebViewJavaScriptSupport.jsValue(self.allowedPath(for: url)));
          if (allowedPath !== "/" && !location.pathname.startsWith(allowedPath)) return;
          \(script)
        })();
        """
    }

    static func originString(for url: URL) -> String {
        guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased() else { return "" }
        let hostPart = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        var out = "\(scheme)://\(hostPart)"
        // Browsers omit default ports even when a saved native profile makes them explicit.
        if let port = url.port, port != defaultPort(for: scheme) {
            out += ":\(port)"
        }
        return out
    }

    static func allowedPath(for url: URL) -> String {
        // Match location.pathname; URL.path decodes escapes and removes the mount's trailing slash.
        let path = url.path(percentEncoded: true).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !path.isEmpty else { return "/" }
        return path.hasSuffix("/") ? path : path + "/"
    }
}
