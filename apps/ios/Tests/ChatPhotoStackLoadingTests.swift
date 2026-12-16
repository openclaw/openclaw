import OpenClawKit
import SwiftUI
import UIKit
import XCTest
@testable import OpenClawChatUI

@MainActor
final class ChatPhotoStackLoadingTests: XCTestCase {
    func testConfirmationKeepsRenderedAlbumPreviews() async throws {
        try await self.verifyAlbumConfirmation(reordered: false)
    }

    func testReorderedConfirmationLoadsCanonicalAlbumPreviews() async throws {
        try await self.verifyAlbumConfirmation(reordered: true)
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
        let localIDs = local.content.prefix(3).compactMap(ChatUserImageSource.pageID)
        let previews = try await self.renderedPreviews(localIDs, in: host.view)

        let adopted = try XCTUnwrap(OpenClawChatViewModel.reconcileMessageIDs(
            previous: [local], incoming: [canonical]).first)
        XCTAssertEqual(adopted.id, local.id)
        host.rootView = AlbumConfirmationRow(message: adopted, fixture: fixture)
        host.view.setNeedsLayout()
        host.view.layoutIfNeeded()

        let confirmedIDs = canonical.content.prefix(3).compactMap(ChatUserImageSource.pageID)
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
        XCTAssertEqual(ids.count, 3)
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            MainActor.assumeIsolated {
                view.layoutIfNeeded()
                return ids.allSatisfy { ChatImageViewerSources.view(for: $0)?.image != nil }
            }
        }, object: nil)
        await self.fulfillment(of: [ready], timeout: 5)
        return try ids.map { try XCTUnwrap(ChatImageViewerSources.view(for: $0)?.image) }
    }

    func testTranscriptDecodesOnlyTheFirstThreePhotosAtThumbnailSize() async throws {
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
        let ids = photos.compactMap(ChatUserImageSource.pageID)
        XCTAssertEqual(ids.count, 9)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
        let row = ChatMessageBubble(
            message: .init(role: "user", content: photos, timestamp: nil),
            style: .standard,
            markdownVariant: .standard,
            displayOptions: [],
            showsAssistantAvatar: false,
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
            MainActor.assumeIsolated { ids.prefix(3).allSatisfy { ChatImageViewerSources.view(for: $0)?.image != nil } }
        }, object: nil)
        await self.fulfillment(of: [decoded], timeout: 5)
        for id in ids.prefix(3) {
            let image = try XCTUnwrap(ChatImageViewerSources.view(for: id)?.image)
            XCTAssertLessThanOrEqual(max(image.size.width, image.size.height) * image.scale, 480)
        }
        for id in ids.dropFirst(3) {
            XCTAssertNil(ChatImageViewerSources.view(for: id))
            // The local source reads the header when it acquires the base64 bytes, before decoding pixels.
            XCTAssertNil(ChatMediaImageMemory.size(for: id))
        }
    }
}

@MainActor
private final class AlbumConfirmationFixture {
    var thumbnailLoads: [String] = []
    let photos: [OpenClawChatMessageContent]

    init(photos: [OpenClawChatMessageContent]) {
        self.photos = photos
    }

    var resources: ChatGatewayResources {
        ChatGatewayResources(
            owner: ObjectIdentifier(self),
            isResolverReady: { true },
            faviconContext: { nil },
            loadFavicon: { _ in nil },
            resolveWidgetResource: { _, _ in nil },
            loadMedia: { _, _, _ in nil },
            loadImageThumbnail: { id in
                self.thumbnailLoads.append(id)
                guard let photo = self.photos.first(where: { id == "media://inbound/\($0.fileName ?? "")" }),
                      let data = photo.localImageData else { return nil }
                return OpenClawChatMediaData(data: data, mimeType: "image/png")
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
            showsAssistantAvatar: false,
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
