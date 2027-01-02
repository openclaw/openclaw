import Foundation
import ImageIO
import SwiftUI

#if canImport(AppKit)
import AppKit
#elseif canImport(UIKit)
import UIKit
#endif

enum ChatMediaImageDecoder {
    static let maximumThumbnailPixels = 2048
    static let composerPreviewShortSidePixels = 56 * 3

    static func decode(_ data: Data, maxPixelSize: Int = maximumThumbnailPixels) -> OpenClawPlatformImage? {
        self.decodePixels(data, maxPixelSize: maxPixelSize).map(self.platformImage)
    }

    static func decodePixels(_ data: Data, maxPixelSize: Int) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetCount(source) > 0
        else { return nil }
        return self.decode(source, maxPixelSize: maxPixelSize)
    }

    static func decodeComposerPreview(_ data: Data) -> OpenClawPlatformImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int,
              width > 0, height > 0
        else { return nil }
        let shortSide = min(width, height)
        let target = min(shortSide, self.composerPreviewShortSidePixels)
        let maxPixelSize = (max(width, height) * target + shortSide - 1) / shortSide
        return self.decode(source, maxPixelSize: maxPixelSize).map(self.platformImage)
    }

    static func composerPreviewPixels(from image: CGImage) -> CGImage? {
        let width = image.width
        let height = image.height
        guard width > 0, height > 0 else { return nil }
        let shortSide = min(width, height)
        guard shortSide > self.composerPreviewShortSidePixels else { return image }
        let targetShort = self.composerPreviewShortSidePixels
        let targetWidth = width <= height
            ? targetShort
            : max(1, (width * targetShort + height / 2) / height)
        let targetHeight = height <= width
            ? targetShort
            : max(1, (height * targetShort + width / 2) / width)
        guard let context = CGContext(
            data: nil,
            width: targetWidth,
            height: targetHeight,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
        else { return image }
        context.interpolationQuality = .medium
        context.draw(image, in: CGRect(x: 0, y: 0, width: targetWidth, height: targetHeight))
        return context.makeImage() ?? image
    }

    static func decode(_ source: CGImageSource, maxPixelSize: Int) -> CGImage? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    static func platformImage(_ cgImage: CGImage) -> OpenClawPlatformImage {
        #if canImport(AppKit)
        return NSImage(cgImage: cgImage, size: .zero)
        #elseif canImport(UIKit)
        return UIImage(cgImage: cgImage)
        #endif
    }
}

@MainActor
public final class OpenClawChatImageMemory {
    public nonisolated init() {}

    #if os(iOS)
    @MainActor @Observable
    final class Tile {
        private weak var memory: OpenClawChatImageMemory?
        private let key: NSString
        private(set) var image: UIImage?
        private(set) var isPreview = false
        private(set) var removed = false
        private(set) var cleared = false

        init(memory: OpenClawChatImageMemory? = nil, key: NSString = "") {
            self.memory = memory
            self.key = key
        }

        func store(_ image: UIImage, isPreview: Bool = false) {
            guard !self.cleared, !self.removed, !isPreview || self.image == nil else { return }
            self.image = image
            self.isPreview = isPreview
            let cost = image.cgImage.map { $0.bytesPerRow * $0.height }
                ?? Int(image.size.width * image.size.height * image.scale * image.scale * 4)
            self.memory?.images.setObject(self, forKey: self.key, cost: cost)
        }

        func invalidate(removed: Bool = false) {
            self.image = nil
            self.removed = removed
            self.cleared = !removed
            self.memory?.images.removeObject(forKey: self.key)
        }
    }

    private lazy var live = NSMapTable<NSString, Tile>.strongToWeakObjects()
    private lazy var images: NSCache<NSString, Tile> = {
        let cache = NSCache<NSString, Tile>()
        cache.countLimit = 64
        cache.totalCostLimit = 48 * 1024 * 1024
        return cache
    }()

    private func key(_ value: OpenClawChatMediaCacheKey) -> NSString {
        "\(value.gatewayID.utf8.count):\(value.gatewayID)\(value.scope)\(value.artifactID)" as NSString
    }

    fileprivate func tile(_ value: OpenClawChatMediaCacheKey, preview: OpenClawChatMediaCacheKey?) -> Tile {
        let key = self.key(value)
        if let existing = self.live.object(forKey: key) { return existing }
        let tile = Tile(memory: self, key: key)
        self.live.setObject(tile, forKey: key)
        if let preview, let previous = self.live.object(forKey: self.key(preview)), let image = previous.image {
            tile.store(image, isPreview: previous.isPreview)
            self.images.removeObject(forKey: self.key(preview))
            self.live.removeObject(forKey: self.key(preview))
        }
        return tile
    }
    #endif

    func clear() {
        #if os(iOS)
        for case let tile as Tile in self.live.objectEnumerator()?.allObjects ?? [] {
            tile.invalidate()
        }
        self.live.removeAllObjects()
        self.images.removeAllObjects()
        #endif
    }

    func remove(_ value: OpenClawChatMediaCacheKey) {
        #if os(iOS)
        self.live.object(forKey: self.key(value))?.invalidate(removed: true)
        #endif
    }
}

#if os(iOS)
extension OpenClawChatImageScope {
    @MainActor
    func tile(_ id: String, preview: String? = nil) -> OpenClawChatImageMemory.Tile {
        self.memory.tile(self.key(id), preview: preview.map(self.key))
    }
}

@MainActor
enum ChatMediaImageMemory {
    private static var sizes = ChatMediaImageSizes(capacity: 512)

    static func size(for artifactId: String) -> CGSize? {
        self.sizes[artifactId]
    }

    static func storeSize(_ size: CGSize, for artifactId: String) {
        self.sizes.store(size, for: artifactId)
    }
}

struct ChatMediaImageSizes {
    private let capacity: Int
    private var entries: [String: CGSize] = [:]
    private var keys: [String] = []
    private var next = 0

    init(capacity: Int) {
        precondition(capacity > 0)
        self.capacity = capacity
    }

    subscript(key: String) -> CGSize? {
        self.entries[key]
    }

    mutating func store(_ size: CGSize, for key: String) {
        if self.entries.updateValue(size, forKey: key) != nil { return }
        if self.keys.count < self.capacity {
            self.keys.append(key)
        } else {
            self.entries.removeValue(forKey: self.keys[self.next])
            self.keys[self.next] = key
            self.next = (self.next + 1) % self.capacity
        }
    }
}

/// Only the moving gradient changes; the tile stays opaque and its outline stays still.
private struct ChatImageLoadingSurface: View {
    let animates: Bool
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let level: Double = self.colorScheme == .dark ? 40 : 233
        let base = Color(white: level / 255)
        if self.animates {
            let shoulder = Color(white: (level + 1) / 255)
            let peak = Color(white: (level + 3) / 255)
            TimelineView(.animation(minimumInterval: 1.0 / 24)) { context in
                // A band 1.2 tiles wide travels fully offscreen in 3.7 s, then rests for 0.5 s.
                let elapsed = context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 4.2)
                let leading = -1.2 + 2.2 * min(elapsed / 3.7, 1)
                LinearGradient(
                    colors: [base, shoulder, peak, shoulder, base],
                    startPoint: UnitPoint(x: leading, y: 0.5),
                    endPoint: UnitPoint(x: leading + 1.2, y: 0.5))
            }
        } else {
            base
        }
    }
}

struct ChatImageLoadFailure: View {
    var fullScreen = false
    let retry: () -> Void

    var body: some View {
        VStack(spacing: 6) {
            Image(systemName: "photo.badge.exclamationmark")
                .font(self.fullScreen ? .system(size: 36) : OpenClawChatTypography.footnote)
                .padding(.bottom, self.fullScreen ? 6 : 0)
                .accessibilityHidden(true)
            Text(String(localized: "Couldn’t load image."))
                .padding(.bottom, self.fullScreen ? 6 : 0)
            Button(action: self.retry) {
                Text(String(localized: "Try again"))
                    .padding(.horizontal, self.fullScreen ? 16 : 0)
                    .frame(minHeight: 44)
                    .background {
                        if self.fullScreen { Capsule().fill(.quaternary) }
                    }
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .foregroundStyle(.primary)
        }
        .font(self.fullScreen ? OpenClawChatTypography.body : OpenClawChatTypography.footnote)
        .foregroundStyle(.secondary)
        .multilineTextAlignment(.center)
        .padding(8)
    }
}

struct ChatUserImageSource {
    let loadID: String
    let memoryAlias: String?
    let local: OpenClawChatMediaData?

    static func isRenderable(_ att: OpenClawChatMessageContent) -> Bool {
        self.pageID(att) != nil
    }

    static func pageID(_ att: OpenClawChatMessageContent) -> String? {
        guard att.mediaKind == .image else { return nil }
        if let source = OpenClawChatInboundMedia.canonicalSource(att.url), att.localImageData == nil {
            return source
        }
        return att.hasInlineImagePayload ? att.photoPreviewID.map { "sent:\($0)" } : nil
    }

    @MainActor
    init?(_ att: OpenClawChatMessageContent) {
        guard let id = Self.pageID(att) else { return nil }
        self.loadID = id
        if let data = att.localImageData {
            self.memoryAlias = nil
            self.local = OpenClawChatMediaData(data: data, mimeType: att.mimeType ?? "image/jpeg")
            // The box takes its size before the first frame, from the header alone.
            if ChatMediaImageMemory.size(for: id) == nil, let size = Self.pixelSize(data) {
                ChatMediaImageMemory.storeSize(size, for: id)
            }
        } else {
            guard OpenClawChatInboundMedia.canonicalSource(att.url) != nil else { return nil }
            self.memoryAlias = att.photoPreviewID.map { "sent:\($0)" }
            self.local = nil
        }
    }

    private static func pixelSize(_ data: Data) -> CGSize? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int
        else { return nil }
        // EXIF orientations 5 to 8 turn the image a quarter.
        let turned = ((properties[kCGImagePropertyOrientation] as? Int) ?? 1) >= 5
        return turned ? CGSize(width: height, height: width) : CGSize(width: width, height: height)
    }
}

/// The image's box in the transcript, from the Control UI's preview rule
/// (ui/src/pages/chat/components/chat-image-preview-size.ts): the source's own width between 160
/// and 400 points, no taller than 360, and 400 by 267 (3:2) when the size is unknown. Narrower
/// columns scale the box down. Its height follows only its width, never the height the row offers,
/// so a row laid out at a stale height cannot squeeze it.
struct ChatImageBox: Layout {
    let size: CGSize

    init(pixelSize: CGSize?, maxWidth: CGFloat = .infinity) {
        guard let pixelSize, pixelSize.width > 0, pixelSize.height > 0 else {
            let width = min(400, maxWidth)
            self.size = CGSize(width: width, height: width / 1.5)
            return
        }
        let ratio = pixelSize.width / pixelSize.height
        let width = min(max(pixelSize.width, 160), 400, 360 * ratio, maxWidth)
        self.size = CGSize(width: width, height: width / ratio)
    }

    /// A square gallery tile (a user message with several images).
    init(tile side: CGFloat) {
        self.size = CGSize(width: side, height: side)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews _: Subviews, cache _: inout ()) -> CGSize {
        let width = min(self.size.width, proposal.width ?? self.size.width)
        return CGSize(width: width, height: width * self.size.height / self.size.width)
    }

    func placeSubviews(in bounds: CGRect, proposal _: ProposedViewSize, subviews: Subviews, cache _: inout ()) {
        for subview in subviews {
            subview.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
        }
    }
}
#endif

@MainActor
struct ChatMediaImageAttachment: View {
    private enum LoadState {
        case loading
        case loaded(OpenClawPlatformImage)
        case removed
        case unavailable
    }

    let artifactId: String
    let label: String
    let resolverReady: Bool
    /// The message's images, so the viewer can page through them. Empty means just this one.
    let gallery: [ChatImageViewerItem]
    let load: @MainActor @Sendable (String) async throws -> OpenClawChatLoadedMedia?
    #if os(iOS)
    /// The source's pixel size, when the Gateway sends it.
    let gatewaySize: CGSize?
    /// Set for a square gallery tile; the image fills it.
    let tileSide: CGFloat?
    /// The widest the box may be, below the Control UI's 400 pt preview cap.
    let maxWidth: CGFloat
    /// What VoiceOver reads while the bytes load, when the label alone would not say so.
    let loadingLabel: String?
    /// The viewer's loader, when the transcript's reads a smaller rendition than the original.
    let viewerLoad: (@MainActor @Sendable (String) async throws -> OpenClawChatLoadedMedia?)?
    private let imageScope: OpenClawChatImageScope?
    private let scopedTile: OpenClawChatImageMemory.Tile?
    @State private var uncachedTile = OpenClawChatImageMemory.Tile()
    private var tile: OpenClawChatImageMemory.Tile {
        self.scopedTile ?? self.uncachedTile
    }

    /// Keeps the last known size while an evicted image reloads.
    @State private var rememberedSize: CGSize?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.openClawChatGateway) private var gateway
    @Environment(\.imageComment) private var imageComment
    @Environment(\.openClawReadingPosition) private var readingPosition
    #endif

    #if os(iOS)
    @State private var failed = false
    private var state: LoadState {
        if self.tile.removed { return .removed }
        if let image = self.tile.image { return .loaded(image) }
        return self.failed || self.tile.cleared ? .unavailable : .loading
    }
    #else
    @State private var state: LoadState
    #endif
    @State private var retryGeneration = 0
    #if os(macOS)
    @State private var showsFullImage = false
    #endif

    init(
        artifactId: String,
        label: String,
        width: Int?,
        height: Int?,
        tileSide: CGFloat? = nil,
        maxWidth: CGFloat = .infinity,
        imageScope: OpenClawChatImageScope? = nil,
        memoryAlias: String? = nil,
        loadingLabel: String? = nil,
        resolverReady: Bool,
        gallery: [ChatImageViewerItem] = [],
        load: @escaping @MainActor @Sendable (String) async throws -> OpenClawChatLoadedMedia?,
        viewerLoad: (@MainActor @Sendable (String) async throws -> OpenClawChatLoadedMedia?)? = nil)
    {
        self.artifactId = artifactId
        self.label = label
        self.resolverReady = resolverReady
        self.gallery = gallery
        self.load = load
        #if os(iOS)
        self.tileSide = tileSide
        self.maxWidth = maxWidth
        self.loadingLabel = loadingLabel
        self.viewerLoad = viewerLoad
        if let width, let height, width > 0, height > 0 {
            self.gatewaySize = CGSize(width: width, height: height)
        } else {
            self.gatewaySize = nil
        }
        self.imageScope = imageScope
        self.scopedTile = imageScope?.tile(artifactId, preview: memoryAlias)
        self._rememberedSize = State(initialValue: ChatMediaImageMemory.size(for: artifactId)
            ?? memoryAlias.flatMap(ChatMediaImageMemory.size(for:)))
        #else
        self._state = State(initialValue: .loading)
        #endif
    }

    var body: some View {
        #if os(iOS)
        self.boxedImage
            .task(
                id: "\(self.artifactId):\(self.resolverReady):\(self.retryGeneration):\(ObjectIdentifier(self.tile))")
            {
                await self.loadImage()
            }
        #else
        self.legacyBody
        #endif
    }

    #if os(iOS)
    private var pixelSize: CGSize? {
        if let known = self.gatewaySize ?? self.rememberedSize { return known }
        guard case let .loaded(image) = self.state else { return nil }
        return image.size
    }

    /// When dimensions are missing, only the placeholder uses the 3:2 fallback.
    private var boxedImage: some View {
        // The bubble's corner: the Control UI pairs 20 px images with 18 px bubbles
        // (ui/src/styles/chat/message-layout.css:546-553, grouped.css:2089-2097).
        let shape = RoundedRectangle(cornerRadius: ChatImageViewerThumbnail.cornerRadius, style: .continuous)
        let box = self.tileSide.map { ChatImageBox(tile: $0) }
            ?? ChatImageBox(pixelSize: self.pixelSize, maxWidth: self.maxWidth)
        return box {
            ZStack {
                shape.fill(OpenClawChatTheme.assistantText.opacity(0.07))
                switch self.state {
                case .loading:
                    ChatImageLoadingSurface(animates: self.resolverReady && !self.reduceMotion)
                        .accessibilityHidden(true)
                        .allowsHitTesting(false)
                case let .loaded(image):
                    Button {
                        ChatImageViewerController.present(
                            items: ChatImageViewerItem.viewerItems(
                                self.gallery,
                                opening: self.artifactId,
                                label: self.label),
                            artifactId: self.artifactId,
                            thumbnail: image,
                            usesReducedThumbnails: self.viewerLoad != nil,
                            comment: self.imageComment,
                            onReplacement: { id in
                                if id == self.artifactId { self.retryGeneration &+= 1 }
                            },
                            onRemoval: { id in
                                if let imageScope {
                                    imageScope.memory.remove(imageScope.key(id))
                                } else if id == self.artifactId {
                                    self.tile.invalidate(removed: true)
                                }
                            },
                            display: self.gateway?.displayImage,
                            load: self.viewerLoad ?? self.load)
                    } label: {
                        // The UIKit thumbnail is the zoom source; the overlay gives the button its hit area.
                        ChatImageViewerThumbnail(
                            image: image,
                            artifactId: self.artifactId,
                            fillsProposal: true)
                            .allowsHitTesting(false)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                            .overlay { Color.clear.contentShape(Rectangle()) }
                    }
                    .buttonStyle(.plain)
                    .transition(.opacity)
                    .accessibilityLabel(self.label)
                    .accessibilityAddTraits(.isImage)
                    .accessibilityHint(String(localized: "Opens the image full screen."))
                case .removed:
                    Text(String(localized: "Image removed."))
                        .font(OpenClawChatTypography.footnote)
                        .foregroundStyle(.secondary)
                case .unavailable:
                    ChatImageLoadFailure {
                        self.retryGeneration &+= 1
                    }
                }
            }
            .clipShape(shape)
            .overlay(shape.strokeBorder(Color.white.opacity(0.08), lineWidth: 1))
        }
        .accessibilityElement(children: .contain)
        // The loaded image's button carries the name itself; the placeholder and the failed box
        // keep it on the box.
        .accessibilityLabel(self.boxAccessibilityLabel)
    }

    private var boxAccessibilityLabel: Text {
        switch self.state {
        case .loaded: Text(verbatim: "")
        case .loading: Text(self.loadingLabel ?? self.label)
        case .removed, .unavailable: Text(self.label)
        }
    }

    private func displayDecodedImage(_ image: UIImage?) {
        guard !Task.isCancelled else { return }
        guard let image else {
            if !self.isLoaded { self.failed = true }
            return
        }
        let size = CGSize(width: image.size.width * image.scale, height: image.size.height * image.scale)
        if self.tileSide == nil, self.pixelSize == nil { self.readingPosition?.imageWillResize() }
        ChatMediaImageMemory.storeSize(size, for: self.artifactId)
        self.rememberedSize = size
        self.tile.store(image)
    }
    #else
    private var legacyBody: some View {
        Group {
            switch self.state {
            case .loading:
                HStack(spacing: 8) {
                    ProgressView()
                    Text(String(localized: "Loading image…"))
                        .font(OpenClawChatTypography.footnote)
                        .foregroundStyle(.secondary)
                }
                .frame(minHeight: 88)
                .frame(maxWidth: .infinity)
            case let .loaded(image):
                Button {
                    self.showsFullImage = true
                } label: {
                    OpenClawPlatformImageFactory.image(image)
                        .resizable()
                        .scaledToFit()
                        .frame(maxHeight: 320)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(Color.white.opacity(0.12), lineWidth: 1))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(self.label)
                .accessibilityHint(String(localized: "Opens image preview"))
                .sheet(isPresented: self.$showsFullImage) {
                    ChatMediaImagePreview(image: image) { self.showsFullImage = false }
                }
            case .removed, .unavailable:
                ChatMediaUnavailableRow(
                    systemImage: "photo.badge.exclamationmark",
                    message: String(localized: "Image unavailable"))
                {
                    self.retryGeneration &+= 1
                }
            }
        }
        .task(id: "\(self.artifactId):\(self.resolverReady):\(self.retryGeneration)") {
            await self.loadImage()
        }
    }
    #endif

    private var isLoaded: Bool {
        if case .loaded = self.state { return true }
        return false
    }

    #if os(iOS)
    private func handleDisplayUpdate(_ update: OpenClawChatImageUpdate) {
        guard !Task.isCancelled else { return }
        switch update {
        case let .image(pixels, _): self.displayDecodedImage(UIImage(cgImage: pixels))
        case .removed:
            self.tile.invalidate(removed: true)
        case .unavailable:
            if !self.isLoaded, self.resolverReady { self.failed = true }
        }
    }
    #endif

    private func markUnavailableIfUnloaded() {
        #if os(iOS)
        if !self.isLoaded { self.failed = true }
        #else
        self.state = .unavailable
        #endif
    }

    private func loadImage() async {
        #if os(iOS)
        guard !self.tile.removed else { return }
        if let display = self.gateway?.displayImage,
           await display(self.artifactId, .intermediate, { self.handleDisplayUpdate($0) })
        {
            return
        }
        if self.isLoaded, !self.tile.isPreview { return }
        guard self.resolverReady else { return }
        let wasLoaded = self.isLoaded
        if !wasLoaded { self.failed = false }
        #else
        guard self.resolverReady else {
            self.state = .unavailable
            return
        }
        self.state = .loading
        #endif
        do {
            guard let loaded = try await self.load(self.artifactId), !Task.isCancelled else {
                if !Task.isCancelled { self.markUnavailableIfUnloaded() }
                return
            }
            guard case let .data(media) = loaded,
                  media.mimeType.lowercased().hasPrefix("image/")
            else {
                self.markUnavailableIfUnloaded()
                return
            }
            let image = await Task.detached(priority: .userInitiated) {
                ChatMediaImageDecoder.decode(media.data)
            }.value
            guard !Task.isCancelled else { return }
            #if os(iOS)
            if wasLoaded || self.reduceMotion {
                self.displayDecodedImage(image)
            } else {
                withAnimation(.easeOut(duration: 0.2)) {
                    self.displayDecodedImage(image)
                }
            }
            #else
            self.state = image.map(LoadState.loaded) ?? .unavailable
            #endif
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            self.markUnavailableIfUnloaded()
        }
    }
}
