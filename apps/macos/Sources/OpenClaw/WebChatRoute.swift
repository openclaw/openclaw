import Foundation
import OpenClawKit

struct WebChatRoute: Equatable, Sendable {
    let sessionKey: String
    let agentID: String?

    init(sessionKey: String, agentID: String?) {
        self.sessionKey = sessionKey
        self.agentID = Self.normalizedAgentID(agentID)
    }

    func replacingSessionKey(_ sessionKey: String) -> Self {
        Self(sessionKey: sessionKey, agentID: self.agentID)
    }

    static func normalizedAgentID(_ agentID: String?) -> String? {
        let normalized = agentID?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return normalized?.isEmpty == false ? normalized : nil
    }
}

extension WebChatRoute {
    /// Native windows run without the Control UI service worker, so they apply its rule: the
    /// Gateway serves a bare chat document as the public reader, and a chat route whose query
    /// holds only return hints enters the signed-in app through the protected session entry.
    @MainActor
    static func documentURL(for url: URL, baseURL: URL) -> URL {
        guard ControlUIDocumentHost.isTrustedLinkSource(url, dashboardURL: baseURL),
              let path = ControlUIDocumentHost.appPath(
                  fromDocumentPath: url.path(percentEncoded: true), baseURL: baseURL),
              path.hasPrefix("/chat/"), path != "/chat/",
              let route = URLComponents(url: url, resolvingAgainstBaseURL: false),
              route.queryItems?.allSatisfy({ Self.returnPathQueryKeys.contains($0.name) }) != false,
              let entry = self.sessionEntryURL(route: route, baseURL: baseURL)
        else { return url }
        return entry
    }

    private static let returnPathQueryKeys: Set = [
        "dashboard", "draft", "openclaw_mount_recovery",
        "__openclawSessionFacePreference", "__openclawSessionKey", "__openclawComposerFocus",
    ]

    private static func sessionEntryURL(route: URLComponents, baseURL: URL) -> URL? {
        guard let entry = DashboardRouteMap.dashboardURL(
            byAppendingSameAppPath: "/__openclaw__/session-entry", to: baseURL),
            var components = URLComponents(url: entry, resolvingAgainstBaseURL: false)
        else { return nil }
        let search = route.percentEncodedQuery.map { "?" + $0 } ?? ""
        components.queryItems = [.init(name: "path", value: route.percentEncodedPath + search)]
        // URLSearchParams decodes '+' as a space; Foundation leaves it literal.
        components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        // The Gateway rejects '#' in the return path; the app shell restores the outer hash.
        components.percentEncodedFragment = route.percentEncodedFragment
        return components.url
    }

    static func documentURL(sessionKey: String, agentID: String?, draft: String?, baseURL: URL) -> URL? {
        guard let path = self.dashboardPath(sessionKey: sessionKey, agentID: agentID),
              let destination = DashboardRouteMap.dashboardURL(byAppendingSameAppPath: path, to: baseURL),
              var route = URLComponents(url: destination, resolvingAgainstBaseURL: false)
        else { return nil }
        // Canonical /chat URLs are public documents. Bootstrap the private app
        // shell first; its WebSocket still requires the native signing bridge.
        route.queryItems = draft.flatMap { $0.isEmpty ? nil : [.init(name: "draft", value: $0)] }
        route.percentEncodedQuery = route.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return self.sessionEntryURL(route: route, baseURL: baseURL)
    }

    static func dashboardPath(sessionKey: String, agentID: String?) -> String? {
        let key = sessionKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let explicitAgent = Self.normalizedAgentID(agentID)
        if key.lowercased() == "main" || key.lowercased() == "global" {
            return explicitAgent.map { "/chat/" + Self.encodedSessionSegment($0) }
        }
        let parts = key.components(separatedBy: ":")
        let agent: String
        let rest: [String]
        if parts.first?.lowercased() == "agent" {
            guard parts.count >= 3, let parsedAgent = Self.normalizedAgentID(parts[1]) else { return nil }
            agent = parsedAgent
            rest = Array(parts.dropFirst(2))
        } else if let explicitAgent {
            agent = explicitAgent
            rest = parts
        } else {
            return nil
        }
        guard !rest.contains(where: \.isEmpty) else { return nil }
        // Qualified global is a literal session; only main aliases the agent home.
        if rest.count == 1, rest[0].lowercased() == "main" {
            return "/chat/" + Self.encodedSessionSegment(agent)
        }
        // The Control UI exact-key grammar uses ~key for a single literal rest
        // segment; it must never be mistaken for a display slug or short UUID.
        let suffix = (rest.count == 1 ? ["~key"] : []) + rest.map(Self.encodedSessionSegment)
        return (["", "chat", Self.encodedSessionSegment(agent)] + suffix).joined(separator: "/")
    }

    static func dashboardSearch(draft: String?, focusComposer: Bool = false) -> String? {
        let draft = draft?.isEmpty == false ? draft : nil
        guard draft != nil || focusComposer else { return nil }
        var query = URLComponents()
        query.queryItems = (draft.map { [URLQueryItem(name: "draft", value: $0)] } ?? []) +
            [URLQueryItem(name: "__openclawComposerFocus", value: "1")]
        // URLSearchParams decodes '+' as a space; Foundation leaves it literal.
        return query.percentEncodedQuery.map { "?" + $0.replacingOccurrences(of: "+", with: "%2B") }
    }

    private static func encodedSessionSegment(_ value: String) -> String {
        if value == "." { return "~dot" }
        if value == ".." { return "~dotdot" }
        let encoded = value.addingPercentEncoding(withAllowedCharacters:
            CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_~"))!
        return encoded.hasPrefix("~") ? "~" + encoded : encoded
    }
}
