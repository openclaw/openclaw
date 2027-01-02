#if os(iOS)
import CoreGraphics
import OpenClawKit
import Photos
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// The newest photos and videos in the library for the "+" sheet's photo row. Nothing is read before the person has
/// allowed
/// access; asking happens only when they tap the row's card.
@MainActor
@Observable
final class ChatRecentPhotosLibrary {
    enum Access: Equatable {
        case loading
        case notDetermined
        case full
        case limited
        case denied
        /// Screen Time or device management: the person can't grant access in Settings.
        case restricted
    }

    private(set) var access: Access = .loading
    private(set) var assets: [PHAsset] = []
    private(set) var refreshID = 0

    nonisolated static let limit = 24

    func refresh() async {
        let (access, assets) = await Self.fetchLibrary()
        guard !Task.isCancelled else { return }
        self.access = access
        self.assets = assets
    }

    /// The system prompt. Read and write is the only level that lets an app read photos; nothing is written.
    func requestAccess() {
        PHPhotoLibrary.requestAuthorization(for: .readWrite) { @Sendable _ in
            Task { @MainActor in self.refreshID += 1 }
        }
    }

    /// The system's own sheet for changing which photos a limited grant covers.
    func chooseMorePhotos() {
        guard let presenter = Self.topViewController() else { return }
        PHPhotoLibrary.shared().presentLimitedLibraryPicker(from: presenter) { @Sendable _ in
            Task { @MainActor in self.refreshID += 1 }
        }
    }

    /// PhotoKit can wait for the photo library service even on the first query.
    @concurrent
    private nonisolated static func fetchLibrary() async -> (Access, [PHAsset]) {
        let access = Self.currentAccess()
        guard !Task.isCancelled, access == .full || access == .limited else { return (access, []) }
        let options = PHFetchOptions()
        options.fetchLimit = Self.limit
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        options.predicate = NSPredicate(
            format: "mediaType IN %@",
            [PHAssetMediaType.image.rawValue, PHAssetMediaType.video.rawValue])
        let result = PHAsset.fetchAssets(with: options)
        var assets: [PHAsset] = []
        result.enumerateObjects { asset, _, _ in assets.append(asset) }
        return (access, assets)
    }

    private nonisolated static func currentAccess() -> Access {
        switch PHPhotoLibrary.authorizationStatus(for: .readWrite) {
        case .notDetermined: .notDetermined
        case .authorized: .full
        case .limited: .limited
        case .denied: .denied
        case .restricted: .restricted
        @unknown default: .denied
        }
    }

    private static func topViewController() -> UIViewController? {
        let scene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive }
        var top = scene?.keyWindow?.rootViewController
        while let next = top?.presentedViewController {
            top = next
        }
        return top
    }
}

/// A recent asset, staged through the same tile and attachment pipeline as a Photos pick.
@MainActor
struct OpenClawRecentPhotoPick {
    let asset: PHAsset
    let baseName: String
    let preparation: UUID?

    func load(owner: OpenClawChatAttachmentCaptureOwner) async {
        if self.asset.mediaType == .video {
            let resources = PHAssetResource.assetResources(for: self.asset)
            // Prefer the current (edited) movie. Live Photos remain ordinary photos in this row.
            guard let resource = resources.first(where: { $0.type == .fullSizeVideo })
                ?? resources.first(where: { $0.type == .video })
            else { self.reportLoadFailure(owner)
                return
            }
            let type = UTType(resource.uniformTypeIdentifier) ?? .movie
            let metadata = OpenClawChatPickerAttachmentMetadata.resolve(contentType: type)
            let name = "\(self.baseName).\(metadata.fileExtension)"
            let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
                .appendingPathExtension(metadata.fileExtension)
            defer { try? FileManager.default.removeItem(at: url) }
            let options = PHAssetResourceRequestOptions()
            options.isNetworkAccessAllowed = true
            do {
                try await PHAssetResourceManager.default().writeData(for: resource, toFile: url, options: options)
                await owner.viewModel.addVideoAttachment(
                    url: url,
                    fileName: name,
                    mimeType: metadata.mimeType,
                    expectedSession: owner.session,
                    preparation: self.preparation)
            } catch {
                self.reportLoadFailure(owner)
            }
            return
        }
        let options = PHImageRequestOptions()
        options.isNetworkAccessAllowed = true
        options.deliveryMode = .highQualityFormat
        options.version = .current
        let (data, typeIdentifier) = await withCheckedContinuation { continuation in
            typealias Handler = @Sendable (Data?, String?, CGImagePropertyOrientation, [AnyHashable: Any]?) -> Void
            let done: Handler = { data, typeIdentifier, _, _ in
                continuation.resume(returning: (data, typeIdentifier))
            }
            PHImageManager.default().requestImageDataAndOrientation(
                for: self.asset,
                options: options,
                resultHandler: done)
        }
        guard owner.viewModel.isCurrentSession(owner.session) else { return }
        guard let data else {
            self.reportLoadFailure(owner)
            return
        }
        let type = typeIdentifier.flatMap(UTType.init) ?? .jpeg
        let metadata = OpenClawChatPickerAttachmentMetadata.resolve(contentType: type)
        await owner.viewModel.addImageAttachment(
            data: data,
            fileName: "\(self.baseName).\(metadata.fileExtension)",
            mimeType: metadata.mimeType,
            for: owner.session,
            preparation: self.preparation)
    }

    enum PreparedImage: Sendable {
        case ready(data: Data, previewPixels: CGImage?, fileName: String)
        case empty(fileName: String)
        case tooLarge(fileName: String)
        case unsupported(fileName: String)
        case processFailed(fileName: String, error: Error)
        case loadFailed
    }

    var isVideo: Bool {
        self.asset.mediaType == .video
    }

    nonisolated static func prepareImage(asset: PHAsset, baseName: String) async -> PreparedImage {
        let options = PHImageRequestOptions()
        options.isNetworkAccessAllowed = true
        options.deliveryMode = .highQualityFormat
        options.version = .current
        let (data, typeIdentifier) = await withCheckedContinuation { continuation in
            typealias Handler = @Sendable (Data?, String?, CGImagePropertyOrientation, [AnyHashable: Any]?) -> Void
            let done: Handler = { data, typeIdentifier, _, _ in
                continuation.resume(returning: (data, typeIdentifier))
            }
            PHImageManager.default().requestImageDataAndOrientation(
                for: asset,
                options: options,
                resultHandler: done)
        }
        guard let data else { return .loadFailed }
        let type = typeIdentifier.flatMap(UTType.init) ?? .jpeg
        let metadata = OpenClawChatPickerAttachmentMetadata.resolve(contentType: type)
        let fileName = "\(baseName).\(metadata.fileExtension)"
        guard !data.isEmpty else { return .empty(fileName: fileName) }
        if data.count > OpenClawChatViewModel.maxImageSourceBytes { return .tooLarge(fileName: fileName) }
        let uti = UTType(mimeType: metadata.mimeType) ?? .data
        guard uti.conforms(to: .image) else { return .unsupported(fileName: fileName) }
        do {
            let result = try ChatImageProcessor.processForUploadWithImage(data: data)
            let previewPixels = ChatMediaImageDecoder.composerPreviewPixels(from: result.image)
            return .ready(data: result.data, previewPixels: previewPixels, fileName: fileName)
        } catch {
            return .processFailed(fileName: fileName, error: error)
        }
    }

    func commitPreparedImage(
        _ prepared: PreparedImage,
        limits: GatewayAttachmentLimits,
        owner: OpenClawChatAttachmentCaptureOwner)
    {
        guard owner.viewModel.isCurrentSession(owner.session),
              !owner.viewModel.isAttachmentPreparationRemoved(self.preparation)
        else { return }
        switch prepared {
        case let .ready(data, previewPixels, fileName):
            owner.viewModel.commitPreparedImageAttachment(
                data: data,
                previewPixels: previewPixels,
                fileName: fileName,
                limits: limits,
                for: owner.session,
                preparation: self.preparation)
        case let .empty(fileName):
            owner.viewModel.reportAttachmentFailure(
                OpenClawChatViewModel.couldNotAttachMessage(fileName, preparation: self.preparation),
                preparation: self.preparation,
                transient: true)
        case let .tooLarge(fileName):
            owner.viewModel.reportAttachmentFailure(
                OpenClawChatViewModel.tooLargeMessage(fileName, preparation: self.preparation),
                preparation: self.preparation)
        case let .unsupported(fileName):
            owner.viewModel.reportAttachmentFailure(
                OpenClawChatViewModel.unsupportedImageMessage(fileName),
                preparation: self.preparation)
        case let .processFailed(fileName, error):
            owner.viewModel.reportAttachmentFailure(
                OpenClawChatViewModel.imageProcessingMessage(error, fileName: fileName),
                preparation: self.preparation)
        case .loadFailed:
            self.reportLoadFailure(owner)
        }
    }

    private func reportLoadFailure(_ owner: OpenClawChatAttachmentCaptureOwner) {
        guard owner.viewModel.isCurrentSession(owner.session) else { return }
        owner.viewModel.reportAttachmentFailure(
            String(localized: "Couldn’t load this attachment. Try again."),
            preparation: self.preparation,
            transient: true)
    }
}

extension OpenClawChatViewModel {
    /// Stages photos and videos from the "+" sheet's row: each gets its tile at once, then loads in the order picked.
    func addRecentPhotos(_ assets: [PHAsset], owner: OpenClawChatAttachmentCaptureOwner) {
        let picks = assets.map { asset in
            let video = asset.mediaType == .video
            let metadata = OpenClawChatPickerAttachmentMetadata.resolve(contentType: video ? .movie : .jpeg)
            let baseName = OpenClawChatGeneratedAttachmentName.picked(video ? .video : .photo)
            let preparation = self.beginAttachmentPreparation(
                fileName: "\(baseName).\(metadata.fileExtension)",
                mimeType: metadata.mimeType)
            let pick = OpenClawRecentPhotoPick(asset: asset, baseName: baseName, preparation: preparation)
            owner.setReload(preparation, pick.load)
            return pick
        }
        self.runAttachmentPreparation(picks.map(\.preparation)) { @MainActor in
            if picks.count <= 1 {
                for pick in picks {
                    guard self.isCurrentSession(owner.session) else { break }
                    guard !self.isAttachmentPreparationRemoved(pick.preparation) else { continue }
                    await pick.load(owner: owner)
                }
                return
            }
            let limits = await self.transport.attachmentLimits() ?? .legacyClientFallback
            let maxConcurrent = min(picks.count, Self.maxConcurrentAttachmentPreparations)
            await withTaskGroup(of: (Int, OpenClawRecentPhotoPick.PreparedImage?).self) { group in
                var nextToLaunch = 0
                var nextToCommit = 0
                var ready: [Int: OpenClawRecentPhotoPick.PreparedImage?] = [:]

                @MainActor func enqueueNext() {
                    while nextToLaunch < picks.count {
                        let index = nextToLaunch
                        nextToLaunch += 1
                        let pick = picks[index]
                        if pick.isVideo || self.isAttachmentPreparationRemoved(pick.preparation) {
                            ready[index] = nil
                            continue
                        }
                        let asset = pick.asset
                        let baseName = pick.baseName
                        group.addTask(priority: .userInitiated) {
                            let prepared = await OpenClawRecentPhotoPick.prepareImage(asset: asset, baseName: baseName)
                            return (index, prepared)
                        }
                        return
                    }
                }

                @MainActor func drainReady() async -> Bool {
                    while let entry = ready.removeValue(forKey: nextToCommit) {
                        let index = nextToCommit
                        nextToCommit += 1
                        guard self.isCurrentSession(owner.session) else { return false }
                        let pick = picks[index]
                        guard !self.isAttachmentPreparationRemoved(pick.preparation) else { continue }
                        if pick.isVideo {
                            await pick.load(owner: owner)
                        } else if let prepared = entry {
                            pick.commitPreparedImage(prepared, limits: limits, owner: owner)
                        }
                    }
                    return self.isCurrentSession(owner.session)
                }

                for _ in 0..<maxConcurrent {
                    enqueueNext()
                }
                if await !drainReady() {
                    group.cancelAll()
                    return
                }
                for await (index, prepared) in group {
                    ready[index] = prepared
                    if await !drainReady() {
                        group.cancelAll()
                        return
                    }
                    enqueueNext()
                    if await !drainReady() {
                        group.cancelAll()
                        return
                    }
                }
            }
        }
    }
}

/// Quiet metadata over a movie's poster, never part of the tile's measured layout.
struct ChatVideoDurationLabel: View {
    let seconds: TimeInterval

    static func clock(_ seconds: TimeInterval) -> String {
        let whole = seconds.rounded(.down)
        return Duration.seconds(whole).formatted(.time(pattern: whole < 3600 ? .minuteSecond : .hourMinuteSecond))
    }

    var body: some View {
        Text(verbatim: Self.clock(self.seconds))
            .font(OpenClawChatTypography.caption2.weight(.semibold))
            .monospacedDigit()
            .foregroundStyle(.white)
            .shadow(color: .black.opacity(0.9), radius: 1, y: 0.5)
            .lineLimit(1)
            .minimumScaleFactor(0.7)
            .accessibilityHidden(true)
            .allowsHitTesting(false)
    }
}

/// PhotoKit may deliver a quick preview before the final thumbnail at the tile’s pixel size.
struct ChatRecentPhotoThumbnail: View {
    let asset: PHAsset
    let side: CGFloat
    @Environment(\.displayScale) private var displayScale
    @State private var image: UIImage?

    var body: some View {
        Color(uiColor: .secondarySystemFill)
            .overlay {
                if let image = self.image {
                    Image(uiImage: image).resizable().scaledToFill()
                } else {
                    Image(systemName: "photo").foregroundStyle(.tertiary)
                }
            }
            .clipped()
            .task(id: self.side * self.displayScale) {
                let pixels = self.side * self.displayScale
                for await image in await Self.images(for: self.asset, pixels: pixels) {
                    guard !Task.isCancelled else { return }
                    self.image = image
                }
            }
    }

    @concurrent
    private nonisolated static func images(for asset: PHAsset, pixels: CGFloat) async -> AsyncStream<UIImage> {
        let manager = PHImageManager.default()
        let options = PHImageRequestOptions()
        options.deliveryMode = .opportunistic
        options.resizeMode = .fast
        options.isNetworkAccessAllowed = true
        return AsyncStream(bufferingPolicy: .bufferingNewest(1)) { continuation in
            let request = manager.requestImage(
                for: asset,
                targetSize: CGSize(width: pixels, height: pixels),
                contentMode: .aspectFill,
                options: options)
            { @Sendable image, info in
                if let image { continuation.yield(image) }
                if info?[PHImageResultIsDegradedKey] as? Bool != true || info?[PHImageErrorKey] != nil ||
                    info?[PHImageCancelledKey] as? Bool == true
                {
                    continuation.finish()
                }
            }
            continuation.onTermination = { @Sendable reason in
                if case .cancelled = reason { manager.cancelImageRequest(request) }
            }
        }
    }
}
#endif
