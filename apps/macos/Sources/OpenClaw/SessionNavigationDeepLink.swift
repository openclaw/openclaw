import Foundation

/// A Mac-only navigation intent. This link carries neither credentials nor an agent command.
struct SessionNavigationDeepLink: Equatable {
    let sessionKey: String

    init?(url: URL) {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              ["openclaw", "openclaw-debug"].contains(components.scheme?.lowercased() ?? ""),
              components.host?.lowercased() == "session",
              components.percentEncodedPath.isEmpty,
              components.user == nil, components.password == nil,
              components.port == nil, components.fragment == nil,
              let items = components.queryItems, items.count == 1,
              items[0].name == "sessionKey", let key = items[0].value,
              key.utf8.count <= 512,
              key.range(of: #"\Aagent:[a-z0-9][a-z0-9_-]*(?::[a-zA-Z0-9_~-][a-zA-Z0-9_.~-]*)+\z"#,
                        options: .regularExpression) != nil
        else { return nil }
        self.sessionKey = key
    }
}
