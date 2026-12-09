import Foundation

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
              key == key.trimmingCharacters(in: .whitespacesAndNewlines),
              key.rangeOfCharacter(from: .controlCharacters) == nil,
              let owner = key.range(of: #"\Aagent:[a-z0-9][a-z0-9_-]{0,63}:"#,
                                    options: .regularExpression)
        else { return nil }
        let segments = key[owner.upperBound...].split(separator: ":", omittingEmptySubsequences: false)
        guard !segments.isEmpty, segments.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." })
        else { return nil }
        self.sessionKey = key
    }
}
