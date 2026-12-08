from pathlib import Path
import os
p = Path('apps/ios/Tests/SettingsHubTests.swift')
s = p.read_text()
start = s.index('final class DashboardResponseFixture:')
end = s.index('private final class DashboardCookieFixtureNavigationDelegate', start)
f = s[start:end]
a = '        self.webView.load(URLRequest(url: self.url))'
assert f.count(a) == 1
mount = '''        let windows = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }
        let window = try #require(windows.first)
        self.webView.frame = window.bounds
        window.addSubview(self.webView)
        defer { self.webView.removeFromSuperview() }
'''
f = f.replace(a, (mount if os.environ['SIDE'] == 'mounted' else '') + '        print("DASHBOARD_COLD load", Date().timeIntervalSince1970)\n' + a)
f = f.replace('        let isMainFrame = navigationResponse.isForMainFrame', '        print("DASHBOARD_COLD response", (navigationResponse.response as? HTTPURLResponse)?.statusCode ?? -1)\n        let isMainFrame = navigationResponse.isForMainFrame')
f = f.replace('            decisionHandler(policy)', '            print("DASHBOARD_COLD policy", policy.rawValue)\n            decisionHandler(policy)')
for callback in ['didFinish', 'didFailProvisionalNavigation', 'didFail']:
    line = next(l for l in f.splitlines() if 'func webView(' in l and callback + ' ' in l)
    f = f.replace(line, line + '\n        print("DASHBOARD_COLD ' + callback + '")')
f = f.replace('        let text = try await self.webView.evaluateJavaScript', '        print("DASHBOARD_COLD evaluating")\n        let text = try await self.webView.evaluateJavaScript')
s = s[:start] + f + s[end:]
s = s.replace('        let text = try await fixture.load()\n        let visibleText', '        let text = try await fixture.load()\n        print("DASHBOARD_COLD returned", response.statusCode, response.mimeType, response.renders, fixture.compatibility.loadError as Any)\n        let visibleText')
s = s.replace('                    self.requestCount += 1', '''                    print("DASHBOARD_COLD request")
                    if ProcessInfo.processInfo.environment["DASHBOARD_PROOF_MODE"] == "reset" {
                        client.connection.forceCancel()
                        print("DASHBOARD_COLD reset")
                        return
                    }
                    self.requestCount += 1''')
s += '''
@Suite(.timeLimit(.minutes(10))) @MainActor
struct IsolatedDashboardColdControl {
    @Test func plain404() async throws {
        try await SettingsHubTests().__BT__settings Dashboard never renders a plain Gateway error body__BT__(
            response: (404, "text/plain", "Not Found", false))
    }
}
'''.replace('__BT__', chr(96))
p.write_text(s)
p = Path('apps/ios/Sources/Web/AuthenticatedControlUIWebView.swift')
s = p.read_text()
a = '        decisionHandler(.cancel)\n        embedCompatibility.loadError = .http(httpErrorStatus)'
assert s.count(a) == 1
s = s.replace(a, '''        let proofMode = ProcessInfo.processInfo.environment["DASHBOARD_PROOF_MODE"]
        if proofMode == "raw" {
            print("DASHBOARD_COLD intentionally allowing raw error")
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
        }
        embedCompatibility.loadError = .http(proofMode == "status" ? 503 : httpErrorStatus)''')
p.write_text(s)
