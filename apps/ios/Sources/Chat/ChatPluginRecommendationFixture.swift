#if DEBUG
import Foundation
import OpenClawChatUI
import OpenClawProtocol
import UIKit

@MainActor
enum ChatPluginRecommendationFixture {
    private static var installed = false

    static func connection() -> ChatPluginCatalogConnection? {
        let args = ProcessInfo.processInfo.arguments
        guard args.contains("--openclaw-clawhub-fixture") else { return nil }
        let admin = !args.contains("--openclaw-clawhub-read-only")
        let refreshFails = args.contains("--openclaw-clawhub-refresh-fails")
        let access = OpenClawSessionMenuConnection(
            methods: ["plugins.catalog.get", "plugins.install"],
            scopes: [admin ? "operator.admin" : "operator.read"],
            isCurrent: { true },
            request: { request in
                switch request.method {
                case "plugins.catalog.get":
                    let id = request.params["id"]?.value as? String
                    let entries = [
                        "ch_github": ("GitHub", "@openclaw", "Follow issues and pull requests from your chat."),
                        "ch_notes": ("Release Notes", "@studio", "Draft release notes from project updates."),
                        "ch_slack": ("Slack", "@openclaw", "Share release updates with your team."),
                    ]
                    guard let id,
                          let (name, author, summary) = entries[id] else { throw URLError(.resourceUnavailable) }
                    if refreshFails, id == "ch_github", self.installed { throw URLError(.timedOut) }
                    let installed = id == "ch_slack" || (id == "ch_github" && self.installed)
                    return try JSONSerialization.data(withJSONObject: [
                        "plugin": [
                            "id": id,
                            "catalog": [
                                "name": name,
                                "author": author,
                                "summary": summary,
                                "official": id != "ch_notes",
                            ],
                            "local": ["installed": installed, "action": installed ? "manage" : "install"],
                        ],
                        "detail": ["packageName": id, "selectedRelease": ["version": "1.2.0"]],
                    ])
                case "plugins.install" where admin && request.params["packageName"]?.value as? String == "ch_github" &&
                    request.params["version"]?.value as? String == "1.2.0":
                    try await Task.sleep(for: .seconds(2))
                    self.installed = true
                    return Data(#"{"ok":true,"restartRequired":false}"#.utf8)
                default:
                    throw OpenClawChatTransportSendError.notDispatched
                }
            })
        return ChatPluginCatalogConnection(connection: access) { listing in
            // One listing has artwork and the others keep the neutral symbol.
            guard listing.plugin.id == "ch_slack" else { return nil }
            return UIGraphicsImageRenderer(size: CGSize(width: 64, height: 64)).pngData { context in
                OpenClawBrand.uiAccent.setFill()
                context.fill(CGRect(x: 0, y: 0, width: 64, height: 64))
            }
        }
    }
}
#endif
