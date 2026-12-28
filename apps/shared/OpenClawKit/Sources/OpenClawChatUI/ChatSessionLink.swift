import Foundation

/// The session URL grammar used by the Control UI and the Gateway's sessionLinkRule.
public struct OpenClawChatSessionLink: Hashable, Sendable {
    public enum Reference: Hashable, Sendable {
        case main
        case key(String)
        case slug(key: String, slug: String)
        case short(key: String, id: String, slugHint: String?)
    }

    public enum Destination: String, Sendable { case chat, dashboard }

    public let destination: Destination
    public let agentID: String
    public let reference: Reference

    public static func parse(
        _ url: URL, context: OpenClawChatSourceContext?, mainKey: String = "main") -> Self?
    {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        if parts.scheme?.lowercased() == "agent" { return self.key(url.absoluteString) }
        if parts.scheme != nil || parts.host != nil {
            guard let context, [context.gatewayURL, context.publicOrigin].compactMap(\.self).contains(where: {
                Self.sameOrigin(url, $0)
            }) else { return nil }
        }
        let mount = (context?.basePath ?? "").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let prefix = mount.isEmpty ? "/" : "/\(mount)/"
        var path = parts.percentEncodedPath
        guard path.hasPrefix(prefix) else { return nil }
        path.removeFirst(prefix.count)
        if path.hasSuffix("/") { path.removeLast() }
        let segments = path.components(separatedBy: "/")
        guard let destination = segments.first.flatMap(Destination.init(rawValue:)) else { return nil }
        if segments.count == 1 {
            guard let raw = parts.queryItems?.first(where: { $0.name == "session" })?.value,
                  let key = Self.key(raw) else { return nil }
            return Self(destination: destination, agentID: key.agentID, reference: key.reference)
        }
        guard let agent = decode(segments[1])?.lowercased(), !agent.contains(":") else { return nil }
        guard segments.count > 2 else { return Self(destination: destination, agentID: agent, reference: .main) }
        let literal = segments[2] == "~key"
        let rest = segments.dropFirst(literal ? 3 : 2)
        let decoded = rest.compactMap(Self.decode)
        guard !decoded.isEmpty, decoded.count == rest.count else { return nil }
        let key = "agent:\(agent):" + decoded.joined(separator: ":")
        guard !literal, decoded.count == 1, let slug = decoded.first,
              !["main", "global", "boot", "sessions", mainKey.lowercased()].contains(slug.lowercased())
        else { return Self(destination: destination, agentID: agent, reference: .key(key)) }
        let id = String(slug.split(separator: "-", omittingEmptySubsequences: false).last ?? "").lowercased()
        if (8...32).contains(id.count), id.allSatisfy({ $0.isASCII && $0.isHexDigit }) {
            let hint = slug.dropLast(id.count).trimmingCharacters(in: CharacterSet(charactersIn: "-"))
            return Self(
                destination: destination,
                agentID: agent,
                reference: .short(key: key, id: id, slugHint: hint.isEmpty ? nil : hint))
        }
        return Self(destination: destination, agentID: agent, reference: .slug(key: key, slug: slug))
    }

    static func markdown(title: String, key: String, basePath: String) -> String {
        let label = title.replacing(/[\r\n]+/, with: " ")
            .replacing(/[!-\/:-@\[-`{-~]/) { "\\\($0.output)" }
            .replacing("\\[", with: "&#91;").replacing("\\(", with: "&#40;")
        let allowed = CharacterSet(
            charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789:-._*")
        let session = key.addingPercentEncoding(withAllowedCharacters: allowed) ?? key
        let mount = basePath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return "[\(label)](\(mount.isEmpty ? "" : "/\(mount)")/chat?session=\(session))"
    }

    static func key(_ raw: String) -> Self? {
        let parts = raw.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0].lowercased() == "agent", !parts[1].isEmpty, !parts[2].isEmpty,
              !raw.contains(where: \.isWhitespace) else { return nil }
        return Self(destination: .chat, agentID: parts[1].lowercased(), reference: .key(raw))
    }

    private static func decode(_ segment: String) -> String? {
        guard !segment.isEmpty else { return nil }
        if segment == "~dot" { return "." }
        if segment == "~dotdot" { return ".." }
        return (segment.hasPrefix("~~") ? String(segment.dropFirst()) : segment).removingPercentEncoding
    }

    private static func sameOrigin(_ url: URL, _ origin: URL) -> Bool {
        let scheme = url.scheme?.lowercased()
        let port = scheme == "https" ? 443 : 80
        return (scheme == "http" || scheme == "https") && scheme == origin.scheme?.lowercased() &&
            url.host?.lowercased() == origin.host?.lowercased() && (url.port ?? port) == (origin.port ?? port)
    }
}
