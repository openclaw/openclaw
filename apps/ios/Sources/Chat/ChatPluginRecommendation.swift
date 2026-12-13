import Foundation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol

struct ChatPluginListing: Decodable {
    struct Entry: Decodable {
        struct Catalog: Decodable {
            let name: String
            let official: Bool
            let author: String?
            let summary: String?
            let imageUrl: String?
        }

        struct Local: Decodable {
            struct Install: Decodable {
                let source: String
                let packageName: String?
                let pluginId: String?

                var params: [String: AnyCodable]? {
                    switch self.source {
                    case "clawhub" where self.packageName?.isEmpty == false:
                        ["source": AnyCodable(self.source), "packageName": AnyCodable(self.packageName)]
                    case "official" where self.pluginId?.isEmpty == false:
                        ["source": AnyCodable(self.source), "pluginId": AnyCodable(self.pluginId)]
                    default: nil
                    }
                }
            }

            let action: String
            let installed: Bool
            let pluginId: String?
            let install: Install?
        }

        let id: String
        let catalog: Catalog
        let local: Local
    }

    struct Detail: Decodable {
        struct Author: Decodable {
            let imageUrl: String?
        }

        let packageName: String?
        let author: Author?
    }

    enum Artwork: Equatable {
        case installed(pluginID: String, catalogURL: String?)
        case catalog(String)
    }

    let plugin: Entry
    let detail: Detail

    /// The installed plugin's own icon first, then the listing's logo or its publisher's avatar.
    var artwork: Artwork? {
        let catalogURL = self.plugin.catalog.imageUrl?.trimmedNonEmpty ?? self.detail.author?.imageUrl?.trimmedNonEmpty
        if self.plugin.local.installed, let id = self.plugin.local.pluginId?.trimmedNonEmpty {
            return .installed(pluginID: id, catalogURL: catalogURL)
        }
        return catalogURL.map(Artwork.catalog)
    }

    var installParams: [String: AnyCodable]? {
        guard self.plugin.catalog.official, !self.plugin.local.installed, self.plugin.local.action == "install"
        else { return nil }
        if let install = self.plugin.local.install { return install.params }
        guard let name = self.detail.packageName?.trimmedNonEmpty else { return nil }
        return ["source": AnyCodable("clawhub"), "packageName": AnyCodable(name)]
    }
}

@MainActor
struct ChatPluginCatalogConnection {
    let connection: OpenClawSessionMenuConnection
    let artwork: (ChatPluginListing) async -> Data?

    func listing(id: String) async throws -> ChatPluginListing {
        guard self.connection.allows("plugins.catalog.get", scope: "operator.read") else {
            throw OpenClawChatTransportSendError.notDispatched
        }
        let result: ChatPluginListing = try await self.connection.read("plugins.catalog.get", ["id": AnyCodable(id)])
        guard result.plugin.id == id else { throw URLError(.cannotParseResponse) }
        return result
    }

    func allowsInstall(_ listing: ChatPluginListing) -> Bool {
        self.connection.allows("plugins.install", scope: "operator.admin") && listing.installParams != nil
    }

    func install(_ listing: ChatPluginListing) async throws -> NativePluginUpdateResult {
        guard self.allowsInstall(listing), let params = listing.installParams else {
            throw OpenClawChatTransportSendError.notDispatched
        }
        let data = try await self.connection.request(.init(
            method: "plugins.install",
            params: params,
            timeoutMs: 120_000))
        return try JSONDecoder().decode(NativePluginUpdateResult.self, from: data)
    }
}

extension NodeAppModel {
    func chatPluginCatalogConnection() async -> ChatPluginCatalogConnection? {
        if self.isLocalGatewayFixtureEnabled {
            #if DEBUG
            return ChatPluginRecommendationFixture.connection()
            #else
            return nil
            #endif
        }
        let gateway = self.operatorSession
        guard let route = await gateway.currentRoute(),
              let scopes = await gateway.currentOperatorScopes(ifCurrentRoute: route) else { return nil }
        var methods = Set<String>()
        for method in ["plugins.catalog.get", "plugins.install"] where
            await gateway.supportsServerMethod(method, ifCurrentRoute: route) == true
        {
            methods.insert(method)
        }
        guard await gateway.currentRoute() == route else { return nil }
        let identity = self.chatViewModelIdentityID
        let loader = IOSSourceResourceLoader(gateway: gateway, connectionProvider: self.chatMediaConnection)
        return ChatPluginCatalogConnection(connection: OpenClawSessionMenuConnection(
            methods: methods,
            scopes: scopes,
            isCurrent: { [weak self] in self?.isOperatorGatewayConnected == true &&
                self?.chatViewModelIdentityID == identity
            },
            request: { request in try await gateway.request(request, ifCurrentRoute: route) }))
        { listing in
            switch listing.artwork {
            case let .installed(id, catalogURL):
                if let data = await loader.pluginIcon(pluginID: id, route: route) { return data }
                guard let catalogURL else { return nil }
                return await loader.catalogIcon(catalogURL, route: route)
            case let .catalog(url):
                return await loader.catalogIcon(url, route: route)
            case nil:
                return nil
            }
        }
    }
}
