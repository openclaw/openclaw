import Foundation
import ImageIO
import OpenClawKit

public struct OpenClawChatSourceContext: Hashable, Sendable {
    public let gatewayURL: URL
    /// Percent-encoded mount shared by resource routing and dedicated-link matching.
    public let basePath: String
    public let publicOrigin: URL?
    public let automaticallyFetchFavicons: Bool

    public init(
        gatewayURL: URL,
        basePath: String,
        publicOrigin: URL? = nil,
        automaticallyFetchFavicons: Bool = false)
    {
        self.gatewayURL = gatewayURL
        self.basePath = basePath
        self.publicOrigin = publicOrigin
        self.automaticallyFetchFavicons = automaticallyFetchFavicons
    }
}

/// One connected route owns bootstrap discovery and its preference snapshot.
/// Native adapters supply authenticated, bounded requests tied to that route.
public actor OpenClawChatSourceResources {
    public typealias Request = @Sendable (URL, Int) async throws -> (Data, URLResponse)
    public typealias ConfigLoader = @Sendable () async -> Data?
    public typealias IsCurrent = @Sendable () async -> Bool

    public static let maximumFaviconBytes = 64 * 1024
    private let gatewayURL: URL
    private let nativeControlPageURL: URL?
    private let request: Request
    private let loadConfig: ConfigLoader
    private let isCurrent: IsCurrent
    private struct ContextSnapshot: Sendable {
        let context: OpenClawChatSourceContext
        let resourceBaseURL: URL
    }

    private var contextTask: Task<ContextSnapshot?, Never>?
    private var imageTasks: [URL: Task<CGImage?, Never>] = [:]
    private var imageOrder: [URL] = []
    private static let maximumCachedImages = 32

    public init(
        gatewayURL: URL,
        nativeControlPageURL: URL? = nil,
        request: @escaping Request,
        loadConfig: @escaping ConfigLoader,
        isCurrent: @escaping IsCurrent)
    {
        self.gatewayURL = gatewayURL
        self.nativeControlPageURL = nativeControlPageURL
        self.request = request
        self.loadConfig = loadConfig
        self.isCurrent = isCurrent
    }

    public func invalidate() {
        self.contextTask?.cancel()
        self.contextTask = nil
        for task in self.imageTasks.values {
            task.cancel()
        }
        self.imageTasks.removeAll()
        self.imageOrder.removeAll()
    }

    public func loadContext() async -> OpenClawChatSourceContext? {
        await self.loadContextSnapshot()?.context
    }

    private func loadContextSnapshot() async -> ContextSnapshot? {
        guard await self.isCurrent(), !Task.isCancelled else { return nil }
        let task: Task<ContextSnapshot?, Never>
        if let existing = contextTask {
            task = existing
        } else {
            task = Task { await self.discoverContext() }
            self.contextTask = task
        }
        let context = await task.value
        guard await self.isCurrent(), !task.isCancelled, !Task.isCancelled else { return nil }
        return context
    }

    public func loadFavicon(host: String) async -> CGImage? {
        guard let snapshot = await loadContextSnapshot(), snapshot.context.automaticallyFetchFavicons,
              let url = Self.faviconURL(host: host, baseURL: snapshot.resourceBaseURL),
              await isCurrent(), !Task.isCancelled
        else { return nil }
        return await self.image(url: url, maximumBytes: Self.maximumFaviconBytes, pixels: 32, cacheFailures: true)
    }

    public func loadProjectIcon(id: String) async -> CGImage? {
        guard let encoded = Self.resourceID(id), let snapshot = await loadContextSnapshot(),
              let base = Self.appendResourcePath("/__openclaw__/project-icon/" + encoded, to: snapshot.resourceBaseURL)
        else { return nil }
        let url = base.appending(queryItems: [URLQueryItem(name: "raster", value: "1")])
        return await self.image(url: url, maximumBytes: 512 * 1024, pixels: 72, cacheFailures: false)
    }

    private static func resourceID(_ id: String) -> String? {
        guard !id.isEmpty, id != ".", id != "..", !id.contains("/"), !id.contains("\\"),
              let encoded = id.addingPercentEncoding(withAllowedCharacters: .alphanumerics) else { return nil }
        return encoded
    }

    public func loadProfileAvatar(id: String, revision: String) async -> CGImage? {
        guard let encoded = Self.resourceID(id),
              let snapshot = await loadContextSnapshot(),
              let base = Self.appendResourcePath("/api/users/\(encoded)/avatar", to: snapshot.resourceBaseURL),
              var components = URLComponents(url: base, resolvingAgainstBaseURL: false) else { return nil }
        components.queryItems = [URLQueryItem(name: "v", value: revision)]
        guard let url = components.url else { return nil }
        return await self.image(
            url: url,
            maximumBytes: OpenClawSidebarAgentAvatarSource.maximumBytes,
            pixels: 48,
            cacheFailures: false)
    }

    private func image(url: URL, maximumBytes: Int, pixels: Int, cacheFailures: Bool) async -> CGImage? {
        let task: Task<CGImage?, Never>
        if let cached = self.imageTasks[url] {
            task = cached
        } else {
            if self.imageOrder.count >= Self.maximumCachedImages {
                let oldest = self.imageOrder.removeFirst()
                self.imageTasks.removeValue(forKey: oldest)?.cancel()
            }
            task = Task {
                await self.downloadImage(
                    url: url,
                    maximumBytes: maximumBytes,
                    pixels: pixels,
                    cacheFailures: cacheFailures)
            }
            self.imageTasks[url] = task
            self.imageOrder.append(url)
        }
        let image = await task.value
        guard await self.isCurrent(), !task.isCancelled, !Task.isCancelled else { return nil }
        return image
    }

    private func downloadImage(
        url: URL, maximumBytes: Int, pixels: Int, cacheFailures: Bool) async -> CGImage?
    {
        guard await self.isCurrent(), !Task.isCancelled else { return nil }
        let result = try? await self.request(url, maximumBytes)
        guard await self.isCurrent(), !Task.isCancelled else { return nil }
        let http = result?.1 as? HTTPURLResponse
        if !cacheFailures, (http?.statusCode ?? 500) >= 500 {
            self.imageTasks.removeValue(forKey: url)
            self.imageOrder.removeAll { $0 == url }
        }
        guard let (data, _) = result, let http, (200..<300).contains(http.statusCode),
              http.mimeType?.lowercased().hasPrefix("image/") == true,
              !data.isEmpty, data.count <= maximumBytes,
              let source = CGImageSourceCreateWithData(data as CFData, nil)
        else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: pixels,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    /// Shared native request composition preserves configured ingress credentials.
    public static func performAuthenticatedRequest(
        _ request: URLRequest,
        bearer: String?,
        send: @Sendable (URLRequest) async throws -> (Data, URLResponse)) async throws -> (Data, URLResponse)
    {
        try await GatewayHTTPAuthorization.performRead(request, bearer: bearer, send: send)
    }

    private func discoverContext() async -> ContextSnapshot? {
        guard let gatewayURL = Self.httpURL(self.gatewayURL) else { return nil }
        let configData = await self.loadConfig()
        guard await self.isCurrent() else { return nil }
        let config = configData.flatMap { try? JSONDecoder().decode(ConfigSnapshot.self, from: $0) }
        if let config {
            let controlUI = config.runtimeConfig.gateway?.controlUi
            return self.contextSnapshot(
                gatewayURL: gatewayURL,
                basePath: controlUI?.basePath ?? "",
                publicOrigin: config.runtimeConfig.gateway?.publicOrigin.flatMap(Self.publicOrigin),
                automaticallyFetchFavicons: controlUI?.automaticallyFetchFavicons != false)
        }
        let bootstrapBase = self.controlPageURL(gatewayURL: gatewayURL) ?? gatewayURL
        guard Self.appendResourcePath("/control-ui-config.json", to: bootstrapBase) != nil,
              await self.isCurrent(), !Task.isCancelled
        else { return nil }
        if let bootstrap = await self.fetchBootstrap(at: bootstrapBase) {
            guard await self.isCurrent(), !Task.isCancelled else { return nil }
            if let snapshot = self.contextSnapshot(
                gatewayURL: gatewayURL,
                basePath: bootstrap.basePath,
                automaticallyFetchFavicons: bootstrap.automaticallyFetchFavicons ?? false)
            {
                return snapshot
            }
        }
        guard await self.isCurrent() else { return nil }
        return self.contextSnapshot(gatewayURL: gatewayURL, basePath: "", automaticallyFetchFavicons: false)
    }

    private func contextSnapshot(
        gatewayURL: URL,
        basePath: String,
        publicOrigin: URL? = nil,
        automaticallyFetchFavicons: Bool) -> ContextSnapshot?
    {
        guard let basePath = Self.normalizedBasePath(basePath) else { return nil }
        let controlPageURL = basePath.isEmpty ? self.controlPageURL(gatewayURL: gatewayURL) : nil
        guard var components = URLComponents(url: controlPageURL ?? gatewayURL, resolvingAgainstBaseURL: false)
        else { return nil }
        if controlPageURL == nil { components.path = basePath }
        guard let resourceBaseURL = components.url else { return nil }
        let mount = components.percentEncodedPath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return ContextSnapshot(
            context: OpenClawChatSourceContext(
                gatewayURL: gatewayURL,
                basePath: mount.isEmpty ? "" : "/" + mount,
                publicOrigin: publicOrigin,
                automaticallyFetchFavicons: automaticallyFetchFavicons),
            resourceBaseURL: resourceBaseURL)
    }

    public func loadEmbedScriptsPermission() async -> Bool {
        guard let snapshot = await self.loadContextSnapshot(),
              let bootstrap = await self.fetchBootstrap(at: snapshot.resourceBaseURL),
              await self.isCurrent(), !Task.isCancelled
        else { return false }
        return bootstrap.embedSandbox == "scripts" || bootstrap.embedSandbox == "trusted"
    }

    private func fetchBootstrap(at base: URL) async -> Bootstrap? {
        guard let url = Self.appendResourcePath("/control-ui-config.json", to: base),
              await self.isCurrent(), !Task.isCancelled,
              let (data, response) = try? await self.request(url, 64 * 1024),
              let http = response as? HTTPURLResponse,
              (200..<300).contains(http.statusCode), http.mimeType == "application/json"
        else { return nil }
        return try? JSONDecoder().decode(Bootstrap.self, from: data)
    }

    private func controlPageURL(gatewayURL: URL) -> URL? {
        guard let nativeControlPageURL, let url = Self.httpURL(nativeControlPageURL),
              url.scheme == gatewayURL.scheme, url.host?.lowercased() == gatewayURL.host?.lowercased(),
              (url.port ?? (url.scheme == "https" ? 443 : 80)) ==
              (gatewayURL.port ?? (gatewayURL.scheme == "https" ? 443 : 80))
        else { return nil }
        return url
    }

    static func httpURL(_ url: URL) -> URL? {
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.host?.isEmpty == false, components.user == nil, components.password == nil
        else { return nil }
        switch components.scheme?.lowercased() {
        case "ws", "http": components.scheme = "http"
        case "wss", "https": components.scheme = "https"
        default: return nil
        }
        components.query = nil
        components.fragment = nil
        return components.url
    }

    private static func faviconURL(host: String, baseURL: URL) -> URL? {
        let host = host.lowercased()
        guard !host.isEmpty, host.utf8.count <= 253,
              host.unicodeScalars.allSatisfy({
                  CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyz0123456789.-").contains($0)
              }),
              !host.hasPrefix("."), !host.hasSuffix("."), !host.contains("..")
        else { return nil }
        return Self.appendResourcePath("/__openclaw__/link-favicon/" + host, to: baseURL)
    }

    private static func appendResourcePath(_ path: String, to baseURL: URL) -> URL? {
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else { return nil }
        while components.percentEncodedPath.hasSuffix("/") {
            components.percentEncodedPath.removeLast()
        }
        components.percentEncodedPath += path
        return components.url
    }

    private static func normalizedBasePath(_ raw: String) -> String? {
        let path = raw.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !path.contains("\\"), !path.contains("?"), !path.contains("#"), !path.contains("%"),
              !path.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
              !path.split(separator: "/").contains(where: { $0 == "." || $0 == ".." })
        else { return nil }
        return path.isEmpty ? "" : "/" + path
    }

    private static func publicOrigin(_ raw: String) -> URL? {
        guard let url = URL(string: raw), let http = httpURL(url),
              ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
              url.query == nil, url.fragment == nil
        else { return nil }
        return http
    }

    private struct Bootstrap: Decodable {
        let basePath: String
        let embedSandbox: String?
        let automaticallyFetchFavicons: Bool?
    }

    private struct ConfigSnapshot: Decodable {
        let runtimeConfig: RuntimeConfig
    }

    private struct RuntimeConfig: Decodable {
        let gateway: GatewayConfig?
    }

    private struct GatewayConfig: Decodable {
        let publicOrigin: String?
        let controlUi: ControlUIConfig?
    }

    private struct ControlUIConfig: Decodable {
        let basePath: String?
        let automaticallyFetchFavicons: Bool?
    }
}
