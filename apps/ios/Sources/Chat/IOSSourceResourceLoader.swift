import CoreGraphics
import Foundation
import OpenClawChatUI
import OpenClawKit

actor IOSSourceResourceLoader {
    private let gateway: GatewayNodeSession
    private let connectionProvider: IOSMediaArtifactLoader.ConnectionProvider
    private var cached: (
        route: GatewayNodeSessionRoute,
        connection: IOSMediaArtifactLoader.Connection,
        loader: OpenClawChatSourceResources)?

    init(gateway: GatewayNodeSession, connectionProvider: @escaping IOSMediaArtifactLoader.ConnectionProvider) {
        self.gateway = gateway
        self.connectionProvider = connectionProvider
    }

    func invalidate() async {
        let previous = self.cached?.loader
        self.cached = nil
        await previous?.invalidate()
    }

    func loadContext(ifCurrentRoute route: GatewayNodeSessionRoute) async -> OpenClawChatSourceContext? {
        await self.loader(ifCurrentRoute: route)?.loadContext()
    }

    func loadEmbedScriptsPermission(ifCurrentRoute route: GatewayNodeSessionRoute) async -> Bool {
        await self.loader(ifCurrentRoute: route)?.loadEmbedScriptsPermission() ?? false
    }

    func loadProfileAvatar(
        id: String,
        revision: String,
        ifCurrentRoute route: GatewayNodeSessionRoute) async -> CGImage?
    {
        await self.loader(ifCurrentRoute: route)?.loadProfileAvatar(id: id, revision: revision)
    }

    func loadFavicon(host: String, ifCurrentRoute route: GatewayNodeSessionRoute) async -> CGImage? {
        await self.loader(ifCurrentRoute: route)?.loadFavicon(host: host)
    }

    func loadAgentAvatar(_ source: String, ifCurrentRoute route: GatewayNodeSessionRoute) async -> Data? {
        guard let connection = await connectionProvider(),
              let context = await loadContext(ifCurrentRoute: route),
              let url = OpenClawSidebarAgentAvatarSource.resourceURL(source, context: context),
              let (data, response) = try? await request(
                  url: url,
                  maximumBytes: OpenClawSidebarAgentAvatarSource.maximumBytes,
                  connection: connection,
                  route: route),
              (response as? HTTPURLResponse)?.statusCode == 200,
              response.mimeType?.lowercased().hasPrefix("image/") == true,
              !data.isEmpty
        else { return nil }
        return data
    }

    /// Ask only the connected Gateway for this person's portrait; it owns all provider fallbacks.
    func settingsAvatar(profileID: String, revision: Int, route: GatewayNodeSessionRoute) async -> Data? {
        guard let connection = await connectionProvider(), profileID != ".", profileID != "..",
              let id = profileID.addingPercentEncoding(withAllowedCharacters: .alphanumerics),
              let url = AuthenticatedControlUI.pageURL(
                  config: connection.config,
                  path: "api/users/\(id)/avatar",
                  queryItems: [URLQueryItem(name: "v", value: String(revision))]),
              let (data, response) = try? await request(
                  url: url,
                  maximumBytes: OpenClawSidebarAgentAvatarSource.maximumBytes,
                  connection: connection,
                  route: route),
              (response as? HTTPURLResponse)?.statusCode == 200,
              response.mimeType?.lowercased().hasPrefix("image/") == true
        else { return nil }
        return AgentIdentityPresentation.image(data: data)?.pngData()
    }

    /// A plugin's artwork from the route the Control UI Plugins page reads it from. The Gateway
    /// serves a PNG of at most 256 px for bundled and installed plugins.
    func pluginIcon(pluginID: String, route: GatewayNodeSessionRoute) async -> Data? {
        await self.artwork(key: pluginID, catalog: false, route: route)
    }

    func catalogIcon(_ url: String, route: GatewayNodeSessionRoute) async -> Data? {
        await self.artwork(key: url, catalog: true, route: route)
    }

    private func artwork(key: String, catalog: Bool, route: GatewayNodeSessionRoute) async -> Data? {
        guard let connection = await connectionProvider(), !key.isEmpty, key != ".", key != "..",
              let id = key.addingPercentEncoding(
                  withAllowedCharacters: CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))),
              let url = AuthenticatedControlUI.pageURL(
                  config: connection.config,
                  path: "__openclaw__/" + (catalog ? "catalog-icon/" : "plugin-icon/") + id,
                  queryItems: []),
              let (data, response) = try? await request(
                  url: url,
                  maximumBytes: Self.maximumPluginIconBytes,
                  connection: connection,
                  route: route),
              (response as? HTTPURLResponse)?.statusCode == 200,
              response.mimeType?.lowercased().hasPrefix("image/") == true,
              !data.isEmpty
        else { return nil }
        return data
    }

    static let maximumPluginIconBytes = 512 * 1024

    /// The Gateway serves stored wallpapers at most this large
    /// (`USER_BACKGROUND_MAX_OUTPUT_BYTES` in `background-preferences.ts`).
    static let maximumProfileWallpaperBytes = 2 * 1024 * 1024

    /// A profile's private wallpaper from the Control UI image mount, read on
    /// the same accepted bearer, pinned TLS, ingress credentials, and Gateway
    /// authorization header as the avatars and plugin icons above.
    func profileWallpaper(assetId: String, ifCurrentRoute route: GatewayNodeSessionRoute) async -> Data? {
        await self.wallpaper(assetId: assetId, route: route)
    }

    private func wallpaper(assetId: String, route: GatewayNodeSessionRoute) async -> Data? {
        guard let connection = await connectionProvider(), !assetId.isEmpty, assetId != ".", assetId != "..",
              let id = assetId.addingPercentEncoding(
                  withAllowedCharacters: CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))),
              let url = AuthenticatedControlUI.pageURL(
                  config: connection.config,
                  path: "__openclaw__/users/background/" + id,
                  queryItems: []),
              let (data, response) = try? await request(
                  url: url,
                  maximumBytes: Self.maximumProfileWallpaperBytes,
                  connection: connection,
                  route: route),
              (response as? HTTPURLResponse)?.statusCode == 200,
              response.mimeType?.lowercased().hasPrefix("image/") == true,
              !data.isEmpty
        else { return nil }
        return data
    }

    /// A user's upload from the route the Control UI reads it from, with the same accepted socket
    /// bearer and pinned TLS as the avatars above: the thumbnail, or the original for the viewer.
    func loadInboundImage(
        _ source: String,
        original: Bool,
        compactThumbnail: Bool = false,
        sessionKey: String,
        agentID: String?,
        ifCurrentRoute route: GatewayNodeSessionRoute) async -> OpenClawChatMediaData?
    {
        try? await self.inboundMedia(
            source,
            original: original,
            compactThumbnail: compactThumbnail,
            sessionKey: sessionKey,
            agentID: agentID,
            ifNoneMatch: nil,
            ifCurrentRoute: route)
    }

    func inboundMedia(
        _ source: String,
        kind: OpenClawChatMediaKind = .image,
        original: Bool,
        compactThumbnail: Bool,
        sessionKey: String,
        agentID: String?,
        ifNoneMatch: String?,
        ifCurrentRoute route: GatewayNodeSessionRoute) async throws -> OpenClawChatMediaData?
    {
        let previewURL = compactThumbnail ? OpenClawChatInboundMedia.tileThumbnailURL : OpenClawChatInboundMedia
            .thumbnailURL
        let buildURL = original ? OpenClawChatInboundMedia.originalURL : previewURL
        guard let connection = await connectionProvider(),
              let context = await loadContext(ifCurrentRoute: route),
              let url = buildURL(source, context, sessionKey, agentID) else { return nil }
        let (data, response) = try await request(
            url: url,
            maximumBytes: original
                ? OpenClawChatInboundMedia.maximumOriginalBytes
                : OpenClawChatInboundMedia.maximumThumbnailBytes,
            connection: connection,
            route: route,
            accept: kind.acceptHeader,
            ifNoneMatch: ifNoneMatch)
        guard let http = response as? HTTPURLResponse else { return nil }
        if !original, http.statusCode == 404 {
            guard let originalURL = OpenClawChatInboundMedia.originalURL(
                source: source, context: context, sessionKey: sessionKey, agentID: agentID) else { return nil }
            let (_, originalResponse) = try await request(
                url: originalURL,
                maximumBytes: OpenClawChatInboundMedia.maximumOriginalBytes,
                connection: connection,
                route: route,
                method: "HEAD")
            guard (originalResponse as? HTTPURLResponse)?.statusCode == 404 else { return nil }
        }
        guard http.statusCode == 200
        else { throw IOSMediaArtifactLoader.LoadError.requestFailed(statusCode: http.statusCode) }
        guard let mimeType = response.mimeType?.lowercased(), kind.acceptsMIMEType(mimeType),
              kind == .file || !data.isEmpty else { return nil }
        return OpenClawChatMediaData(data: data, mimeType: mimeType, etag: http.value(forHTTPHeaderField: "ETag"))
    }

    func supportsVideoUpload(_ route: GatewayNodeSessionRoute) async -> Bool {
        guard let connection = await connectionProvider(),
              connection.config.url.scheme?.lowercased() == "wss",
              await isCurrent(connection: connection, route: route),
              let url = AuthenticatedControlUI.pageURL(
                  config: connection.config,
                  path: "api/chat/video-upload",
                  queryItems: [])
        else { return false }
        let headers = if let ingress = connection.config.ingressAuthorization {
            try? await ingress.headers(url)
        } else {
            GatewayCustomHeaders.sanitized(connection.customHeaders)
        }
        guard let headers else { return false }
        var request = URLRequest(url: url)
        for (name, value) in headers {
            request.setValue(value, forHTTPHeaderField: name)
        }
        guard GatewayHTTPAuthorization.needsDedicatedHeader(request) else { return true }
        return await self.gateway.supportsServerCapability(.gatewayHTTPAuthorization, ifCurrentRoute: route) == true
    }

    /// Keep the temporary file private and alive until the pinned HTTP request finishes. The
    /// durable outbox, not the photo picker's expiring URL, owns the original across retries.
    func uploadVideo(
        _ video: OpenClawChatOutboxAttachment,
        index: Int,
        sessionKey: String,
        agentID: String?,
        commandID: String,
        route: GatewayNodeSessionRoute) async throws -> String
    {
        struct Receipt: Decodable {
            let id: String
            let ticket: String?
        }
        guard let connection = await connectionProvider(), await isCurrent(connection: connection, route: route),
              let url = AuthenticatedControlUI.pageURL(
                  config: connection.config,
                  path: "api/chat/video-upload",
                  queryItems: [])
        else { throw OpenClawChatTransportSendError.notDispatched }
        guard url.scheme == "https", let tls = await gateway.httpResourceAuthorization(ifCurrentRoute: route),
              tls.url == connection.config.url else { throw OpenClawChatTransportSendError.notDispatched }
        var params: [String: Any] = [
            "sessionKey": sessionKey,
            "idempotencyKey": commandID,
            "size": video.data.count,
            "index": index,
        ]
        params["agentId"] = agentID
        let encoded = try JSONSerialization.data(withJSONObject: params)
        guard let json = String(bytes: encoded, encoding: .utf8) else { throw URLError(.cannotDecodeContentData) }
        func reserve() async throws -> Data {
            try await self.gateway.request(method: "chat.videoUpload", paramsJSON: json, ifCurrentRoute: route)
        }
        let data: Data
        do {
            data = try await reserve()
        } catch let error as GatewayResponseError {
            // The advertised main chat can exist on the phone before its first Gateway row.
            guard error.details["code"]?.stringValue == "SESSION_ACCESS_CHANGED",
                  await self.gateway.waitForCurrentMainSessionKey(ifCurrentRoute: route) == sessionKey
            else { throw error }
            let historyData = try await self.gateway.request(
                OpenClawChatGatewayRequests.history(sessionKey: sessionKey, agentID: agentID, limit: 1),
                ifCurrentRoute: route)
            let history = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: historyData)
            guard history.sessionKey == sessionKey, history.sessionId == nil else { throw error }
            _ = try await self.gateway.request(
                OpenClawChatGatewayRequests.createSession(
                    key: sessionKey,
                    agentID: agentID,
                    label: nil,
                    parentSessionKey: nil,
                    worktree: nil),
                ifCurrentRoute: route)
            data = try await reserve()
        }
        let receipt = try JSONDecoder().decode(Receipt.self, from: data)
        if let ticket = receipt.ticket {
            let file = try await Task.detached { try ChatDownloadedFile(data: video.data, fileName: "video") }.value
            var request = URLRequest(url: url)
            request.httpMethod = "PUT"
            request.timeoutInterval = 90
            request.setValue(String(video.data.count), forHTTPHeaderField: "Content-Length")
            let ingress = connection.config.ingressAuthorization
            let headers: [String: String] = if let ingress {
                try await ingress.headers(url)
            } else if url.scheme == "https" {
                GatewayCustomHeaders.sanitized(connection.customHeaders)
            } else {
                [:]
            }
            for (name, value) in headers {
                request.setValue(value, forHTTPHeaderField: name)
            }
            request = try await GatewayHTTPAuthorization.authorize(
                request,
                credential: ticket,
                dedicatedHeaderAvailable: self.gateway.supportsServerCapability(
                    .gatewayHTTPAuthorization, ifCurrentRoute: route) == true)
            let session = GatewayTLSPinningSession(
                params: GatewayTLSParams(
                    required: url.scheme == "https",
                    expectedFingerprint: tls.tlsFingerprint ?? connection.config.tls?.expectedFingerprint,
                    allowTOFU: false,
                    storeKey: connection.config.tls?.storeKey,
                    requiresSystemTrust: connection.config.tls?.requiresSystemTrust == true),
                allowsRedirects: false,
                allowsStoredCredentials: false)
            defer { session.finishTasksAndInvalidate() }
            guard await self.isCurrent(connection: connection, route: route) else { throw CancellationError() }
            let operation: @Sendable (URLRequest) async throws -> (Data, URLResponse) = { request in
                let response = try await session.response(for: request, uploading: file.url)
                withExtendedLifetime(file) {}
                return (Data(), response)
            }
            let response: URLResponse
            if let ingress {
                (_, response) = try await ingress.load(request, operation)
            } else {
                (_, response) = try await operation(request)
            }
            guard let http = response as? HTTPURLResponse, http.url == url, http.statusCode == 204 else {
                throw URLError(.badServerResponse)
            }
            try await ingress?.checkResponse(http)
        }
        guard await self.isCurrent(connection: connection, route: route) else { throw CancellationError() }
        return receipt.id
    }

    private func loader(ifCurrentRoute route: GatewayNodeSessionRoute) async -> OpenClawChatSourceResources? {
        guard let connection = await connectionProvider(),
              await gateway.currentGatewayID(ifCurrentRoute: route) == connection.gatewayID,
              await gateway.currentRoute() == route
        else { return nil }
        if let cached, cached.route == route, Self.sameConnection(cached.connection, connection) {
            return cached.loader
        }
        if let previous = cached {
            cached = nil
            Task { await previous.loader.invalidate() }
        }
        let gateway = self.gateway
        let loader = OpenClawChatSourceResources(
            gatewayURL: connection.config.url,
            nativeControlPageURL: AuthenticatedControlUI.pageURL(config: connection.config, path: "", queryItems: []),
            request: { [weak self] url, maximumBytes in
                guard let self else { throw CancellationError() }
                return try await self.request(
                    url: url, maximumBytes: maximumBytes, connection: connection, route: route)
            },
            loadConfig: {
                try? await gateway.request(
                    method: "config.get", paramsJSON: "{}", ifCurrentRoute: route)
            },
            isCurrent: { [weak self] in
                await self?.isCurrent(connection: connection, route: route) == true
            })
        cached = (route, connection, loader)
        return loader
    }

    private func isCurrent(
        connection: IOSMediaArtifactLoader.Connection,
        route: GatewayNodeSessionRoute) async -> Bool
    {
        guard let current = await connectionProvider(),
              Self.sameConnection(current, connection),
              await gateway.currentRoute() == route
        else { return false }
        return true
    }

    private static func sameConnection(
        _ lhs: IOSMediaArtifactLoader.Connection,
        _ rhs: IOSMediaArtifactLoader.Connection) -> Bool
    {
        lhs.gatewayID == rhs.gatewayID && lhs.config.hasSameConnectionInputs(as: rhs.config) &&
            lhs.customHeaders == rhs.customHeaders
    }

    private func request(
        url: URL,
        maximumBytes: Int,
        connection: IOSMediaArtifactLoader.Connection,
        route: GatewayNodeSessionRoute,
        method: String = "GET",
        accept: String = "application/json, image/*",
        ifNoneMatch: String? = nil) async throws -> (Data, URLResponse)
    {
        guard let authorization = await gateway.httpResourceAuthorization(ifCurrentRoute: route),
              authorization.url == connection.config.url
        else { throw CancellationError() }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 15
        if let ifNoneMatch { request.setValue(ifNoneMatch, forHTTPHeaderField: "If-None-Match") }
        request.setValue(accept, forHTTPHeaderField: "Accept")
        let ingress = connection.config.ingressAuthorization
        let headers: [String: String] = if let ingress {
            try await ingress.headers(url)
        } else {
            url.scheme?.lowercased() == "https" ? GatewayCustomHeaders.sanitized(connection.customHeaders) : [:]
        }
        for (name, value) in headers {
            request.setValue(value, forHTTPHeaderField: name)
        }
        let tls = GatewayTLSParams(
            required: url.scheme == "https",
            expectedFingerprint: authorization.tlsFingerprint ?? connection.config.tls?.expectedFingerprint,
            allowTOFU: false,
            storeKey: connection.config.tls?.storeKey,
            requiresSystemTrust: connection.config.tls?.requiresSystemTrust == true)
        let session = GatewayTLSPinningSession(
            params: tls, allowsRedirects: false, allowsStoredCredentials: false)
        defer { session.finishTasksAndInvalidate() }
        let supportsDedicated = await gateway.supportsServerCapability(
            .gatewayHTTPAuthorization, ifCurrentRoute: route) == true
        return try await GatewayHTTPAuthorization.performRead(
            request,
            bearer: authorization.bearer,
            dedicatedHeaderAvailable: supportsDedicated,
            preserveProxyAuthorization: ingress?.basicLogin != nil)
        { request in
            guard await self.isCurrent(connection: connection, route: route) else {
                throw CancellationError()
            }
            let operation: GatewayIngressAuthorization.Request = { request in
                try await session.data(for: request, maximumBytes: maximumBytes)
            }
            let response: (Data, URLResponse) = if let ingress {
                try await ingress.load(request, operation)
            } else {
                try await operation(request)
            }
            if let http = response.1 as? HTTPURLResponse {
                try await ingress?.checkResponse(http)
            }
            guard await self.isCurrent(connection: connection, route: route) else {
                throw CancellationError()
            }
            return response
        }
    }
}
