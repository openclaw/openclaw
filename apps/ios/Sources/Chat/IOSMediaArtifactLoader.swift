import Foundation
import ImageIO
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import UniformTypeIdentifiers

struct IOSMediaArtifactLoader: Sendable {
    struct Connection: Sendable {
        let config: GatewayConnectConfig
        let gatewayID: String
        let customHeaders: [String: String]
    }

    typealias LoadError = OpenClawChatMediaArtifactLoader.LoadError

    typealias Request = @Sendable (URLRequest) async throws -> (Data, URLResponse)
    typealias RequestFactory = @Sendable (GatewayTLSParams, Int) -> Request
    typealias ConnectionProvider = @MainActor @Sendable () -> Connection?

    private let connectionProvider: ConnectionProvider
    private let requestFactory: RequestFactory

    init(
        connectionProvider: @escaping ConnectionProvider,
        requestFactory: @escaping RequestFactory = { tls, maximumBytes in
            let session = GatewayTLSPinningSession(
                params: tls, allowsRedirects: false, allowsStoredCredentials: false)
            return { request in
                defer { session.finishTasksAndInvalidate() }
                return try await session.data(for: request, maximumBytes: maximumBytes)
            }
        })
    {
        self.connectionProvider = connectionProvider
        self.requestFactory = requestFactory
    }

    static let tilePreviewWidth = 480
    private static let tilePreviewBytes = 96 * 1024

    func tileThumbnail(
        from response: ArtifactsDownloadResult,
        expectedGatewayID: String,
        ifNoneMatch: String? = nil) async throws -> OpenClawChatMediaData
    {
        guard response.artifact.type == "image" else { throw LoadError.unsupportedMediaType }
        let preview: ArtifactsDownloadResult
        if let data = response.data {
            guard response.artifact.mimetype == "image/webp", response.encoding == "base64" else {
                throw LoadError.invalidResponse
            }
            guard data.utf8.count <= Self.tilePreviewBytes / 3 * 4 else { throw LoadError.payloadTooLarge }
            preview = response
        } else {
            preview = try Self.thumbnailResponse(response, width: Self.tilePreviewWidth)
        }
        guard case let .data(media) = try await self.load(
            response: preview,
            kind: .image,
            expectedGatewayID: expectedGatewayID,
            maximumBytes: Self.tilePreviewBytes,
            ifNoneMatch: ifNoneMatch,
            identifyBufferedMedia: { data in
                guard let source = CGImageSourceCreateWithData(data as CFData, nil),
                      CGImageSourceGetCount(source) > 0,
                      let identifier = CGImageSourceGetType(source) else { return nil }
                return UTType(identifier as String)?.preferredMIMEType ?? "application/octet-stream"
            }) else { throw LoadError.invalidResponse }
        guard media.data.count <= Self.tilePreviewBytes else { throw LoadError.payloadTooLarge }
        return media
    }

    static func thumbnailResponse(
        _ response: ArtifactsDownloadResult,
        width: Int) throws -> ArtifactsDownloadResult
    {
        // A managed ticket covers both representations of the same artifact. Preserve its encoded scope and grant.
        guard let path = response.url, var parts = URLComponents(string: path),
              parts.percentEncodedPath.hasPrefix("/api/chat/media/outgoing/"),
              parts.percentEncodedPath.hasSuffix("/full") else { throw LoadError.invalidSource }
        parts.percentEncodedPath = String(parts.percentEncodedPath.dropLast(4)) + "thumbnail"
        var query = (parts.queryItems ?? []).filter { $0.name != "width" }
        query.append(URLQueryItem(name: "width", value: String(width)))
        parts.queryItems = query
        return ArtifactsDownloadResult(artifact: response.artifact, url: parts.string)
    }

    /// A single transcript picture spans about 300 pt on iPhone; the 480 px gallery tile is too small at 3×.
    func transcriptImage(
        from response: ArtifactsDownloadResult,
        expectedGatewayID: String) async throws -> OpenClawChatLoadedMedia
    {
        let (media, _) = try await self.imageRepresentation(
            response,
            variant: .intermediate,
            cachedVariant: .intermediate,
            etag: nil,
            gatewayID: expectedGatewayID)
        return .data(media)
    }

    func imageRepresentation(
        _ response: ArtifactsDownloadResult,
        variant: OpenClawChatImageVariant,
        cachedVariant: OpenClawChatImageVariant,
        etag: String?,
        gatewayID: String) async throws -> (OpenClawChatMediaData, OpenClawChatImageVariant)
    {
        if variant == .thumbnail {
            do {
                return try await (
                    self.tileThumbnail(
                        from: response,
                        expectedGatewayID: gatewayID,
                        ifNoneMatch: cachedVariant == .thumbnail ? etag : nil),
                    .thumbnail)
            } catch LoadError.requestFailed(statusCode: 404) {
                throw LoadError.invalidResponse
            }
        }
        if variant == .intermediate, response.url != nil, response.data == nil,
           response.artifact.mimetype != "image/gif"
        {
            let preview = try Self.thumbnailResponse(response, width: 960)
            do {
                guard case let .data(media) = try await self.load(
                    response: preview,
                    kind: .image,
                    expectedGatewayID: gatewayID,
                    maximumBytes: 256 * 1024,
                    ifNoneMatch: cachedVariant == .intermediate ? etag : nil)
                else { throw LoadError.invalidResponse }
                return (media, .intermediate)
            } catch LoadError.requestFailed(statusCode: 404) { try Task.checkCancellation() }
        }
        guard case let .data(media) = try await self.load(
            response: response,
            kind: .image,
            expectedGatewayID: gatewayID,
            ifNoneMatch: cachedVariant == .original ? etag : nil) else { throw LoadError.invalidResponse }
        return (media, .original)
    }

    func load(
        response: ArtifactsDownloadResult,
        kind: OpenClawChatMediaKind,
        playback: OpenClawChatPlaybackMode? = nil,
        expectedGatewayID: String,
        maximumBytes: Int? = nil,
        ifNoneMatch: String? = nil,
        identifyBufferedMedia: (@Sendable (Data) -> String?)? = nil) async throws -> OpenClawChatLoadedMedia
    {
        try await OpenClawChatMediaArtifactLoader.load(
            response: response,
            kind: kind,
            playback: playback,
            ifNoneMatch: ifNoneMatch,
            identifyBufferedMedia: identifyBufferedMedia)
        { path in
            guard let connection = await self.connectionProvider(),
                  connection.gatewayID == expectedGatewayID,
                  let url = OpenClawChatMediaURL.resolve(
                      gatewayURL: connection.config.url,
                      ticketedPath: path,
                      playback: playback)
            else { throw LoadError.invalidSource }

            let ingress = connection.config.ingressAuthorization
            let headers: [String: String] = if let ingress {
                try await ingress.headers(url)
            } else {
                url.scheme?.lowercased() == "https"
                    ? GatewayCustomHeaders.sanitized(connection.customHeaders)
                    : [:]
            }
            // AVPlayer cannot use the app's pinned TLS delegate or immutable proxy
            // headers. Those routes take the bounded authenticated download path.
            let allowsStreaming = connection.config.tls == nil && ingress == nil && headers.isEmpty
            return (url, allowsStreaming, { request in
                var request = request
                for (name, value) in headers {
                    request.setValue(value, forHTTPHeaderField: name)
                }
                let tls = connection.config.tls ?? GatewayTLSParams(
                    required: false,
                    expectedFingerprint: nil,
                    allowTOFU: false,
                    storeKey: nil)
                let data: Data
                let urlResponse: URLResponse
                do {
                    let operation = self.requestFactory(tls, maximumBytes ?? kind.maximumDownloadBytes)
                    if let ingress {
                        (data, urlResponse) = try await ingress.load(request, operation)
                    } else {
                        (data, urlResponse) = try await operation(request)
                    }
                } catch is GatewayBoundedDataError {
                    throw LoadError.payloadTooLarge
                }
                guard let http = urlResponse as? HTTPURLResponse, http.url == request.url else {
                    throw LoadError.invalidResponse
                }
                // The capability belongs to the captured ingress revision. A late download
                // must not publish after expiry or replacement by another Access account.
                try await ingress?.checkResponse(http)
                return (data, http)
            })
        }
    }
}
