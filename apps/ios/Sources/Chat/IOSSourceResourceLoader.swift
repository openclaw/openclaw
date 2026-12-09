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

    func loadFavicon(host: String, ifCurrentRoute route: GatewayNodeSessionRoute) async -> Data? {
        await self.loader(ifCurrentRoute: route)?.loadFavicon(host: host)
    }

    func loadAgentAvatar(_ source: String, ifCurrentRoute route: GatewayNodeSessionRoute) async -> Data? {
        guard let connection = await connectionProvider(),
              let context = await self.loadContext(ifCurrentRoute: route),
              let url = OpenClawSidebarAgentAvatarSource.resourceURL(source, context: context),
              let (data, response) = try? await self.request(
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
              let (data, response) = try? await self.request(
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
        guard let connection = await connectionProvider(), !pluginID.isEmpty, pluginID != ".", pluginID != "..",
              let id = pluginID.addingPercentEncoding(
                  withAllowedCharacters: CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))),
              let url = AuthenticatedControlUI.pageURL(
                  config: connection.config,
                  path: "__openclaw__/plugin-icon/" + id,
                  queryItems: []),
              let (data, response) = try? await self.request(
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
        let previewURL = compactThumbnail ? OpenClawChatInboundMedia.tileThumbnailURL : OpenClawChatInboundMedia
            .thumbnailURL
        let buildURL = original ? OpenClawChatInboundMedia.originalURL : previewURL
        guard let connection = await connectionProvider(),
              let context = await self.loadContext(ifCurrentRoute: route),
              let url = buildURL(source, context, sessionKey, agentID),
              let (data, response) = try? await self.request(
                  url: url,
                  maximumBytes: original
                      ? OpenClawChatInboundMedia.maximumOriginalBytes
                      : OpenClawChatInboundMedia.maximumThumbnailBytes,
                  connection: connection,
                  route: route),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let mimeType = response.mimeType?.lowercased(), mimeType.hasPrefix("image/"),
              !data.isEmpty
        else { return nil }
        return OpenClawChatMediaData(data: data, mimeType: mimeType)
    }

    private func loader(ifCurrentRoute route: GatewayNodeSessionRoute) async -> OpenClawChatSourceResources? {
        guard let connection = await connectionProvider(),
              await gateway.currentGatewayID(ifCurrentRoute: route) == connection.gatewayID,
              await gateway.currentRoute() == route
        else { return nil }
        if let cached, cached.route == route, Self.sameConnection(cached.connection, connection) {
            return cached.loader
        }
        if let previous = self.cached {
            self.cached = nil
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
        route: GatewayNodeSessionRoute) async throws -> (Data, URLResponse)
    {
        guard let authorization = await gateway.httpResourceAuthorization(ifCurrentRoute: route),
              authorization.url == connection.config.url
        else { throw CancellationError() }
        var request = URLRequest(url: url)
        request.timeoutInterval = 15
        request.setValue("application/json, image/*", forHTTPHeaderField: "Accept")
        if url.scheme?.lowercased() == "https" {
            for (name, value) in GatewayCustomHeaders.sanitized(connection.customHeaders) {
                request.setValue(value, forHTTPHeaderField: name)
            }
        }
        let tls = GatewayTLSParams(
            required: url.scheme == "https",
            expectedFingerprint: authorization.tlsFingerprint ?? connection.config.tls?.expectedFingerprint,
            allowTOFU: false,
            storeKey: connection.config.tls?.storeKey)
        let session = GatewayTLSPinningSession(
            params: tls, allowsRedirects: false, allowsStoredCredentials: false)
        defer { session.finishTasksAndInvalidate() }
        return try await OpenClawChatSourceResources.performAuthenticatedRequest(
            request, bearer: authorization.bearer)
        { request in
            guard await self.isCurrent(connection: connection, route: route) else {
                throw CancellationError()
            }
            let response = try await session.data(for: request, maximumBytes: maximumBytes)
            guard await self.isCurrent(connection: connection, route: route) else {
                throw CancellationError()
            }
            return response
        }
    }
}
