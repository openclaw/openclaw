#if os(iOS)
import SwiftUI
import UIKit

/// The complete gallery is metadata; only the first three cards acquire pixels in the transcript.
struct ChatMessagePhotoAlbum {
    struct Page {
        let item: ChatImageViewerItem
        let content: OpenClawChatMessageContent

        var previewID: String {
            self.content.confirmedAlbumPreviewID ?? self.item.artifactId
        }
    }

    let pages: [Page]

    init?(_ attachments: [OpenClawChatMessageContent], sentPhotos: Bool) {
        guard attachments.count >= 5 else { return nil }
        let pages = attachments.compactMap { attachment in
            ChatImageViewerItem.gallery(in: [attachment], sentPhotos: sentPhotos).first.map {
                Page(item: $0, content: attachment)
            }
        }
        guard pages.count >= 5 else { return nil }
        self.pages = pages
    }

    static func preservePreviewIDs(
        in incoming: inout [OpenClawChatMessageContent],
        from previous: [OpenClawChatMessageContent])
    {
        guard incoming.count >= 5, previous.count >= 5 else { return }
        let confirmed = incoming.indices.filter { incoming[$0].mediaKind == .image }
        let prior = previous.filter { $0.mediaKind == .image }
        guard confirmed.count >= 5, confirmed.count == prior.count else { return }

        var sources = Set<String>()
        var previewIDs = Set<String>()
        var carriedIDs: [String] = []
        for (index, old) in zip(confirmed, prior) {
            let new = incoming[index]
            guard let source = OpenClawChatInboundMedia.canonicalSource(new.url),
                  sources.insert(source).inserted
            else { return }
            let carriedID: String
            if let oldSource = OpenClawChatInboundMedia.canonicalSource(old.url) {
                guard oldSource == source, let previewID = old.confirmedAlbumPreviewID else { return }
                carriedID = previewID
            } else {
                guard old.localImageData != nil, let name = old.fileName, !name.isEmpty,
                      name == new.fileName, let size = old.sizeBytes, size == new.sizeBytes,
                      old.mimeType == new.mimeType, let previewID = ChatUserImageSource.pageID(old)
                else { return }
                carriedID = previewID
            }
            guard previewIDs.insert(carriedID).inserted else { return }
            carriedIDs.append(carriedID)
        }
        for (index, previewID) in zip(confirmed, carriedIDs) {
            incoming[index].confirmedAlbumPreviewID = previewID
        }
    }
}

struct ChatMessagePhotoStack: View {
    @Environment(\.openClawChatGateway) private var gateway
    @Environment(\.openClawChatColumn) private var column
    @Environment(\.imageComment) private var imageComment
    @State private var visits: [String: OpenClawChatImageVisit] = [:]
    @State private var previews: [String: UIImage] = [:]
    @State private var removedPreviews: Set<String> = []
    @State private var failedPreviews: Set<String> = []
    @State private var retryGenerations: [String: Int] = [:]
    let album: ChatMessagePhotoAlbum
    var isUploading = false

    /// Back cards turn the same way and peek only above and past the trailing edge of the cover,
    /// so the stack reads as one object leaning into the bubble's side.
    static let cards: [(angle: Double, offset: CGSize)] = [
        (0, .zero),
        (2, CGSize(width: 5, height: -6)),
        (4, CGSize(width: 9, height: -10)),
    ]
    /// Room the back cards take outside the cover; the layout reserves it so nothing overlaps.
    static let peek: CGFloat = 16

    var body: some View {
        let side = min(176, self.column.bubbleAndMediaMaxWidth - Self.peek)
        let ready = self.gateway?.isResolverReady() == true
        let failed = self.album.pages.prefix(Self.cards.count).map(\.item.artifactId).filter {
            self.failedPreviews.contains($0)
        }
        VStack(spacing: 0) {
            self.galleryButton(side: side, ready: ready)
            // Separate controls: the full gallery remains available even if its cover didn’t load.
            if self.album.pages.prefix(Self.cards.count)
                .contains(where: { self.removedPreviews.contains($0.item.artifactId) })
            {
                Text(String(localized: "Image removed."))
                    .font(OpenClawChatTypography.footnote)
                    .foregroundStyle(.secondary)
            }
            if !failed.isEmpty {
                ChatImageLoadFailure {
                    for id in failed {
                        self.retryGenerations[id, default: 0] &+= 1
                    }
                }
                .frame(width: side + Self.peek)
            }
        }
    }

    private func galleryButton(side: CGFloat, ready: Bool) -> some View {
        let label = String(format: String(localized: "%lld images"), Int64(self.album.pages.count))
        let shape = RoundedRectangle(cornerRadius: ChatImageViewerThumbnail.cornerRadius, style: .continuous)
        return Button {
            self.openGallery()
        } label: {
            ZStack(alignment: .bottomLeading) {
                ForEach([2, 1, 0], id: \.self) { index in
                    let page = self.album.pages[index]
                    let id = page.item.artifactId
                    let card = Self.cards[index]
                    ChatImageViewerThumbnail(image: self.previews[page.previewID], artifactId: id, fillsProposal: true)
                        .id(id)
                        .frame(width: side, height: side)
                        .background(OpenClawChatTheme.assistantText.opacity(0.07), in: shape)
                        .background(Color(uiColor: OpenClawChatTheme.canvasUIColor), in: shape)
                        .overlay(shape.strokeBorder(.primary.opacity(index == 0 ? 0.1 : 0.16), lineWidth: 1))
                        // Separates each card from the one behind it, not from the canvas.
                        .shadow(color: .black.opacity(index == 2 ? 0 : 0.18), radius: 3, y: 1)
                        .rotationEffect(.degrees(card.angle))
                        .offset(card.offset)
                        .task(id: "\(id):\(ready):\(self.retryGenerations[id, default: 0])") {
                            let visit = self.visits[id] ?? OpenClawChatImageVisit()
                            self.visits[id] = visit
                            await visit.display { await self.loadPreview(page, ready: ready) }
                        }
                        .onDisappear { self.visits.removeValue(forKey: id)?.cancel() }
                }
                HStack(spacing: 5) {
                    if self.isUploading { ChatAttachmentUploadIndicator().tint(.white) }
                    Text(label)
                        .font(OpenClawChatTypography.footnote.weight(.medium))
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(.black.opacity(0.55), in: Capsule())
                .padding(10)
            }
            .padding(.trailing, Self.peek)
            .padding(.top, Self.peek)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityValue(self.isUploading ? ChatAttachmentUploadIndicator.label : Text(verbatim: ""))
        .accessibilityHint(String(localized: "Opens the image full screen."))
    }

    private func loadPreview(_ page: ChatMessagePhotoAlbum.Page, ready: Bool) async {
        let id = page.item.artifactId
        guard !Task.isCancelled else { return }
        let local = ChatUserImageSource(page.content)?.local
        if local == nil, let display = self.gateway?.displayImage, await display(id, .thumbnail, { update in
            guard !Task.isCancelled else { return }
            switch update {
            case let .image(pixels, _):
                self.previews[page.previewID] = UIImage(cgImage: pixels)
                self.removedPreviews.remove(id)
                self.failedPreviews.remove(id)
            case .removed: self.removePreview(id)
            case .unavailable: self.markPreviewUnavailable(page)
            }
        }) { return }
        guard self.previews[page.previewID] == nil else { return }
        let gateway = ready ? self.gateway : nil
        guard local != nil || gateway != nil else { return }
        let preview: UIImage?
        do {
            preview = try await Self.preview(id, local: local, gateway: gateway)
        } catch is CancellationError {
            return
        } catch {
            preview = nil
        }
        guard !Task.isCancelled else { return }
        if let preview {
            self.previews[page.previewID] = preview
            self.failedPreviews.remove(id)
        } else {
            self.markPreviewUnavailable(page)
        }
    }

    /// A card-sized rendition: the bytes the phone holds, else the Gateway's smallest one.
    private static func preview(
        _ id: String,
        local: OpenClawChatMediaData?,
        gateway: ChatGatewayResources?) async throws -> UIImage?
    {
        let media: OpenClawChatMediaData? = if let local {
            local
        } else {
            try await gateway?.loadImageThumbnail(id)
        }
        guard let media, !Task.isCancelled else { return nil }
        return await Task.detached(priority: .userInitiated) {
            ChatMediaImageDecoder.decode(media.data, maxPixelSize: 480)
        }.value
    }

    private func markPreviewUnavailable(_ page: ChatMessagePhotoAlbum.Page) {
        let id = page.item.artifactId
        if self.previews[page.previewID] == nil, !self.removedPreviews.contains(id) {
            self.failedPreviews.insert(id)
        }
    }

    private func removePreview(_ id: String) {
        guard let page = self.album.pages.prefix(Self.cards.count).first(where: { $0.item.artifactId == id })
        else { return }
        self.previews.removeValue(forKey: page.previewID)
        self.failedPreviews.remove(id)
        self.removedPreviews.insert(id)
    }

    private func openGallery() {
        let pages = self.album.pages
        let id = pages[0].item.artifactId
        var thumbnails: [String: UIImage] = [:]
        for page in pages.prefix(Self.cards.count) {
            thumbnails[page.item.artifactId] = self.previews[page.previewID]
        }
        ChatImageViewerController.present(
            items: pages.map(\.item),
            artifactId: id,
            thumbnail: thumbnails[id],
            thumbnails: thumbnails,
            usesReducedThumbnails: true,
            comment: self.imageComment,
            // Every page closes back into the cover: the cards behind it are partly hidden and
            // later pages have no card at all.
            zoomSourceID: id,
            onReplacement: { self.retryGenerations[$0, default: 0] &+= 1 },
            onRemoval: self.removePreview,
            stripLoad: { [gateway] id in
                guard let page = pages.first(where: { $0.item.artifactId == id }) else { return nil }
                return try? await Self.preview(
                    id,
                    local: ChatUserImageSource(page.content)?.local,
                    gateway: gateway?.isResolverReady() == true ? gateway : nil)
            },
            display: self.gateway?.displayImage,
            load: { [gateway] id in
                if let page = pages.first(where: { $0.item.artifactId == id }),
                   let local = ChatUserImageSource(page.content)?.local { return .data(local) }
                return try await gateway?.loadMedia(id, .image, .native)
            })
    }
}
#endif
