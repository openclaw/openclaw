import Foundation

enum OpenClawIDIssuerError: Error, Sendable, Equatable {
    case malformed, issuerMismatch, refused
    /// The issuer no longer accepts the refresh token: it was revoked, expired or already spent.
    case invalidGrant
}

/// What the issuer's token endpoint returns. The ID token is only exchanged for a Discovery
/// session; the refresh token renews that session.
public struct OpenClawIDIssuerTokens: Sendable, Equatable {
    public let idToken: String
    public let refreshToken: String?

    public init(idToken: String, refreshToken: String? = nil) {
        self.idToken = idToken
        self.refreshToken = refreshToken
    }
}

/// The OpenClaw ID issuer's OAuth endpoints for one native client: discovery metadata, the code
/// exchange, the refresh grant and refresh token revocation.
public struct OpenClawIDIssuer: Sendable {
    public let issuer: URL
    public let clientID: String
    private let http: any OpenClawIDNodeEnrollmentHTTP

    public init(
        issuer: URL,
        clientID: String,
        http: any OpenClawIDNodeEnrollmentHTTP = OpenClawIDNodeEnrollmentURLSession())
    {
        self.issuer = issuer
        self.clientID = clientID
        self.http = http
    }

    /// The authorization and token endpoints, checked to belong to this issuer.
    public func metadata() async throws -> (authorization: URL, token: URL) {
        struct Metadata: Decodable { let issuer: String
            let authorization_endpoint: URL
            let token_endpoint: URL
        }
        guard let url = URL(string: self.base + "/.well-known/openid-configuration") else {
            throw OpenClawIDIssuerError.malformed
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        if let timeout = NativeTimeouts
            .overrideMilliseconds("id.http") { request.timeoutInterval = Double(timeout) / 1000 }
        let response = try await self.http.send(request)
        guard response.status == 200,
              let metadata = try? JSONDecoder().decode(Metadata.self, from: response.body)
        else { throw OpenClawIDIssuerError.malformed }
        guard metadata.issuer == self.issuer.absoluteString,
              metadata.authorization_endpoint.scheme == "https", metadata.token_endpoint.scheme == "https",
              metadata.token_endpoint.host == self.issuer.host
        else { throw OpenClawIDIssuerError.issuerMismatch }
        return (metadata.authorization_endpoint, metadata.token_endpoint)
    }

    public func exchange(code: String, verifier: String, redirectURI: String, endpoint: URL) async throws
        -> OpenClawIDIssuerTokens
    {
        let response = try await self.post(endpoint, [
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", redirectURI),
            ("client_id", self.clientID),
            ("code_verifier", verifier),
        ])
        guard response.status == 200, let tokens = Self.tokens(response.body) else {
            throw OpenClawIDIssuerError.refused
        }
        return tokens
    }

    /// Spends `refreshToken` for a fresh ID token and its rotated successor. Only an `invalid_grant`
    /// answer means the token is gone for good; anything else may succeed on a later attempt.
    public func refresh(_ refreshToken: String) async throws -> OpenClawIDIssuerTokens {
        let response = try await self.post(self.metadata().token, [
            ("grant_type", "refresh_token"),
            ("client_id", self.clientID),
            ("refresh_token", refreshToken),
        ])
        if response.status == 200, let tokens = Self.tokens(response.body) { return tokens }
        struct Failure: Decodable { let error: String }
        if (400...499).contains(response.status),
           (try? JSONDecoder().decode(Failure.self, from: response.body))?.error == "invalid_grant"
        {
            throw OpenClawIDIssuerError.invalidGrant
        }
        throw OpenClawIDIssuerError.refused
    }

    /// Revokes `refreshToken` and the tokens issued with it (RFC 7009).
    public func revoke(_ refreshToken: String) async throws {
        guard let url = URL(string: self.base + "/oauth2/revoke") else { throw OpenClawIDIssuerError.malformed }
        let response = try await self.post(url, [
            ("token", refreshToken),
            ("token_type_hint", "refresh_token"),
            ("client_id", self.clientID),
        ])
        guard response.status == 200 else { throw OpenClawIDIssuerError.refused }
    }

    private var base: String {
        self.issuer.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }

    private func post(_ endpoint: URL, _ fields: [(String, String)]) async throws
        -> OpenClawIDNodeEnrollmentHTTPResponse
    {
        var form = URLComponents()
        form.queryItems = fields.map { URLQueryItem(name: $0.0, value: $0.1) }
        var request = URLRequest(
            url: endpoint,
            cachePolicy: .reloadIgnoringLocalCacheData,
            timeoutInterval: NativeTimeouts.seconds("id.http", default: 15))
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "content-type")
        request.setValue("application/json", forHTTPHeaderField: "accept")
        request.httpBody = Data((form.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B").utf8)
        return try await self.http.send(request)
    }

    private static func tokens(_ body: Data) -> OpenClawIDIssuerTokens? {
        struct Tokens: Decodable { let id_token: String?
            let refresh_token: String?
        }
        guard let tokens = try? JSONDecoder().decode(Tokens.self, from: body), let idToken = tokens.id_token,
              !idToken.isEmpty else { return nil }
        return .init(idToken: idToken, refreshToken: tokens.refresh_token.flatMap { $0.isEmpty ? nil : $0 })
    }
}
