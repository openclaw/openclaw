import ImageIO
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import QuickLook
import SwiftUI
import UniformTypeIdentifiers

enum ChatInfoRead<Value: Sendable>: Sendable {
    case loading, loaded(Value), failed

    /// Only a complete reply replaces known content, including a known empty catalog.
    func replaced(by next: Self) -> Self {
        if case .loaded = self {
            switch next {
            case .loading, .failed: return self
            case .loaded: break
            }
        }
        return next
    }
}

extension ChatInfoVisit {
    @MainActor func mediaDiscovery(_ state: ChatInfoDiscoveryRow.State, retry: @escaping () -> Void) -> some View {
        ChatInfoDiscoveryRow(
            symbol: "doc",
            title: String(localized: "No files yet"),
            detail: self.isProfile ? String(localized: "Files from the main chat show up here") :
                String(localized: "Ask for an image or a file and it shows up here"),
            failure: String(localized: "Couldn’t load media and files"),
            state: state,
            retry: retry)
    }

    static let stripLimit = 10
    static let tileRadius: CGFloat = 14

    static func mediaQuery(for target: OpenClawChatSessionTarget) -> ArtifactsListParams {
        // Same catalog as Control UI Outputs; do not also scan for image previews or include uploads.
        ArtifactsListParams(sessionkey: target.sessionKey, agentid: target.agentID, messagerole: "assistant")
    }

    /// The catalog arrives in transcript order; the page shows the newest first.
    static func newestFirst(_ items: [ArtifactSummary]) -> [ArtifactSummary] {
        items.enumerated().sorted { lhs, rhs in
            let left = lhs.element.messageseq ?? -1
            let right = rhs.element.messageseq ?? -1
            return left != right ? left > right : lhs.offset > rhs.offset
        }.map(\.element)
    }

    @MainActor func loadMedia(in app: NodeAppModel) async throws -> ChatInfoRead<[ArtifactSummary]> {
        if app.isLocalChatFixtureEnabled {
            let read = await ScreenshotFixtureMode.infoRead("media") {
                ScreenshotFixtureMode.infoMedia(for: self.catalogTarget.sessionKey)
            }
            if case let .loaded(items) = read { return .loaded(Self.newestFirst(items)) }
            return read
        }
        guard app.isOperatorGatewayConnected, let gatewayID = self.catalogGatewayID,
              let route = await app.operatorSession.currentRoute(ifGatewayID: gatewayID) else { return .loading }
        guard let bytes = try? JSONEncoder().encode(Self.mediaQuery(for: self.catalogTarget)), let json = String(
            bytes: bytes,
            encoding: .utf8) else { return .failed }
        let data = try await app.operatorSession.request(
            method: "artifacts.list",
            paramsJSON: json,
            ifCurrentRoute: route)
        let list = try await GatewayPayloadDecoding.decode(ArtifactsListResult.self, from: data)
        guard list.nextcursor == nil, list.omittedoversized != true else { return .failed }
        return .loaded(Self.newestFirst(list.artifacts))
    }

    @MainActor func readArtifact(
        _ item: ArtifactSummary,
        thumbnail: Bool,
        saved: OpenClawChatMediaData? = nil,
        in app: NodeAppModel) async throws -> OpenClawChatMediaData
    {
        let loader = IOSMediaArtifactLoader(connectionProvider: app.chatMediaConnection)
        if thumbnail, app.isLocalChatFixtureEnabled {
            return try await loader.tileThumbnail(
                from: ScreenshotFixtureMode.infoThumbnail(for: item),
                expectedGatewayID: ScreenshotFixtureMode.gatewayID)
        }
        guard let gatewayID = self.catalogGatewayID,
              let route = await app.operatorSession.currentRoute(ifGatewayID: gatewayID)
        else { throw URLError(.notConnectedToInternet) }
        let target = self.catalogTarget
        let params = ArtifactsDownloadParams(
            sessionkey: target.sessionKey,
            agentid: target.agentID,
            messagerole: thumbnail && OpenClawChatMediaKind.image.acceptsManagedArtifactID(item.id) ? nil : "assistant",
            artifactid: item.id,
            transport: thumbnail ? nil : "http",
            previewwidth: thumbnail ? IOSMediaArtifactLoader.tilePreviewWidth : nil)
        let bytes = try JSONEncoder().encode(params)
        guard let json = String(bytes: bytes, encoding: .utf8) else { throw URLError(.badURL) }
        let gateway = app.operatorSession
        let data = try await gateway.request(method: "artifacts.download", paramsJSON: json, ifCurrentRoute: route)
        let result = try await GatewayPayloadDecoding.decode(ArtifactsDownloadResult.self, from: data)
        guard result.artifact.id == item.id, await gateway.currentRoute() == route else { throw CancellationError() }
        if let saved { return saved }
        let payload: OpenClawChatMediaData
        if thumbnail {
            payload = try await loader.tileThumbnail(from: result, expectedGatewayID: gatewayID)
        } else {
            guard case let .data(media) = try await loader.load(
                response: result, kind: item.type == "image" ? .image : .file, expectedGatewayID: gatewayID)
            else { throw URLError(.cannotDecodeContentData) }
            payload = media
        }
        guard await gateway.currentRoute() == route else { throw CancellationError() }
        return payload
    }
}

extension ChatInfoCatalog {
    func refreshMedia(for visit: ChatInfoVisit, in app: NodeAppModel) async {
        self.media = self.media.replaced(by: .loading)
        let authority = app.operatorAuthorityGeneration
        let generation = app.chatPresentation.mediaGeneration
        let media: ChatInfoRead<[ArtifactSummary]>
        do {
            media = try await visit.loadMedia(in: app)
        } catch {
            guard !Task.isCancelled, authority == app.operatorAuthorityGeneration else { return }
            self.mediaRequestFailed(error)
            self.media = self.media.replaced(by: .failed)
            return
        }
        guard !Task.isCancelled, authority == app.operatorAuthorityGeneration else { return }
        switch media {
        case .loaded:
            if !self.allowsSavedThumbnails, !app.isLocalChatFixtureEnabled {
                await visit.model.refreshUnlistedMediaSession()
                guard !Task.isCancelled, authority == app.operatorAuthorityGeneration else { return }
            }
            let store = await ChatInfoThumbnailStore.open(for: visit, catalog: self, in: app)
            guard !Task.isCancelled, authority == app.operatorAuthorityGeneration,
                  self.accessRevision == visit.model.sessionAccessRevision,
                  self.scope.lifecycleRevision == visit.model.activeSessionEntry()?.lifecycleRevision
            else { return }
            self.thumbnails = generation == app.chatPresentation.mediaGeneration ? store : nil
            self.media = media
            self.mediaAuthority = authority
        case .failed: self.media = self.media.replaced(by: .failed)
        case .loading: break
        }
    }
}

struct ChatInfoMedia: View {
    let visit: ChatInfoVisit
    @Environment(NodeAppModel.self) private var app
    @Environment(ChatInfoCatalog.self) private var catalog

    @State private var attempt: UInt64 = 0
    @State private var stripVisible = false
    @State private var requestedID: String?
    @State private var showsGallery = false

    private var items: [ArtifactSummary] {
        if case let .loaded(items) = self.catalog.media { return items }
        return []
    }

    var body: some View {
        ChatInfoSection(title: "Media and files") {
            if !self.items.isEmpty {
                Button { self.showsGallery = true } label: {
                    HStack(spacing: 1) {
                        Text("See all").font(OpenClawType.footnoteMedium).foregroundStyle(OpenClawBrand.textStrong)
                        Image(systemName: "chevron.right").font(OpenClawType.caption2SemiBold)
                            .foregroundStyle(OpenClawBrand.textTertiary)
                    }.contentShape(.rect)
                }
                .buttonStyle(.plain).accessibilityLabel(Text("See all media and files"))
                .accessibilityIdentifier("chat-info-media-see-all")
            }
        } content: {
            self.card
        }
        .task(id: [
            self.app.operatorAuthorityGeneration,
            self.attempt,
            self.catalog.accessRevision,
            self.catalog.allowsSavedThumbnails ? 1 : 0,
        ]) {
            await self.catalog.refreshMedia(for: self.visit, in: self.app)
        }
        .modifier(ChatInfoArtifactViewer(visit: self.visit, items: self.items, requestedID: self.$requestedID))
        .navigationDestination(isPresented: self.$showsGallery) {
            ChatInfoGallery(visit: self.visit)
                .environment(self.catalog)
        }
    }

    @ViewBuilder private var card: some View {
        switch self.catalog.media {
        case .loading:
            // Quiet tiles in the strip's box, so arriving items do not move the sections below.
            ScrollView(.horizontal) {
                HStack(spacing: 6) {
                    ForEach(0..<6, id: \.self) { _ in
                        OpenClawBrand.surfaceMuted.frame(width: 72, height: 72)
                            .clipShape(.rect(cornerRadius: ChatInfoVisit.tileRadius))
                    }
                }.padding(12)
            }.scrollDisabled(true).scrollIndicators(.hidden).accessibilityHidden(true)
        case .failed: self.discovery(.failed)
        case let .loaded(items) where items.isEmpty: self.discovery(.empty)
        case let .loaded(items):
            ScrollView(.horizontal) {
                // Ten tiles at most; each tile still waits until it is on screen before fetching.
                HStack(spacing: 6) {
                    ForEach(items.prefix(ChatInfoVisit.stripLimit), id: \.id) { item in
                        ChatInfoMediaButton(
                            visit: self.visit,
                            item: item,
                            stripVisible: self.stripVisible,
                            isOpening: self.requestedID != nil,
                            open: { self.requestedID = item.id })
                            .frame(width: 72, height: 72).clipShape(.rect(cornerRadius: ChatInfoVisit.tileRadius))
                    }
                    if items.count > ChatInfoVisit.stripLimit {
                        Button { self.showsGallery = true } label: {
                            VStack(spacing: 5) {
                                Image(systemName: "square.grid.2x2").font(OpenClawType.title3)
                                    .accessibilityHidden(true)
                                Text("See all").font(OpenClawType.footnoteMedium)
                            }
                            .foregroundStyle(OpenClawBrand.textStrong)
                            .frame(width: 72, height: 72)
                            .background(OpenClawBrand.selection, in: .rect(cornerRadius: ChatInfoVisit.tileRadius))
                        }
                        .buttonStyle(.plain).accessibilityLabel(Text("See all media and files"))
                        .accessibilityIdentifier("chat-info-media-see-all-tile")
                    }
                }.padding(12)
            }.scrollIndicators(.hidden).accessibilityIdentifier("chat-info-media-strip")
                // The parent scrolls vertically; the tiles themselves observe the horizontal viewport.
                .onScrollVisibilityChange(threshold: 0.16) { self.stripVisible = $0 }
        }
    }

    private func discovery(_ state: ChatInfoDiscoveryRow.State) -> some View {
        self.visit.mediaDiscovery(state) { self.attempt += 1 }
    }

    static func symbol(for item: ArtifactSummary) -> String {
        switch item.type {
        case "image": "photo"
        case "video": "film"
        case "audio": "waveform"
        default:
            if let mime = item.mimetype, let kind = UTType(mimeType: mime), kind.conforms(to: .sourceCode) {
                "chevron.left.forwardslash.chevron.right"
            } else {
                "doc"
            }
        }
    }
}

/// One tappable artifact; the strip and the gallery size it.
struct ChatInfoMediaButton: View {
    let visit: ChatInfoVisit
    let item: ArtifactSummary
    let stripVisible: Bool
    let isOpening: Bool
    let open: () -> Void
    @Environment(ChatInfoCatalog.self) private var catalog
    @Environment(NodeAppModel.self) private var app

    var body: some View {
        let supported = self.item.download["mode"]?.value as? String != "unsupported"
        let key = self.catalog.previewKey(self.item)
        let available = !self.catalog.missing.contains(self.item.id)
        let current = { @MainActor in
            self.catalog.previewKey(self.item) == key && !self.catalog.missing.contains(self.item.id) &&
                self.catalog.accessRevision == self.visit.model.sessionAccessRevision
        }
        Button(action: self.open) {
            ChatInfoMediaTile(
                symbol: ChatInfoMedia.symbol(for: self.item),
                name: self.item.type == "image" ? nil : self.item.title,
                isImage: supported && available && self.item.type == "image",
                stripVisible: self.stripVisible,
                cached: available ? ChatInfoThumbnails.image(for: key) : nil)
            {
                guard current() else { throw CancellationError() }
                let store = self.catalog.thumbnails
                let diskKey = store?.isCurrent(in: self.app) == true ? store?.key(for: self.item.id) : nil
                var saved: OpenClawChatMediaData?
                if let store, let diskKey { saved = try? await store.cache.cachedMedia(diskKey) }
                guard current() else { throw CancellationError() }
                let media: OpenClawChatMediaData
                do {
                    media = try await self.visit.readArtifact(self.item, thumbnail: true, saved: saved, in: self.app)
                } catch let error as GatewayResponseError
                    where error.details["type"]?.stringValue == "artifact_not_found"
                {
                    if current() { await self.catalog.removePreview(self.item) }
                    throw error
                }
                let image: UIImage
                do {
                    image = try await ChatInfoThumbnails.store(media.data, for: key, isCurrent: {
                        current() && (saved == nil || store?.isCurrent(in: self.app) == true)
                    })
                } catch {
                    if (error as? URLError)?.code == .cannotDecodeContentData,
                       saved != nil, let store, let diskKey, current(), store.isCurrent(in: self.app)
                    {
                        try? await store.cache.removeImages(for: diskKey)
                    }
                    throw error
                }
                if saved == nil, let store, let diskKey, store.isCurrent(in: self.app) {
                    try? await store.cache.storeMedia(media, for: diskKey)
                }
                guard current() else { throw CancellationError() }
                return image
            }
            .id(available ? key : nil)
        }.buttonStyle(.plain).accessibilityLabel(Text(verbatim: self.item.title))
            .accessibilityIdentifier("chat-info-media-" + self.item.id)
            .disabled(!supported || self.isOpening)
    }
}

/// Opens a requested artifact the same way from the strip and the gallery: images in Quick Look, files in Share.
struct ChatInfoArtifactViewer: ViewModifier {
    let visit: ChatInfoVisit
    let items: [ArtifactSummary]
    @Binding var requestedID: String?
    @Environment(ChatInfoCatalog.self) private var catalog
    @Environment(NodeAppModel.self) private var app
    @State private var sharedFile: ChatDownloadedFile?
    @State private var imageFile: ChatDownloadedFile?
    @State private var previewURL: URL?

    func body(content: Content) -> some View {
        content
            .task(id: self.requestedID) {
                guard let id = self.requestedID, let item = self.items.first(where: { $0.id == id }) else { return }
                defer { if self.requestedID == id { self.requestedID = nil } }
                do {
                    let data = try await self.visit.readArtifact(item, thumbnail: false, in: self.app).data
                    let file = try await Task.detached(priority: .userInitiated) {
                        try ChatDownloadedFile(data: data, fileName: item.title)
                    }.value
                    try Task.checkCancellation()
                    self.catalog.restorePreview(item)
                    if item.type == "image" { self.imageFile = file
                        self.previewURL = file.url
                    } else { self.sharedFile = file }
                } catch {
                    guard !Task.isCancelled else { return }
                    if (error as? GatewayResponseError)?.details["type"]?.stringValue == "artifact_not_found" {
                        await self.catalog.removePreview(item)
                    }
                    self.app.toasts.post(.failure(String(localized: "Couldn’t open this file")))
                }
            }
            .quickLookPreview(self.$previewURL)
            .onChange(of: self.previewURL) { _, url in if url == nil { self.imageFile = nil } }
            .sheet(item: self.$sharedFile) { file in OpenClawChatFileShareSheet(
                fileURL: file.url,
                onCompletion: { _ = file }) }
    }
}

@MainActor
enum ChatInfoThumbnails {
    private static let images: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.totalCostLimit = 64 * 1024 * 1024
        return cache
    }()

    static func clear() {
        self.images.removeAllObjects()
    }

    static func image(for key: String) -> UIImage? {
        self.images.object(forKey: key as NSString)
    }

    static func remove(_ key: String) {
        self.images.removeObject(forKey: key as NSString)
    }

    static func store(
        _ data: Data,
        for key: String,
        isCurrent: @MainActor () -> Bool = { true }) async throws -> UIImage
    {
        let width = IOSMediaArtifactLoader.tilePreviewWidth
        let image = try await Task.detached(priority: .userInitiated) {
            try autoreleasepool {
                guard let source = CGImageSourceCreateWithData(data as CFData, nil),
                      let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                          kCGImageSourceCreateThumbnailFromImageAlways: true,
                          kCGImageSourceCreateThumbnailWithTransform: true,
                          kCGImageSourceThumbnailMaxPixelSize: width,
                          kCGImageSourceShouldCacheImmediately: true,
                      ] as CFDictionary)
                else { throw URLError(.cannotDecodeContentData) }
                return UIImage(cgImage: thumbnail)
            }
        }.value
        try Task.checkCancellation()
        guard isCurrent() else { throw CancellationError() }
        let pixels = image.size.width * image.scale * image.size.height * image.scale
        self.images.setObject(image, forKey: key as NSString, cost: Int(pixels) * 4)
        return image
    }
}

private struct ChatInfoMediaTile: View {
    let symbol: String
    let name: String?
    let isImage: Bool
    let stripVisible: Bool
    let cached: UIImage?
    let load: () async throws -> UIImage
    @State private var visible = false
    @State private var image: UIImage?

    var body: some View {
        let shown = self.image ?? self.cached
        let canLoad = self.isImage && self.stripVisible && self.visible && shown == nil
        OpenClawBrand.surfaceMuted
            .overlay {
                if let image = shown {
                    Image(uiImage: image).resizable().scaledToFill().accessibilityHidden(true)
                } else if let name = self.name {
                    VStack(spacing: 5) {
                        Image(systemName: self.symbol).font(.title3)
                        Text(verbatim: name).font(OpenClawType.caption2).lineLimit(1).truncationMode(.middle)
                    }
                    .foregroundStyle(OpenClawBrand.textSecondary).padding(.horizontal, 7).accessibilityHidden(true)
                } else {
                    Image(systemName: self.symbol).font(.title3).foregroundStyle(OpenClawBrand.textSecondary)
                }
            }
            .clipped()
            .contentShape(.rect)
            .onScrollVisibilityChange(threshold: 0.01) { self.visible = $0 }
            .task(id: canLoad) {
                // A failed read tries again while the tile stays on screen; showing it again starts over.
                guard canLoad else { return }
                for pause in [0, 1, 3, 9] {
                    try? await Task.sleep(for: .seconds(pause))
                    guard !Task.isCancelled else { return }
                    if let image = try? await self.load() {
                        if !Task.isCancelled { self.image = image }
                        return
                    }
                }
            }
    }
}
