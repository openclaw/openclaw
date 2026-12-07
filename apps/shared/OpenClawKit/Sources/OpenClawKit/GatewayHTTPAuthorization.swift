import Foundation

/// Composes credentials for Gateway-owned HTTP routes without replacing a proxy login.
public enum GatewayHTTPAuthorization {
    public static let header = "X-OpenClaw-Gateway-Authorization"

    public static func needsDedicatedHeader(_ request: URLRequest) -> Bool {
        guard let authorization = request.value(forHTTPHeaderField: "Authorization") else { return false }
        return !authorization.lowercased().hasPrefix("bearer ")
    }

    /// The current authenticated connection selects transport; mutations are never retried here.
    public static func authorize(
        _ original: URLRequest,
        credential: String,
        dedicatedHeaderAvailable: Bool) throws -> URLRequest
    {
        var request = original
        if self.needsDedicatedHeader(request) {
            guard dedicatedHeaderAvailable else {
                throw GatewayHTTPAuthorizationError.upgradeRequired
            }
            request.setValue("Bearer " + credential, forHTTPHeaderField: self.header)
        } else {
            request.setValue("Bearer " + credential, forHTTPHeaderField: "Authorization")
        }
        return request
    }

    public static func performRead(
        _ original: URLRequest,
        bearer: String?,
        dedicatedHeaderAvailable: Bool = false,
        preserveProxyAuthorization: Bool = false,
        send: @Sendable (URLRequest) async throws -> (Data, URLResponse)) async throws -> (Data, URLResponse)
    {
        var request = original
        let configured = request.value(forHTTPHeaderField: "Authorization")
        let useDedicated = dedicatedHeaderAvailable && self.needsDedicatedHeader(request)
        if let bearer, configured == nil || useDedicated {
            request = try self.authorize(request, credential: bearer, dedicatedHeaderAvailable: useDedicated)
        }
        let result = try await send(request)
        guard let configured, let bearer, configured != "Bearer " + bearer,
              !useDedicated, !preserveProxyAuthorization,
              let response = result.1 as? HTTPURLResponse,
              response.statusCode == 401 || response.statusCode == 403
        else { return result }
        try Task.checkCancellation()
        request.setValue("Bearer " + bearer, forHTTPHeaderField: "Authorization")
        return try await send(request)
    }
}

public enum GatewayHTTPAuthorizationError: LocalizedError, Sendable {
    case upgradeRequired

    public var errorDescription: String? {
        "Update the Gateway to use HTTP resources through this proxy login."
    }
}
