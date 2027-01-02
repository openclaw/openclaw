import Foundation
import Observation
import OpenClawKit
import SwiftUI
import Testing
import UIKit
import XCTest
@testable import OpenClawChatUI

@MainActor
struct ChatMediaImageBoxTests {
    @MainActor private final class Counter {
        var loads = 0
    }

    /// A 1x1 PNG; the Gateway's size, not the decoded pixels, decides the box.
    private static let png = Data(base64Encoded:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC")!

    private static func height(of controller: UIHostingController<some View>) -> CGFloat {
        controller.safeAreaRegions = []
        controller.view.setNeedsLayout()
        controller.view.layoutIfNeeded()
        return controller.sizeThatFits(in: CGSize(width: 361, height: CGFloat.greatestFiniteMagnitude)).height
    }

    @Test func `video needs dimensions and either local bytes or a managed artifact`() {
        let managed = "artifact_managed_media_11111111-1111-4111-8111-111111111111"
        func block(_ kind: String, _ id: String?, _ height: Int?) -> OpenClawChatMessageContent {
            OpenClawChatMessageContent(
                type: kind,
                artifactId: id,
                url: "media://inbound/clip.mp4",
                width: 384,
                height: height,
                durationSeconds: 74)
        }
        let portrait = block("video", managed, 640)
        #expect(ChatInlineVideoSource(portrait, local: nil)?.size == CGSize(width: 384, height: 640))
        #expect(ChatInlineVideoSource(block("video", managed, nil), local: nil) == nil)
        #expect(ChatInlineVideoSource(block("video", managed, 0), local: nil) == nil)
        #expect(ChatInlineVideoSource(block("audio", managed, 640), local: nil) == nil)
        let inbound = block("video", nil, 640)
        #expect(ChatInlineVideoSource(inbound, local: nil) == nil)
        let local = OpenClawPendingAttachment(
            url: nil,
            data: Data([0]),
            fileName: "clip.mp4",
            mimeType: "video/mp4",
            preview: nil)
        #expect(ChatInlineVideoSource(inbound, local: local)?.duration == 74)
    }

    @Test func `box follows the Control UI preview rule`() {
        let tall = ChatImageBox(pixelSize: CGSize(width: 1179, height: 2556)).size
        #expect(abs(tall.width - 166.06) < 0.01)
        #expect(abs(tall.height - 360) < 0.01)
        #expect(ChatImageBox(pixelSize: nil).size == CGSize(width: 400, height: 400 / 1.5))
        #expect(ChatImageBox(pixelSize: CGSize(width: 100, height: 50)).size == CGSize(width: 160, height: 80))
        #expect(ChatImageBox(pixelSize: CGSize(width: 4000, height: 1000)).size == CGSize(width: 400, height: 100))
    }

    @Test func `a sent photo is never wider than the text bubble can be`() {
        // A 393 pt iPhone: a 361 pt column, a 296 pt bubble.
        let column = ChatColumnLayout(paneWidth: 393)
        let cap = column.bubbleAndMediaMaxWidth
        let landscape = ChatImageBox(pixelSize: CGSize(width: 1600, height: 1200), maxWidth: cap).size
        #expect(landscape.width == cap)
        #expect(abs(landscape.width / landscape.height - 4.0 / 3.0) < 0.001)
        let unknown = ChatImageBox(pixelSize: nil, maxWidth: cap).size
        #expect(unknown.width == cap)
        #expect(abs(unknown.width / unknown.height - 1.5) < 0.001)
        // A narrow photo keeps its own box.
        let tall = ChatImageBox(pixelSize: CGSize(width: 1179, height: 2556), maxWidth: cap).size
        #expect(abs(tall.width - 166.06) < 0.01)
        // Three tiles and two gaps fit the same measure.
        #expect(3 * column.userImageTileSide + 2 * 4 <= cap)
    }

    @Test(arguments: ["assistant", "user"], [393, 667, 1024])
    func `landscape photos leave the same room opposite their speaker`(role: String, paneWidth: Int) async throws {
        let column = ChatColumnLayout(paneWidth: CGFloat(paneWidth))
        let expectedWidth: CGFloat = paneWidth == 393 ? 296.02 : 400
        let isUser = role == "user"
        let id = (isUser ? "media://inbound/" : "artifact_managed_image_") + UUID().uuidString
        let attachment = OpenClawChatMessageContent(
            type: "image", artifactId: isUser ? nil : id, url: isUser ? id : nil, width: 1600, height: 900)
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: paneWidth, height: 852)
        let row = ChatMessageBubble(
            message: .init(role: role, content: [attachment], timestamp: nil),
            style: .standard, markdownVariant: .standard, displayOptions: [],
            contextWindowTokens: nil, userMessageExpanded: false, onToggleUserMessageExpanded: {},
            inlineWidgetScope: .init(
                modelID: ObjectIdentifier(window),
                sessionTarget: .init(
                    sessionKey: "main",
                    agentID: nil),
                sessionGeneration: 0), mediaPlaybackAllowed: { true })
            .environment(\.openClawChatGateway, ChatGatewayResources(
                owner: ObjectIdentifier(window),
                isResolverReady: { true },
                faviconContext: { nil },
                loadFavicon: { _ in nil },
                resolveWidgetResource: { _, _ in nil },
                loadMedia: { _, _, _ in .data(.init(
                    data: Self.png,
                    mimeType: "image/png")) }))
            .environment(\.openClawChatColumn, column)
            .frame(width: column.columnWidth)
        let host = UIHostingController(rootView: row)
        host.safeAreaRegions = []
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        host.view.layoutIfNeeded()
        for _ in 0..<100
            where ChatImageViewerSources.view(for: id)?.image == nil
        {
            try await Task.sleep(for: .milliseconds(10))
        }
        let thumbnail = try #require(ChatImageViewerSources.view(for: id))
        let frame = thumbnail.convert(thumbnail.bounds, to: host.view)
        let columnStart = (host.view.bounds.width - column.columnWidth) / 2
        let oppositeInset = column.columnWidth - expectedWidth
        #expect(abs(frame.width - expectedWidth) < 0.5)
        #expect(abs(frame.minX - columnStart - (isUser ? oppositeInset : 0)) < 0.5)
    }

    @Test func `inline user photo keeps its original and wire format`() throws {
        let bytes = Data([1, 2, 3, 4])
        let local = OpenClawChatMessageContent(
            type: "image", mimeType: "image/jpeg", fileName: "phone.jpg", content: .init(bytes.base64EncodedString()))
        let canonical = OpenClawChatMessageContent(
            type: "image", fileName: "confirmed.jpg", url: "media://inbound/confirmed.jpg",
            content: .init(bytes.base64EncodedString()))
        let malformed = OpenClawChatMessageContent(type: "image", fileName: "invalid.jpg", content: .init("!"))
        let user = OpenClawChatMessage(role: "user", content: [local, canonical, malformed], timestamp: nil)
        let restored = try JSONDecoder().decode(
            OpenClawChatMessage.self, from: JSONEncoder().encode(user))
        for message in [user, restored] {
            let photo = try #require(ChatUserImageSource(message.content[0]))
            #expect(photo.local?.data == bytes)
            #expect(photo.loadID.hasPrefix("sent:"))
            #expect(message.content[0].content?.stringValue == bytes.base64EncodedString())
            #expect(message.content[1].localImageData == nil)
            #expect(ChatUserImageSource(message.content[1])?.loadID == "media://inbound/confirmed.jpg")
            #expect(ChatUserImageSource(message.content[2]) == nil)
        }
    }

    @Test func `a sent photo reads from the Control UI's inbound media route`() throws {
        let source = "media://inbound/photo-63DF6636---5553a37d.jpg"
        #expect(OpenClawChatInboundMedia.canonicalSource(" \(source) ") == source)
        #expect(OpenClawChatInboundMedia.canonicalSource("media://inbound/a/b.jpg") == nil)
        #expect(OpenClawChatInboundMedia.canonicalSource("media://inbound/..") == nil)
        #expect(OpenClawChatInboundMedia.canonicalSource("/api/chat/media/outgoing/main/x/full") == nil)

        let context = try OpenClawChatSourceContext(
            gatewayURL: #require(URL(string: "https://gateway.example:8443")),
            basePath: "/control")
        let url = try #require(OpenClawChatInboundMedia.thumbnailURL(
            source: source, context: context, sessionKey: "agent:main:ios-1", agentID: "main"))
        #expect(url.absoluteString == "https://gateway.example:8443/control/__openclaw__/assistant-media"
            + "?source=media%3A%2F%2Finbound%2Fphoto-63DF6636---5553a37d.jpg"
            + "&sessionKey=agent%3Amain%3Aios-1&agentId=main&variant=thumbnail&width=1920&v=4")
        // The viewer reads the upload as is: the same URL without the rendition.
        let original = try #require(OpenClawChatInboundMedia.originalURL(
            source: source, context: context, sessionKey: "agent:main:ios-1", agentID: "main"))
        #expect(original.absoluteString == "https://gateway.example:8443/control/__openclaw__/assistant-media"
            + "?source=media%3A%2F%2Finbound%2Fphoto-63DF6636---5553a37d.jpg"
            + "&sessionKey=agent%3Amain%3Aios-1&agentId=main")
    }

    @Test func `a user's sent photos page together in the viewer and read as Photo`() {
        // Two names the app made up at pick time, and one the person chose.
        let names = [
            OpenClawChatGeneratedAttachmentName.picked(.photo) + ".jpg",
            OpenClawChatGeneratedAttachmentName.pasted(index: 0) + ".png",
            "photo-beach.jpg",
        ]
        let photos = names.enumerated().map { index, name in
            OpenClawChatMessageContent(
                type: "image",
                mimeType: "image/jpeg",
                fileName: name,
                url: "media://inbound/photo-\(index + 1)---a1.jpg")
        }
        let file = OpenClawChatMessageContent(type: "file", mimeType: "application/pdf", fileName: "notes.pdf")
        let gallery = ChatImageViewerItem.gallery(in: photos + [file], sentPhotos: true)
        #expect(gallery.map(\.artifactId) == photos.compactMap(\.url))
        #expect(gallery.allSatisfy { $0.label == "Photo" })
        #expect(gallery.map(\.title) == [nil, nil, "photo-beach.jpg"])
        // Processing sends a HEIC pick as JPEG; the made-up base name still counts.
        #expect(OpenClawChatGeneratedAttachmentName.isGenerated("photo-1A2B3C4D.heic"))
        #expect(!OpenClawChatGeneratedAttachmentName.isGenerated("photo-1a2b3c4d.jpg"))
        #expect(ChatImageViewerItem.viewerItems(gallery, opening: "media://inbound/photo-2---a1.jpg", label: "x")
            .count == 3)
        // An agent's message keeps the managed-artifact rule.
        #expect(ChatImageViewerItem.gallery(in: photos).isEmpty)
    }

    private static func viewer(count: Int, thumbnails: [String: UIImage] = [:]) -> ChatImageViewerController {
        let items = (0..<count).map {
            ChatImageViewerItem(artifactId: "draft-attachment:\($0)", label: "Photo", title: nil, pixelSize: nil)
        }
        let viewer = ChatImageViewerController(
            items: items,
            index: 0,
            thumbnail: UIImage(data: Self.png)!,
            thumbnails: thumbnails,
            load: { _ in nil })
        viewer.loadViewIfNeeded()
        return viewer
    }

    @Test func `the viewer's thumbnail row shows only for several images`() {
        #expect(!ChatImageViewerFilmstrip.isShown(count: 1))
        #expect(ChatImageViewerFilmstrip.isShown(count: 2))
        #expect(Self.viewer(count: 1).chrome.strip.isEmpty)
        #expect(Self.viewer(count: 5).chrome.strip.count == 5)
        #expect(ChatImageViewerFilmstrip.accessibilityLabel(index: 1, count: 5) == "Image 2 of 5")
    }

    @Test func `the gallery requests and keeps thumbnails near the visible end`() async throws {
        let items = (0..<60).map {
            ChatImageViewerItem(artifactId: "gallery-window-\($0)", label: "Photo", title: nil, pixelSize: nil)
        }
        let picture = try #require(UIImage(data: Self.png))
        var requests: [String] = []
        let viewer = ChatImageViewerController(
            items: items, index: 0, thumbnail: picture,
            stripLoad: { id in
                requests.append(id)
                return picture
            },
            load: { _ in nil })
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        window.rootViewController = viewer
        window.makeKeyAndVisible()
        viewer.loadViewIfNeeded()
        defer {
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKey()
        }
        func waitForThumbnail(_ index: Int) async throws {
            let deadline = ContinuousClock.now + .seconds(3)
            while viewer.chrome.strip[index] == nil, ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(10))
            }
            try #require(viewer.chrome.strip[index] != nil)
        }
        try await waitForThumbnail(3)
        #expect(!requests.contains(items[59].artifactId))
        viewer.showPage(59)
        try await waitForThumbnail(57)
        #expect(viewer.chrome.strip[3] == nil)
    }

    @Test(.testWaitLimit) func `restored local photo skips fallback after display declines`() async throws {
        let items = (0..<3).map {
            ChatImageViewerItem(artifactId: "sent:photo-\($0).jpg:100", label: "Photo", title: nil, pixelSize: nil)
        }
        let counter = Counter()
        let revisit = AsyncStream<Void>.makeStream()
        defer { revisit.continuation.finish() }
        let viewer = ChatImageViewerController(
            items: items,
            index: 0,
            thumbnail: nil,
            usesReducedThumbnails: true,
            display: { id, rendition, _ in
                if case .original = rendition, id == items[0].artifactId,
                   counter.loads > 0 { revisit.continuation.yield() }
                return false
            },
            load: { id in
                if id == items[0].artifactId { counter.loads += 1 }
                return .data(.init(data: Self.png, mimeType: "image/png"))
            })
        viewer.loadViewIfNeeded()
        let original = try await Self.loadedImage(in: viewer)
        viewer.showPage(2)
        _ = try await Self.loadedImage(in: viewer)
        viewer.showPage(0)
        var visits = revisit.stream.makeAsyncIterator()
        _ = await visits.next()
        #expect(viewer.chrome.shareImage === original)
        #expect(counter.loads == 1)
    }

    @Test func `returning to a discarded page reuses its completed image`() async throws {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let data = UIGraphicsImageRenderer(size: CGSize(width: 2048, height: 1536), format: format).pngData { _ in }
        let items = (0..<4).map {
            ChatImageViewerItem(artifactId: "revisit-\($0)", label: "Photo", title: nil, pixelSize: nil)
        }
        let counter = Counter()
        let viewer = try ChatImageViewerController(
            items: items,
            index: 0,
            thumbnail: #require(UIImage(data: Self.png)),
            usesReducedThumbnails: true,
            load: { id in
                if id == items[0].artifactId { counter.loads += 1 }
                return .data(.init(data: data, mimeType: "image/png"))
            })
        viewer.loadViewIfNeeded()
        #expect(viewer.chrome.shareImage == nil)
        let firstImage = try await Self.loadedImage(in: viewer)
        let firstPage = try #require(viewer.pager.viewControllers?.first)
        viewer.showPage(1)
        _ = try await Self.loadedImage(in: viewer)
        viewer.showPage(0)
        #expect(viewer.chrome.shareImage === firstImage)
        #expect(counter.loads == 1)
        viewer.showPage(3)
        _ = try await Self.loadedImage(in: viewer)

        let otherCounter = Counter()
        let other = ChatImageViewerController(
            items: items,
            index: 0,
            thumbnail: nil,
            usesReducedThumbnails: true,
            load: { id in
                if id == items[0].artifactId { otherCounter.loads += 1 }
                return .data(.init(data: Self.png, mimeType: "image/png"))
            })
        other.loadViewIfNeeded()
        let otherImage = try await Self.loadedImage(in: other)
        other.showPage(3)
        _ = try await Self.loadedImage(in: other)
        viewer.showPage(0)
        let returnedImage = try await Self.loadedImage(in: viewer)
        print("Viewer revisit: page 0 loads=\(counter.loads), restoredBitmap=\(returnedImage === firstImage)")
        #expect(viewer.pager.viewControllers?.first !== firstPage)
        #expect(counter.loads == 1)
        #expect(returnedImage === firstImage)
        #expect(returnedImage.cgImage?.width == 2048)
        other.showPage(0)
        #expect(try await Self.loadedImage(in: other) === otherImage)
        #expect(otherCounter.loads == 1)
        #expect(otherImage.cgImage?.width == 1)
    }

    @Test(arguments: [false, true])
    func `discarded images reload after memory pressure or above the budget`(oversized: Bool) async throws {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let size = oversized ? CGSize(width: 4096, height: 3072) : CGSize(width: 64, height: 48)
        let data = UIGraphicsImageRenderer(size: size, format: format).pngData { context in
            UIColor(red: 0.25, green: 0.5, blue: 0.75, alpha: 1).setFill()
            context.fill(CGRect(origin: .zero, size: size))
        }
        let items = (0..<4).map {
            ChatImageViewerItem(artifactId: "eviction-\($0)", label: "Photo", title: nil, pixelSize: nil)
        }
        let counter = Counter()
        let viewer = ChatImageViewerController(
            items: items,
            index: 0,
            thumbnail: nil,
            usesReducedThumbnails: true,
            load: { id in
                if id == items[0].artifactId { counter.loads += 1 }
                return .data(.init(data: data, mimeType: "image/png"))
            })
        viewer.loadViewIfNeeded()
        let firstImage = try await Self.loadedImage(in: viewer)
        let bitmap = try #require(firstImage.cgImage)
        let decodedBytes = bitmap.bytesPerRow * bitmap.height
        #expect((decodedBytes > 32 * 1024 * 1024) == oversized)
        viewer.showPage(3)
        _ = try await Self.loadedImage(in: viewer)
        if !oversized { viewer.didReceiveMemoryWarning() }
        viewer.showPage(0)
        let returnedImage = try await Self.loadedImage(in: viewer)
        print("Viewer discard: oversized=\(oversized), decodedBytes=\(decodedBytes), loads=\(counter.loads)")
        #expect(counter.loads == 2)
        #expect(returnedImage !== firstImage)
        #expect(returnedImage.size == firstImage.size)
    }

    private static func loadedImage(in viewer: ChatImageViewerController) async throws -> UIImage {
        if let image = viewer.chrome.shareImage { return image }
        await withCheckedContinuation { continuation in
            withObservationTracking {
                _ = viewer.chrome.shareImage
            } onChange: {
                continuation.resume()
            }
        }
        return try #require(viewer.chrome.shareImage)
    }

    @Test func `the row's selection follows a tap and a swipe`() throws {
        let viewer = Self.viewer(count: 5)
        viewer.showPage(3)
        #expect(viewer.currentIndex == 3)
        #expect(viewer.chrome.stripIndex == 3)

        // A swipe to the next page settles through the pager's delegate.
        let current = try #require(viewer.pager.viewControllers?.first)
        let next = try #require(viewer.pageViewController(viewer.pager, viewControllerAfter: current))
        viewer.pager.setViewControllers([next], direction: .forward, animated: false)
        viewer.pageViewController(
            viewer.pager, didFinishAnimating: true, previousViewControllers: [current], transitionCompleted: true)
        #expect(viewer.currentIndex == 4)
        #expect(viewer.chrome.stripIndex == 4)
    }

    @Test func `each gallery page keeps its title and pixels when previews arrive late`() async throws {
        let colors: [UIColor] = [.red, .purple, .blue, .green, .orange]
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        func pictures(size: CGSize) -> [UIImage] {
            let renderer = UIGraphicsImageRenderer(size: size, format: format)
            return colors.map { color in
                renderer.image { context in
                    color.setFill()
                    context.fill(CGRect(origin: .zero, size: size))
                }
            }
        }
        let originalSize = CGSize(width: 240, height: 160)
        let previews = pictures(size: CGSize(width: 24, height: 16))
        let originals = pictures(size: originalSize)
        let items = colors.indices.map { index in
            ChatImageViewerItem(
                artifactId: "album-fixture-\(index)",
                label: "Photo \(index)",
                title: "photo-\(index).png",
                pixelSize: originalSize)
        }
        let pending = colors.map { _ in AsyncStream<Void>.makeStream() }
        defer { pending.forEach { $0.continuation.finish() } }
        let viewer = ChatImageViewerController(
            items: items,
            index: 0,
            thumbnail: previews[0],
            thumbnails: Dictionary(uniqueKeysWithValues: zip(items.prefix(3).map(\.artifactId), previews.prefix(3))),
            usesReducedThumbnails: true,
            stripLoad: { id in items.firstIndex { $0.artifactId == id }.map { previews[$0] } },
            load: { id in
                guard let index = items.firstIndex(where: { $0.artifactId == id }) else { return nil }
                var iterator = pending[index].stream.makeAsyncIterator()
                guard await iterator.next() != nil, let bytes = originals[index].pngData() else { return nil }
                return .data(.init(data: bytes, mimeType: "image/png"))
            })
        viewer.loadViewIfNeeded()
        func page(_ index: Int) throws -> ChatImageViewerPageController {
            viewer.showPage(index)
            let page = try #require(viewer.pager.viewControllers?.first as? ChatImageViewerPageController)
            page.loadViewIfNeeded()
            #expect(viewer.chrome.title == items[index].title)
            return page
        }

        for index in 0..<3 {
            let controller = try page(index)
            #expect(controller.image?.pngData() == previews[index].pngData())
        }
        let fourth = try page(3)
        #expect(fourth.image == nil)
        await viewer.loadStripThumbnails(visible: Array(items.indices))
        #expect(fourth.image?.pngData() == previews[3].pngData())
        let fifth = try page(4)
        #expect(fifth.image?.pngData() == previews[4].pngData())
        #expect(viewer.chrome.shareImage == nil)

        pending[3].continuation.yield(())
        let deadline = ContinuousClock.now + .seconds(2)
        while fourth.shareImage == nil, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(fourth.shareImage?.pngData() == originals[3].pngData())
        #expect(viewer.chrome.title == items[4].title)
        #expect(viewer.chrome.shareImage == nil)
        pending[4].continuation.yield(())
        let shown = try await Self.loadedImage(in: viewer)
        #expect(shown.size == originalSize)
        #expect(shown.pngData() == originals[4].pngData())
        #expect(viewer.chrome.strip.map { $0?.pngData() } == previews.map { $0.pngData() })
    }

    @Test func `a draft's photos fill the row from the pictures the composer holds`() throws {
        let picture = try #require(UIImage(data: Self.png))
        let viewer = Self.viewer(count: 3, thumbnails: [
            "draft-attachment:1": picture,
            "draft-attachment:2": picture,
        ])
        // The opened photo, then the two staged ones: no thumbnail waits on a request.
        #expect(viewer.chrome.strip.allSatisfy { $0 != nil })
    }

    @Test func `arriving bytes keep the row height`() async throws {
        let artifactId = "artifact_managed_image_\(UUID().uuidString.lowercased())"
        let release = AsyncStream<Void>.makeStream()
        let counter = Counter()
        let view = ChatMediaImageAttachment(
            artifactId: artifactId,
            label: "Preview",
            width: 1179,
            height: 2556,
            resolverReady: true,
            load: { _ in
                counter.loads += 1
                var iterator = release.stream.makeAsyncIterator()
                _ = await iterator.next()
                return .data(OpenClawChatMediaData(data: Self.png, mimeType: "image/png"))
            })
        let controller = UIHostingController(rootView: view)
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKey()
        }

        let waiting = Self.height(of: controller)
        release.continuation.yield()
        for _ in 0..<200 where ChatImageViewerSources.view(for: artifactId)?.image == nil {
            try await Task.sleep(for: .milliseconds(25))
        }
        #expect(ChatImageViewerSources.view(for: artifactId)?.image != nil)
        try await Task.sleep(for: .milliseconds(300))
        let loaded = Self.height(of: controller)
        #expect(abs(waiting - 360) < 0.5)
        #expect(waiting == loaded)

        #expect(counter.loads == 1)
        release.continuation.finish()
    }
}

@MainActor
final class TranscriptImageShareTests: XCTestCase {
    func testReadingLineStaysStillWhenClippedPhotoGrows() async throws {
        try await self.checkReadingLine(scrolling: false)
        try await self.checkReadingLine(scrolling: true)
    }

    private func checkReadingLine(scrolling: Bool) async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        let follow = ChatScrollFollowState()
        defer { follow.isUserScrolling = false }
        let position = follow.readingPosition
        position.setMode(nil)
        let release = AsyncStream<Void>.makeStream()
        defer {
            release.continuation.finish()
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKey()
        }
        let id = UUID().uuidString
        let ids = (0..<24).map { _ in UUID() }
        let bytes = UIGraphicsImageRenderer(size: CGSize(width: 150, height: 450)).pngData { _ in }
        let scope = OpenClawChatImageScope(memory: OpenClawChatImageMemory()) { artifact in
            .init(
                gatewayID: "home",
                credentialBinding: "a",
                sessionKey: "main",
                agentID: "main",
                artifactID: artifact,
                variant: .intermediate)
        }
        let photo = ChatMediaImageAttachment(
            artifactId: id,
            label: "Portrait",
            width: nil,
            height: nil,
            imageScope: scope,
            resolverReady: true,
            load: { _ in
                var iterator = release.stream.makeAsyncIterator()
                _ = await iterator.next()
                return .data(.init(data: bytes, mimeType: "image/png"))
            })
        let host = UIHostingController(rootView: List(0..<ids.count, id: \.self) { index in
            Group {
                if index == 2 || (scrolling && index == 3) {
                    photo
                } else {
                    Color.clear.frame(height: 74)
                }
            }
            .background(ChatReadingRowMarker(key: .cell(.row(ids[index])), owner: position))
        }.listStyle(.plain).environment(\.openClawReadingPosition, position))
        host.safeAreaRegions = []
        window.rootViewController = host
        window.makeKeyAndVisible()
        host.view.layoutIfNeeded()
        func collection(in view: UIView) -> UICollectionView? {
            if let list = view as? UICollectionView { return list }
            return view.subviews.lazy.compactMap { collection(in: $0) }.first
        }
        let list = try XCTUnwrap(collection(in: host.view))
        func row(_ index: Int) throws -> CGRect {
            try XCTUnwrap(list.layoutAttributesForItem(at: IndexPath(item: index, section: 0))).frame
        }
        let placeholder = try row(2)
        list.setContentOffset(CGPoint(x: 0, y: placeholder.midY), animated: false)
        list.layoutIfNeeded()
        position.readerSettled()
        follow.isUserScrolling = scrolling
        let readingIndex = scrolling ? 4 : 3
        let before = try row(readingIndex).minY - list.contentOffset.y
        XCTAssertGreaterThan(before, 0)
        release.continuation.yield()
        for _ in 0..<100 where ChatImageViewerSources.view(for: id)?.image == nil {
            try await Task.sleep(for: .milliseconds(20))
        }
        let thumbnail = try XCTUnwrap(ChatImageViewerSources.view(for: id))
        XCTAssertNotNil(thumbnail.image)
        list.layoutIfNeeded()
        if scrolling {
            XCTAssertEqual(try row(2).height, placeholder.height, accuracy: 1)
            XCTAssertEqual(try row(3).height, placeholder.height, accuracy: 1)
            XCTAssertEqual(thumbnail.bounds.width * 3, thumbnail.bounds.height, accuracy: 1)
        } else {
            XCTAssertGreaterThan(try row(2).height, placeholder.height + 20)
        }
        XCTAssertEqual(try row(readingIndex).minY - list.contentOffset.y, before, accuracy: 1)
    }

    func testManagedPortraitKeepsItsDimensionsOnRemountBeforeBytesArrive() async throws {
        let id = "portrait-\(UUID().uuidString)"
        let size = CGSize(width: 120, height: 240)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let data = UIGraphicsImageRenderer(size: size, format: format).pngData { _ in }
        let handled = expectation(description: "Cached portrait delivered")
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        defer {
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKey()
        }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let cache = OpenClawChatMediaCache(directoryURL: root)
        defer { try? FileManager.default.removeItem(at: root) }
        func scope(_ binding: String) -> OpenClawChatImageScope {
            OpenClawChatImageScope(memory: cache.decodedImages) { artifact in
                OpenClawChatMediaCacheKey(
                    gatewayID: "home", credentialBinding: binding, sessionKey: "main", agentID: "main",
                    artifactID: artifact, variant: .intermediate)
            }
        }
        func portrait() -> ChatMediaImageAttachment {
            ChatMediaImageAttachment(
                artifactId: id,
                label: "Portrait",
                width: nil,
                height: nil,
                imageScope: scope("a"),
                resolverReady: false,
                load: { _ in nil })
        }
        let first = UIHostingController(rootView: portrait().environment(\.openClawChatGateway, ChatGatewayResources(
            owner: ObjectIdentifier(window),
            isResolverReady: { false },
            faviconContext: { nil },
            loadFavicon: { _ in nil },
            resolveWidgetResource: { _, _ in nil },
            loadMedia: { _, _, _ in nil },
            displayImage: { _, _, receive in
                await receive(.decoded(.init(data: data, mimeType: "image/png"), for: .intermediate))
                handled.fulfill()
                return true
            })))
        first.safeAreaRegions = []
        window.rootViewController = first
        window.makeKeyAndVisible()
        first.view.layoutIfNeeded()
        await fulfillment(of: [handled], timeout: 3)
        let proposal = CGSize(width: 360, height: 852)
        XCTAssertEqual(first.sizeThatFits(in: proposal).height, 320, accuracy: 0.5, "Initial portrait is displayed")
        let reopened = UIHostingController(rootView: portrait())
        reopened.safeAreaRegions = []
        window.rootViewController = reopened
        reopened.view.layoutIfNeeded()
        let height = reopened.sizeThatFits(in: proposal).height
        XCTAssertEqual(height, 320, accuracy: 0.5, "Remounted portrait before bytes arrive")
        XCTAssertNotNil(ChatImageViewerSources.view(for: id)?.image)
        XCTAssertNil(scope("b").tile(id).image)
        _ = try await cache.clear()
        XCTAssertNil(scope("a").tile(id).image)
    }

    func testAliasedConfirmationAndRemovalUpdateMemoryCache() async throws {
        let scope = OpenClawChatImageScope(memory: OpenClawChatImageMemory()) { id in
            .init(
                gatewayID: "home",
                credentialBinding: "a",
                sessionKey: "main",
                agentID: "main",
                artifactID: id,
                variant: .intermediate)
        }
        let photos = [UInt8(1), 2].map { byte in
            OpenClawChatMessageContent.sentAttachment(
                type: "image", mimeType: "image/jpeg", fileName: "photo.jpg", data: Data([byte]), durationSeconds: nil)
        }
        var confirmed = (1...2).map { index in
            OpenClawChatMessageContent(
                type: "image",
                mimeType: "image/jpeg",
                fileName: "photo.jpg",
                url: "media://inbound/photo-\(index).jpg",
                sizeBytes: 1)
        }
        ChatMessagePhotoAlbum.preservePreviewIDs(in: &confirmed, from: photos)
        let first = try XCTUnwrap(ChatUserImageSource(photos[0]))
        let second = try XCTUnwrap(ChatUserImageSource(photos[1]))
        XCTAssertNotEqual(first.loadID, second.loadID)
        let image = UIGraphicsImageRenderer(size: CGSize(width: 80, height: 80)).image { _ in }
        scope.tile(first.loadID).store(image)
        scope.tile(second.loadID).store(image, isPreview: true)
        let source = try XCTUnwrap(ChatUserImageSource(confirmed[1]))
        XCTAssertEqual(source.memoryAlias, second.loadID)
        let started = expectation(description: "Confirmed photo requested")
        var update: (@MainActor @Sendable (OpenClawChatImageUpdate) async -> Void)?
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        defer {
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKey()
        }
        func photo() -> ChatMediaImageAttachment {
            ChatMediaImageAttachment(
                artifactId: source.loadID, label: "Photo", width: 80, height: 80,
                imageScope: scope, memoryAlias: source.memoryAlias, resolverReady: false, load: { _ in nil })
        }
        let host = UIHostingController(rootView: photo().environment(\.openClawChatGateway, ChatGatewayResources(
            owner: ObjectIdentifier(window), isResolverReady: { false }, faviconContext: { nil },
            loadFavicon: { _ in nil }, resolveWidgetResource: { _, _ in nil }, loadMedia: { _, _, _ in nil },
            displayImage: { _, _, receive in
                update = receive
                started.fulfill()
                return true
            })))
        window.rootViewController = host
        window.makeKeyAndVisible()
        host.view.layoutIfNeeded()
        await fulfillment(of: [started], timeout: 3)
        XCTAssertNotNil(ChatImageViewerSources.view(for: source.loadID)?.image)
        let receive = try XCTUnwrap(update)
        await receive(.removed)
        let reopened = UIHostingController(rootView: photo())
        window.rootViewController = reopened
        reopened.view.layoutIfNeeded()
        XCTAssertNil(ChatImageViewerSources.view(for: source.loadID)?.image)
        XCTAssertNotNil(scope.tile(first.loadID).image)
    }

    func testUndecodableManagedOriginalShowsTheViewerFailure() async throws {
        let handled = expectation(description: "Managed response delivered")
        let viewer = ChatImageViewerController(
            items: [.init(artifactId: "undecodable", label: "Photo", title: nil, pixelSize: nil)],
            index: 0,
            thumbnail: nil,
            display: { _, _, receive in
                await receive(.decoded(.init(data: Data([0, 1, 2]), mimeType: "image/png"), for: .original))
                handled.fulfill()
                return true
            },
            load: { _ in nil })
        viewer.loadViewIfNeeded()
        await fulfillment(of: [handled], timeout: 2)
        let page = try XCTUnwrap(viewer.pager.viewControllers?.first)
        XCTAssertTrue(
            page.view.subviews.contains { $0.accessibilityIdentifier == "chat-image-viewer-load-failure" },
            "Undecodable original must show an error")
        XCTAssertNil(viewer.chrome.shareImage)
    }

    func testFailedPreviewKeepsTheCanvasAvailableToDismissAnEmptyComment() async throws {
        let handled = expectation(description: "Original failed")
        let preview = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 3)).image { _ in }
        let viewer = ChatImageViewerController(
            items: [.init(artifactId: "preview", label: "Photo", title: nil, pixelSize: nil)],
            index: 0,
            thumbnail: preview,
            usesReducedThumbnails: true,
            display: { _, _, receive in
                await receive(.unavailable)
                handled.fulfill()
                return true
            },
            load: { _ in nil })
        viewer.loadViewIfNeeded()
        viewer.chrome.commentOpen = true
        await fulfillment(of: [handled], timeout: 2)
        let page = try XCTUnwrap(viewer.pager.viewControllers?.first as? ChatImageViewerPageController)
        let canvas = try XCTUnwrap(page.scrollView)
        XCTAssertFalse(canvas.isHidden)
        XCTAssertTrue(canvas.imageView.isHidden)
        XCTAssertTrue(page.view.subviews.contains { $0.accessibilityIdentifier == "chat-image-viewer-load-failure" })
        viewer.pageDidTap(page)
        XCTAssertFalse(viewer.chrome.commentOpen)
    }

    func testRemovalAfterLateThumbnailShowsMessage() async throws {
        try await self.checkRemoval(afterFailedOriginal: false)
    }

    func testRemovalAfterFailedOriginalReplacesTheRetryView() async throws {
        try await self.checkRemoval(afterFailedOriginal: true)
    }

    private func checkRemoval(afterFailedOriginal: Bool) async throws {
        typealias Receive = @MainActor @Sendable (OpenClawChatImageUpdate) async -> Void
        let started = expectation(description: "Original requested")
        var original: Receive?
        var thumbnail: Receive?
        let preview = UIGraphicsImageRenderer(size: CGSize(width: 40, height: 30)).image { context in
            UIColor.systemBlue.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 40, height: 30))
        }
        let pixels = try XCTUnwrap(preview.cgImage)
        let items = (0..<4).map {
            ChatImageViewerItem(artifactId: "photo-\($0)", label: "Photo", title: nil, pixelSize: nil)
        }
        let viewer = ChatImageViewerController(
            items: items,
            index: 3,
            thumbnail: nil,
            usesReducedThumbnails: true,
            stripLoad: { _ in nil },
            display: { id, variant, receive in
                guard id == "photo-3" else { return true }
                if variant == .original {
                    original = receive
                    started.fulfill()
                } else {
                    thumbnail = receive
                }
                return true
            },
            load: { _ in nil })
        viewer.loadViewIfNeeded()
        await fulfillment(of: [started], timeout: 2)
        await viewer.loadStripThumbnails(visible: [3])
        let sendOriginal = try XCTUnwrap(original)
        let sendThumbnail = try XCTUnwrap(thumbnail)
        let page = try XCTUnwrap(viewer.pager.viewControllers?.first as? ChatImageViewerPageController)
        func showsRetry(_ page: ChatImageViewerPageController) -> Bool {
            page.view.subviews.contains { $0.accessibilityIdentifier == "chat-image-viewer-load-failure" }
        }
        if afterFailedOriginal { await sendOriginal(.unavailable) }
        await sendThumbnail(.image(pixels))
        XCTAssertEqual(showsRetry(page), afterFailedOriginal)
        XCTAssertEqual(page.image == nil, afterFailedOriginal)
        XCTAssertNil(viewer.chrome.shareImage)

        func assertRemoved(_ page: ChatImageViewerPageController, line: UInt = #line) {
            XCTAssertFalse(showsRetry(page), line: line)
            XCTAssertNil(page.image, line: line)
            XCTAssertNil(page.shareImage, line: line)
            XCTAssertNil(viewer.chrome.shareImage, line: line)
            XCTAssertNil(viewer.chrome.strip[3], line: line)
            XCTAssertTrue(
                page.view.subviews.compactMap { $0 as? UILabel }
                    .contains { $0.text == String(localized: "Image removed.") },
                line: line)
        }
        await sendThumbnail(.removed)
        assertRemoved(page)
        await sendThumbnail(.image(pixels))
        assertRemoved(page)
        await sendOriginal(.image(pixels))
        assertRemoved(page)
        viewer.showPage(0)
        viewer.showPage(3)
        try assertRemoved(XCTUnwrap(viewer.pager.viewControllers?.first as? ChatImageViewerPageController))
    }

    func testStripFallbackFinishingAfterRemovalDoesNotRestorePreview() async throws {
        let started = expectation(description: "Original requested")
        var receiveOriginal: (@MainActor @Sendable (OpenClawChatImageUpdate) async -> Void)?
        let preview = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 3)).image { _ in }
        let items = ["first", "second"].map {
            ChatImageViewerItem(artifactId: $0, label: "Photo", title: nil, pixelSize: nil)
        }
        var completedFallback = false
        let viewer = ChatImageViewerController(
            items: items,
            index: 0,
            thumbnail: nil,
            usesReducedThumbnails: true,
            stripLoad: { id in
                guard id == "first", let receiveOriginal else { return nil }
                await receiveOriginal(.removed)
                completedFallback = true
                return preview
            },
            display: { id, variant, receive in
                guard id == "first", variant == .original else { return false }
                receiveOriginal = receive
                started.fulfill()
                return true
            },
            load: { _ in nil })
        viewer.loadViewIfNeeded()
        await fulfillment(of: [started], timeout: 2)
        await viewer.loadStripThumbnails(visible: [0])
        let page = try XCTUnwrap(viewer.pager.viewControllers?.first as? ChatImageViewerPageController)
        XCTAssertTrue(completedFallback)
        XCTAssertNil(page.image)
        XCTAssertNil(viewer.chrome.strip[0])
        XCTAssertNil(viewer.chrome.shareImage)
    }

    func testCachedStripDisplaysOtherThumbnailsWhileFirstRevalidationWaits() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = OpenClawChatMediaCache(directoryURL: directory)
        defer { try? cache.close() }
        let items = ["first", "second"].map {
            ChatImageViewerItem(artifactId: $0, label: "Photo", title: nil, pixelSize: nil)
        }
        func key(_ id: String) -> OpenClawChatMediaCacheKey {
            OpenClawChatMediaCacheKey(
                gatewayID: "gateway",
                credentialBinding: "binding",
                sessionKey: "chat",
                agentID: nil,
                artifactID: id,
                variant: .thumbnail)
        }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        for (index, item) in items.enumerated() {
            let size = CGSize(width: 4 * (index + 1), height: 3)
            let data = UIGraphicsImageRenderer(size: size, format: format).pngData { _ in }
            try await cache.storeMedia(.init(data: data, mimeType: "image/png"), for: key(item.artifactId))
        }
        let release = AsyncStream<Void>.makeStream()
        var waiting = false
        let viewer = ChatImageViewerController(
            items: items,
            index: 0,
            thumbnail: nil,
            stripLoad: { _ in XCTFail("Expected cached thumbnails")
                return nil
            },
            display: { id, variant, receive in
                guard variant == .thumbnail, let cached = try? await cache.cachedMedia(key(id)) else { return false }
                await receive(.decoded(cached, for: variant))
                if id == "first" {
                    waiting = true
                    for await _ in release.stream {
                        break
                    }
                }
                return true
            },
            load: { _ in nil })
        let load = Task { await viewer.loadStripThumbnails(visible: [0, 1]) }
        for _ in 0..<150 where !waiting || viewer.chrome.strip.count != 2 || viewer.chrome.strip[1] == nil {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(waiting)
        XCTAssertEqual(viewer.chrome.strip.map { $0?.cgImage?.width }, [4, 8], "Both cached tiles before the reply")
        release.continuation.finish()
        await load.value
    }

    func testRevalidationPreservesZoomAndReleasesRemovedPixels() async throws {
        let updates = AsyncStream<OpenClawChatImageUpdate>.makeStream()
        defer { updates.continuation.finish() }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let size = CGSize(width: 1024, height: 768)
        let renderer = UIGraphicsImageRenderer(size: size, format: format)
        func rendition(_ color: UIColor) async -> OpenClawChatImageUpdate {
            await .decoded(.init(data: renderer.pngData { context in
                color.setFill()
                context.fill(CGRect(origin: .zero, size: size))
            }, mimeType: "image/png"), for: .original)
        }
        let items = (0..<5).map { ChatImageViewerItem(
            artifactId: "photo-\($0)",
            label: "Photo",
            title: nil,
            pixelSize: size) }
        let viewer = ChatImageViewerController(
            items: items,
            index: 0,
            thumbnail: nil,
            display: { _, variant, receive in
                guard variant == .original else { return false }
                for await update in updates.stream {
                    await receive(update)
                }
                return true
            },
            load: { _ in nil })
        viewer.view.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        viewer.view.layoutIfNeeded()
        await updates.continuation.yield(rendition(.red))
        for _ in 0..<150 where viewer.chrome.shareImage == nil {
            try await Task.sleep(for: .milliseconds(10))
        }
        let first = try XCTUnwrap(viewer.chrome.shareImage)
        let page = try XCTUnwrap(viewer.pager.viewControllers?.first)
        let scroll = try XCTUnwrap(page.view.subviews.compactMap { $0 as? UIScrollView }.first)
        scroll.layoutIfNeeded()
        scroll.setZoomScale(min(scroll.maximumZoomScale, scroll.minimumZoomScale * 2), animated: false)
        let scale = scroll.zoomScale
        XCTAssertGreaterThan(scale, scroll.minimumZoomScale)
        let offset = scroll.contentOffset
        await updates.continuation.yield(rendition(.green))
        for _ in 0..<150 where viewer.chrome.shareImage === first {
            try await Task.sleep(for: .milliseconds(10))
        }
        let next = try XCTUnwrap(viewer.chrome.shareImage)
        XCTAssertTrue(next !== first)
        XCTAssertTrue(viewer.pager.viewControllers?.first === page)
        XCTAssertTrue(scroll.zoomScale == scale && scroll.contentOffset == offset)
        updates.continuation.yield(.removed)
        for _ in 0..<150 where viewer.chrome.shareImage != nil {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertNil(viewer.chrome.shareImage)
        XCTAssertEqual(viewer.chrome.strip.count, items.count)
        XCTAssertNil(viewer.chrome.strip[0])
        XCTAssertTrue(page.view.subviews.compactMap { $0 as? UILabel }
            .contains { $0.text == String(localized: "Image removed.") })
    }

    func testReducedPreviewIsNotOfferedForSharingWhileOriginalLoads() async throws {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let preview = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 3), format: format).image { _ in }
        let original = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 6), format: format).pngData { _ in }
        let release = AsyncStream<Void>.makeStream()
        defer { release.continuation.finish() }
        let viewer = ChatImageViewerController(
            items: [.init(artifactId: "report", label: "Report", title: nil, pixelSize: nil)],
            index: 0,
            thumbnail: preview,
            usesReducedThumbnails: true,
            load: { _ in
                for await _ in release.stream {
                    break
                }
                return .data(.init(data: original, mimeType: "image/png"))
            })
        viewer.loadViewIfNeeded()
        XCTAssertNil(viewer.chrome.shareImage, "The preview can be displayed but must not be exported.")
        release.continuation.yield()
        for _ in 0..<100 where viewer.chrome.shareImage?.cgImage?.width != 8 {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertEqual(viewer.chrome.shareImage?.cgImage?.width, 8)
    }
}
