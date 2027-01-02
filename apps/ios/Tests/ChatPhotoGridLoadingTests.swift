import Observation
import OpenClawKit
import SwiftUI
import UIKit
import XCTest
@testable import OpenClawChatUI

@MainActor
final class ChatPhotoGridLoadingTests: XCTestCase {
    func testOfflinePendingPhotoRendersWithAnInboundURL() async throws {
        let bytes = UIGraphicsImageRenderer(size: CGSize(width: 64, height: 48))
            .jpegData(withCompressionQuality: 0.9) { context in
                UIColor.systemBlue.setFill()
                context.fill(CGRect(x: 0, y: 0, width: 64, height: 48))
            }
        let expected = try XCTUnwrap(ChatMediaImageDecoder.decode(bytes)?.pngData())
        for cacheFirst in [false, true] {
            let key = UUID().uuidString
            let url = "media://inbound/\(key).jpg"
            let photo = OpenClawChatMessageContent.sentAttachment(
                type: "image",
                mimeType: "image/jpeg",
                fileName: "local.jpg",
                data: bytes,
                durationSeconds: nil)
            let inbound = OpenClawChatMessageContent(type: "image", mimeType: "image/jpeg", url: url)
            let local = OpenClawChatMessage(role: "user", content: [photo], timestamp: 1, idempotencyKey: key)
            let cached = OpenClawChatMessage(role: "user", content: [inbound], timestamp: 2, idempotencyKey: key)
            let visibleID = cacheFirst ? cached.id : local.id
            let pending = OpenClawChatViewModel.cachedMessage(cached, pending: local, visibleID: visibleID)
            XCTAssertEqual(pending.id, visibleID)
            XCTAssertEqual(pending.content.first?.url, url)
            let id = try XCTUnwrap(ChatUserImageSource.pageID(pending.content[0]))
            let fixture = AlbumConfirmationFixture(photos: [], offline: true)
            let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
            let previous = scene.keyWindow
            let window = UIWindow(windowScene: scene)
            let row = AlbumConfirmationRow(message: pending, fixture: fixture)
            let host = UIHostingController(rootView: row)
            window.rootViewController = host
            window.makeKeyAndVisible()
            defer {
                window.isHidden = true
                window.rootViewController = nil
                previous?.makeKey()
            }
            host.view.layoutIfNeeded()
            let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
                MainActor.assumeIsolated { ChatImageViewerSources.view(for: id)?.image != nil }
            }, object: nil)
            await self.fulfillment(of: [ready], timeout: 5)
            let preview = try XCTUnwrap(ChatImageViewerSources.view(for: id)?.image)
            XCTAssertEqual(preview.pngData(), expected)
            let live = OpenClawChatViewModel.reconcileMessageIDs(previous: [pending], incoming: [cached])
            XCTAssertEqual(live.map(\.id), [visibleID])
            let confirmed = try XCTUnwrap(live.first?.content.first)
            XCTAssertEqual(ChatUserImageSource(confirmed)?.loadID, url)
            XCTAssertNil(confirmed.localImageData)
        }
    }

    func testConfirmationKeepsRenderedAlbumPreviews() async throws {
        try await self.verifyAlbumConfirmation(reordered: false)
    }

    func testReorderedConfirmationLoadsCanonicalAlbumPreviews() async throws {
        try await self.verifyAlbumConfirmation(reordered: true)
    }

    func testConfirmedAlbumPhotoRemovedOnGatewayDisappearsAfterReconnect() async throws {
        let prefix = UUID().uuidString
        let photos = (0..<5).map { index in
            let bytes = UIGraphicsImageRenderer(size: CGSize(width: 900, height: 900)).pngData { context in
                UIColor(hue: CGFloat(index) / 5, saturation: 0.7, brightness: 0.8, alpha: 1).setFill()
                context.fill(CGRect(x: 0, y: 0, width: 900, height: 900))
            }
            return OpenClawChatMessageContent.sentAttachment(
                type: "image",
                mimeType: "image/png",
                fileName: "\(prefix)-\(index).png",
                data: bytes,
                durationSeconds: nil)
        }
        let local = OpenClawChatMessage(role: "user", content: photos, timestamp: 1, idempotencyKey: prefix)
        let confirmed = photos.enumerated().map { index, photo in
            OpenClawChatMessageContent(
                type: "image",
                mimeType: photo.mimeType,
                fileName: photo.fileName,
                url: "media://inbound/\(prefix)-\(index).png",
                sizeBytes: photo.sizeBytes)
        }
        let canonical = OpenClawChatMessage(role: "user", content: confirmed, timestamp: 2, idempotencyKey: prefix)
        let fixture = AlbumConfirmationFixture(photos: photos)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
        let host = UIHostingController(rootView: AlbumConfirmationRow(message: local, fixture: fixture))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        host.view.layoutIfNeeded()
        _ = try await self.renderedPreviews(
            local.content.prefix(4).compactMap(ChatUserImageSource.pageID),
            in: host.view)

        let adopted = try XCTUnwrap(OpenClawChatViewModel.reconcileMessageIDs(
            previous: [local], incoming: [canonical]).first)
        host.rootView = AlbumConfirmationRow(message: adopted, fixture: fixture)
        host.view.setNeedsLayout()
        host.view.layoutIfNeeded()
        let confirmedIDs = canonical.content.prefix(4).compactMap(ChatUserImageSource.pageID)
        _ = try await self.renderedPreviews(confirmedIDs, in: host.view)
        XCTAssertTrue(fixture.thumbnailLoads.isEmpty)

        // Delete photo 0 on the Gateway, disconnect, then reconnect.
        let deletedID = try XCTUnwrap(confirmedIDs.first)
        fixture.removedIDs.insert(deletedID)
        fixture.offline = true
        host.rootView = AlbumConfirmationRow(message: adopted, fixture: fixture)
        host.view.setNeedsLayout()
        host.view.layoutIfNeeded()
        try await Task.sleep(for: .milliseconds(50))

        fixture.offline = false
        host.rootView = AlbumConfirmationRow(message: adopted, fixture: fixture)
        host.view.setNeedsLayout()
        host.view.layoutIfNeeded()
        let disappeared = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            MainActor.assumeIsolated {
                host.view.layoutIfNeeded()
                return ChatImageViewerSources.view(for: deletedID)?.image == nil
            }
        }, object: nil)
        await self.fulfillment(of: [disappeared], timeout: 5)
        XCTAssertNotNil(ChatImageViewerSources.view(for: confirmedIDs[1])?.image)
    }

    private func verifyAlbumConfirmation(reordered: Bool) async throws {
        let prefix = UUID().uuidString
        let photos = (0..<5).map { index in
            let bytes = UIGraphicsImageRenderer(size: CGSize(width: 900, height: 900)).pngData { context in
                UIColor(hue: CGFloat(index) / 5, saturation: 0.7, brightness: 0.8, alpha: 1).setFill()
                context.fill(CGRect(x: 0, y: 0, width: 900, height: 900))
            }
            return OpenClawChatMessageContent.sentAttachment(
                type: "image",
                mimeType: "image/png",
                fileName: "\(prefix)-\(index).png",
                data: bytes,
                durationSeconds: nil)
        }
        let local = OpenClawChatMessage(
            role: "user", content: photos, timestamp: 1, idempotencyKey: prefix)
        var confirmed = photos.enumerated().map { index, photo in
            OpenClawChatMessageContent(
                type: "image",
                mimeType: photo.mimeType,
                fileName: photo.fileName,
                url: "media://inbound/\(prefix)-\(index).png",
                sizeBytes: photo.sizeBytes)
        }
        if reordered { confirmed.swapAt(0, 1) }
        let canonical = OpenClawChatMessage(
            role: "user", content: confirmed, timestamp: 2, idempotencyKey: prefix)
        let fixture = AlbumConfirmationFixture(photos: photos)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
        let host = UIHostingController(rootView: AlbumConfirmationRow(message: local, fixture: fixture))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        host.view.layoutIfNeeded()
        let localIDs = local.content.prefix(4).compactMap(ChatUserImageSource.pageID)
        let previews = try await self.renderedPreviews(localIDs, in: host.view)

        let adopted = try XCTUnwrap(OpenClawChatViewModel.reconcileMessageIDs(
            previous: [local], incoming: [canonical]).first)
        XCTAssertEqual(adopted.id, local.id)
        host.rootView = AlbumConfirmationRow(message: adopted, fixture: fixture)
        host.view.setNeedsLayout()
        host.view.layoutIfNeeded()

        let confirmedIDs = canonical.content.prefix(4).compactMap(ChatUserImageSource.pageID)
        let rendered = try await self.renderedPreviews(confirmedIDs, in: host.view)
        print("album-confirmation reordered=\(reordered) compact-loads=\(fixture.thumbnailLoads.count)")
        if reordered {
            XCTAssertEqual(fixture.thumbnailLoads.sorted(), confirmedIDs.sorted())
            for image in rendered {
                XCTAssertFalse(previews.contains { $0 === image })
            }
        } else {
            XCTAssertTrue(fixture.thumbnailLoads.isEmpty)
            for (image, preview) in zip(rendered, previews) {
                XCTAssertTrue(image === preview)
            }
        }
    }

    private func renderedPreviews(_ ids: [String], in view: UIView) async throws -> [UIImage] {
        XCTAssertEqual(ids.count, 4)
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            MainActor.assumeIsolated {
                view.layoutIfNeeded()
                return ids.allSatisfy { ChatImageViewerSources.view(for: $0)?.image != nil }
            }
        }, object: nil)
        await self.fulfillment(of: [ready], timeout: 5)
        return try ids.map { try XCTUnwrap(ChatImageViewerSources.view(for: $0)?.image) }
    }

    func testTranscriptDecodesOnlyTheFirstFourPhotosAtThumbnailSize() async throws {
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 900, height: 900))
        let bytes = renderer.pngData { context in
            UIColor.systemBlue.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 900, height: 900))
        }
        let encoded = bytes.base64EncodedString()
        let prefix = UUID().uuidString
        let photos = (1...9).map { index in
            OpenClawChatMessageContent(
                type: "image",
                mimeType: "image/png",
                fileName: "\(prefix)-\(index).png",
                sizeBytes: bytes.count,
                content: .init(encoded))
        }
        let message = OpenClawChatMessage(role: "user", content: photos, timestamp: nil)
        let ids = message.content.compactMap(ChatUserImageSource.pageID)
        XCTAssertEqual(ids.count, 9)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
        let row = ChatMessageBubble(
            message: message,
            style: .standard,
            markdownVariant: .standard,
            displayOptions: [],
            contextWindowTokens: nil,
            userMessageExpanded: false,
            onToggleUserMessageExpanded: {},
            inlineWidgetScope: .init(
                modelID: ObjectIdentifier(window),
                sessionTarget: .init(sessionKey: "main", agentID: nil),
                sessionGeneration: 0),
            mediaPlaybackAllowed: { true })
        window.rootViewController = UIHostingController(rootView: row)
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        window.rootViewController?.view.layoutIfNeeded()
        let decoded = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            MainActor.assumeIsolated { ids.prefix(4).allSatisfy { ChatImageViewerSources.view(for: $0)?.image != nil } }
        }, object: nil)
        await self.fulfillment(of: [decoded], timeout: 5)
        for id in ids.prefix(4) {
            let image = try XCTUnwrap(ChatImageViewerSources.view(for: id)?.image)
            XCTAssertLessThanOrEqual(max(image.size.width, image.size.height) * image.scale, 480)
        }
        for id in ids.dropFirst(4) {
            XCTAssertNil(ChatImageViewerSources.view(for: id))
            // The local source reads the header when it acquires the base64 bytes, before decoding pixels.
            XCTAssertNil(ChatMediaImageMemory.size(for: id))
        }
    }
}

@MainActor
@Observable
private final class AlbumConfirmationFixture {
    @ObservationIgnored var thumbnailLoads: [String] = []
    @ObservationIgnored var removedIDs: Set<String> = []
    @ObservationIgnored let photos: [OpenClawChatMessageContent]

    var offline: Bool

    init(photos: [OpenClawChatMessageContent], offline: Bool = false) {
        self.photos = photos
        self.offline = offline
    }

    var resources: ChatGatewayResources {
        ChatGatewayResources(
            owner: ObjectIdentifier(self),
            isResolverReady: { !self.offline },
            faviconContext: { nil },
            loadFavicon: { _ in nil },
            resolveWidgetResource: { _, _ in nil },
            loadMedia: { _, _, _ in nil },
            loadImageThumbnail: { id in
                self.thumbnailLoads.append(id)
                guard let photo = self.photos.first(where: { id == "media://inbound/\($0.fileName ?? "")" }),
                      let data = photo.localImageData else { return nil }
                return OpenClawChatMediaData(data: data, mimeType: "image/png")
            },
            displayImage: { source, _, receive in
                guard OpenClawChatInboundMedia.canonicalSource(source) != nil else { return false }
                self.thumbnailLoads.append(source)
                if self.offline {
                    await receive(.unavailable)
                    return true
                }
                if self.removedIDs.contains(source) {
                    await receive(.removed)
                    return true
                }
                guard let photo = self.photos.first(where: { source == "media://inbound/\($0.fileName ?? "")" }),
                      let data = photo.localImageData,
                      let cgImage = ChatMediaImageDecoder.decode(data)?.cgImage
                else { return false }
                await receive(.image(cgImage, replacing: false))
                return true
            })
    }
}

private struct AlbumConfirmationRow: View {
    let message: OpenClawChatMessage
    let fixture: AlbumConfirmationFixture

    var body: some View {
        ChatMessageBubble(
            message: self.message,
            style: .standard,
            markdownVariant: .standard,
            displayOptions: [],
            contextWindowTokens: nil,
            userMessageExpanded: false,
            onToggleUserMessageExpanded: {},
            inlineWidgetScope: .init(
                modelID: ObjectIdentifier(self.fixture),
                sessionTarget: .init(sessionKey: "main", agentID: nil),
                sessionGeneration: 0),
            mediaPlaybackAllowed: { true })
            .environment(\.openClawChatGateway, self.fixture.resources)
    }
}
