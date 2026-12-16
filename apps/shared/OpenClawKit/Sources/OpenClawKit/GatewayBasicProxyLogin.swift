import Foundation

/// A dedicated proxy login is separate from Gateway protocol credentials.
/// A removed password retains the account binding until Forget Gateway.
public struct GatewayBasicProxyLogin: Codable, Equatable, Sendable, CustomStringConvertible,
    CustomDebugStringConvertible
{
    public let destination: URL
    public let username: String
    public let password: String?

    public init(url: URL, username: String, password: String?) throws {
        self.destination = try Self.destination(for: url)
        guard !username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !username.contains(":"), !Self.hasControlCharacters(username),
              password.map({ !$0.isEmpty && !Self.hasControlCharacters($0) }) ?? true
        else { throw GatewayProxyLoginError.invalidCredentials }
        self.username = username
        self.password = password
    }

    public var description: String {
        "GatewayBasicProxyLogin(<redacted>)"
    }

    public var debugDescription: String {
        self.description
    }

    public static func destination(for url: URL) throws -> URL {
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              ["https", "wss"].contains(parts.scheme?.lowercased() ?? ""),
              let host = parts.host?.lowercased(), !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.port.map({ (1...65535).contains($0) }) ?? true,
              safePath(parts.percentEncodedPath)
        else { throw GatewayProxyLoginError.invalidDestination }
        parts.scheme = "https"
        parts.host = host
        if parts.port == 443 { parts.port = nil }
        if parts.percentEncodedPath.isEmpty { parts.percentEncodedPath = "/" }
        guard let result = parts.url else { throw GatewayProxyLoginError.invalidDestination }
        return result
    }

    public func contains(_ url: URL) -> Bool {
        Self.contains(url, destination: self.destination)
    }

    public static func contains(_ url: URL, destination: URL) -> Bool {
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              safePath(parts.percentEncodedPath)
        else { return false }
        parts.query = nil
        guard let resource = parts.url, let canonical = try? Self.destination(for: resource),
              canonical.host == destination.host,
              (canonical.port ?? 443) == (destination.port ?? 443)
        else { return false }
        let path = destination.path
        let mount = path.hasSuffix("/") ? String(path.dropLast()) : path
        return canonical.path == mount || canonical.path.hasPrefix(mount + "/")
    }

    public func headers(for url: URL, customHeaders: [String: String]) throws -> [String: String] {
        guard self.contains(url) else { throw GatewayProxyLoginError.invalidDestination }
        guard let password else { throw GatewayProxyLoginError.loginRequired }
        var headers = GatewayCustomHeaders.sanitized(customHeaders)
        guard !headers.keys.contains(where: { $0.caseInsensitiveCompare("Authorization") == .orderedSame })
        else { throw GatewayProxyLoginError.authorizationConflict }
        headers["Authorization"] = "Basic " + Data("\(self.username):\(password)".utf8).base64EncodedString()
        return headers
    }

    public static func decodeHeader(_ value: String) -> (username: String, password: String)? {
        let fields = value.split(whereSeparator: \.isWhitespace)
        guard fields.count == 2, fields[0].caseInsensitiveCompare("Basic") == .orderedSame,
              let data = Data(base64Encoded: String(fields[1])),
              let decoded = String(data: data, encoding: .utf8), let separator = decoded.firstIndex(of: ":")
        else { return nil }
        return (String(decoded[..<separator]), String(decoded[decoded.index(after: separator)...]))
    }

    private static func hasControlCharacters(_ value: String) -> Bool {
        value.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7F }
    }

    private static func safePath(_ path: String) -> Bool {
        !path.contains("\\") && !path.contains("//") &&
            !path.split(separator: "/").contains(where: { $0 == "." || $0 == ".." }) &&
            path.range(of: "%(?:2e|2f|5c|25|00|0a|0d)", options: [.regularExpression, .caseInsensitive]) == nil
    }
}

public enum GatewayProxyLoginError: Error, Equatable, LocalizedError, Sendable {
    case invalidDestination
    case invalidCredentials
    case authorizationConflict
    case accountLocked
    case storageFailed
    case loginRequired
    case loginRejected
    case redirect
    case unsupported
    case httpRejected(Int)
    case unavailable(Int)

    public var errorDescription: String? {
        switch self {
        case .invalidDestination: "Proxy login requires a confirmed HTTPS Gateway address."
        case .invalidCredentials: "Enter a proxy username without colons and a password without control characters."
        case .authorizationConflict: "Proxy login conflicts with an Authorization custom header."
        case .accountLocked: "Forget this Gateway and add it again to change proxy usernames."
        case .storageFailed: "Couldn’t save the proxy login. Your saved settings haven’t changed. Try again."
        case .loginRequired: "This destination requires a proxy username and password."
        case .loginRejected: "Proxy login was not accepted. Edit your proxy login, then retry."
        case .redirect: "This address redirects. Confirm the Gateway address with its administrator."
        case .unsupported: "This proxy authentication method is not supported."
        case let .httpRejected(status): "Access was rejected before the Gateway connected (HTTP \(status))."
        case let .unavailable(status): "The Gateway is temporarily unavailable (HTTP \(status))."
        }
    }

    public var retryable: Bool {
        if case .unavailable = self { return true }
        return false
    }

    public static func rejection(_ response: HTTPURLResponse, hasLogin: Bool) -> Self? {
        let status = response.statusCode
        if status == 401,
           (response.value(forHTTPHeaderField: "WWW-Authenticate") ?? "")
               .split(separator: ",").contains(where: {
                   $0.split(whereSeparator: \.isWhitespace).first?.caseInsensitiveCompare("Basic") == .orderedSame
               })
        {
            return hasLogin ? .loginRejected : .loginRequired
        }
        if (500...599).contains(status) { return .unavailable(status) }
        guard hasLogin else { return nil }
        switch status {
        case 300...399: return .redirect
        case 401, 403: return .httpRejected(status)
        case 407: return .unsupported
        default: return nil
        }
    }
}
