import Foundation

struct SessionNavigationDeepLink: Equatable {
    static let defaultsKey = "openclaw.sessionNavigationKey"

    let sessionKey: String
    private let navigationKey: String?

    init?(url: URL) {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              ["openclaw", "openclaw-debug"].contains(components.scheme?.lowercased() ?? ""),
              components.host?.lowercased() == "session",
              components.percentEncodedPath.isEmpty,
              components.user == nil, components.password == nil,
              components.port == nil, components.fragment == nil,
              let items = components.queryItems,
              Set(items.map(\.name)).count == items.count,
              items.allSatisfy({ ["sessionKey", "navigationKey"].contains($0.name) }),
              let key = items.first(where: { $0.name == "sessionKey" })?.value,
              key.utf8.count <= 512,
              key == key.trimmingCharacters(in: .whitespacesAndNewlines),
              key.rangeOfCharacter(from: .controlCharacters) == nil,
              let owner = key.range(of: #"\Aagent:[a-z0-9][a-z0-9_-]{0,63}:"#,
                                    options: .regularExpression)
        else { return nil }
        let segments = key[owner.upperBound...].split(separator: ":", omittingEmptySubsequences: false)
        guard !segments.isEmpty, segments.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." })
        else { return nil }
        let supplied = items.first(where: { $0.name == "navigationKey" })
        if let supplied, !Self.isNavigationKey(supplied.value) { return nil }
        self.sessionKey = key
        self.navigationKey = supplied?.value
    }

    func allowsUnattended(configuredKey: String?, agentKey: String?) -> Bool {
        guard let navigationKey, navigationKey == configuredKey else { return false }
        return navigationKey != agentKey
    }

    private static func isNavigationKey(_ value: String?) -> Bool {
        value?.range(of: #"\A[0-9a-f]{64}\z"#, options: .regularExpression) != nil
    }
}
