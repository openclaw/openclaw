import OpenClawKit
import UIKit
import UniformTypeIdentifiers
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatComposerImageDropTests: XCTestCase {
    private func model() -> OpenClawChatViewModel {
        OpenClawChatViewModel(
            sessionKey: "main", transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
    }

    private func imageData() throws -> Data {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let image = UIGraphicsImageRenderer(size: CGSize(width: 80, height: 120), format: format).image { context in
            UIColor.systemOrange.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 80, height: 120))
        }
        return try XCTUnwrap(image.pngData())
    }

    func testImageRepresentationWithoutAFileURLStagesAnAttachment() async throws {
        let model = self.model()
        defer { model.detachTransport() }
        let data = try self.imageData()
        let provider = NSItemProvider()
        provider.registerDataRepresentation(forTypeIdentifier: UTType.png.identifier, visibility: .all) { completion in
            DispatchQueue.global().async { completion(data, nil) }
            return nil
        }
        XCTAssertFalse(provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier))
        let owner = OpenClawChatAttachmentCaptureOwner(viewModel: model)
        let task = try XCTUnwrap(owner.addDroppedImages([provider]))
        XCTAssertEqual(model.preparingAttachments.count, 1)
        await task.value

        let attachment = try XCTUnwrap(model.attachments.first)
        XCTAssertEqual(model.attachments.count, 1)
        XCTAssertTrue(attachment.mimeType.hasPrefix("image/"))
        XCTAssertEqual(try XCTUnwrap(UIImage(data: attachment.data)).size, CGSize(width: 80, height: 120))
        XCTAssertNotNil(attachment.preview)
        XCTAssertTrue(model.preparingAttachments.isEmpty)
    }

    func testVectorFirstDropUsesItsBitmapRepresentation() async throws {
        let model = self.model()
        defer { model.detachTransport() }
        let provider = NSItemProvider()
        let svg = Data("<svg xmlns=\"http://www.w3.org/2000/svg\"/>".utf8)
        for (type, data) in try [(UTType.svg, svg), (.png, self.imageData())] {
            provider.registerDataRepresentation(forTypeIdentifier: type.identifier, visibility: .all) { completion in
                completion(data, nil)
                return nil
            }
        }
        await OpenClawChatAttachmentCaptureOwner(viewModel: model).addDroppedImages([provider])?.value

        XCTAssertEqual(model.attachments.count, 1)
        XCTAssertTrue(model.preparingAttachments.isEmpty)
    }

    func testTextDropIsNotAccepted() {
        let model = self.model()
        defer { model.detachTransport() }
        let owner = OpenClawChatAttachmentCaptureOwner(viewModel: model)
        XCTAssertNil(owner.addDroppedImages([NSItemProvider(object: "not an image" as NSString)]))
        XCTAssertTrue(model.preparingAttachments.isEmpty)
        XCTAssertTrue(model.attachments.isEmpty)
    }

    func testProviderReadStartsWithoutWaitingForTheMainActor() {
        let model = self.model()
        defer { model.detachTransport() }
        let started = DispatchSemaphore(value: 0)
        let provider = NSItemProvider()
        provider.registerDataRepresentation(forTypeIdentifier: UTType.png.identifier, visibility: .all) { completion in
            started.signal()
            completion(nil, CocoaError(.fileReadUnknown))
            return nil
        }
        let task = OpenClawChatAttachmentCaptureOwner(viewModel: model).addDroppedImages([provider])
        XCTAssertNotNil(task)
        // Blocking the main actor keeps the staging task from running, so only the drop callback can start the read.
        XCTAssertEqual(started.wait(timeout: .now() + 5), .success)
    }

    func testOversizedImageFileReportsItsSize() async throws {
        let model = self.model()
        defer { model.detachTransport() }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).png")
        XCTAssertTrue(FileManager.default.createFile(atPath: url.path, contents: nil))
        defer { try? FileManager.default.removeItem(at: url) }
        let handle = try FileHandle(forWritingTo: url)
        try handle.truncate(atOffset: UInt64(OpenClawChatViewModel.maxImageSourceBytes + 1))
        try handle.close()
        let provider = try XCTUnwrap(NSItemProvider(contentsOf: url))
        await OpenClawChatAttachmentCaptureOwner(viewModel: model).addDroppedImages([provider])?.value

        XCTAssertTrue(model.attachments.isEmpty)
        let tile = try XCTUnwrap(model.preparingAttachments.first)
        XCTAssertEqual(
            tile.failure,
            OpenClawChatViewModel.tooLargeMessage(tile.fileName, preparation: tile.id))
    }

    func testFailedImageLoadReportsTheFailureWithoutRetry() async throws {
        let model = self.model()
        defer { model.detachTransport() }
        let provider = NSItemProvider()
        provider.registerDataRepresentation(forTypeIdentifier: UTType.png.identifier, visibility: .all) { completion in
            completion(nil, CocoaError(.fileReadUnknown))
            return nil
        }
        let owner = OpenClawChatAttachmentCaptureOwner(viewModel: model)
        await owner.addDroppedImages([provider])?.value

        XCTAssertTrue(model.attachments.isEmpty)
        let tile = try XCTUnwrap(model.preparingAttachments.first)
        XCTAssertNotNil(tile.failure)
        XCTAssertNil(tile.reload)
    }

    func testLoadingDropPinsItsChatAndHonorsRemovedTiles() async throws {
        for remove in [false, true] {
            let model = self.model()
            defer { model.detachTransport() }
            let entered = AsyncTestGate()
            let release = AsyncTestGate()
            let data = try self.imageData()
            let provider = NSItemProvider()
            provider
                .registerDataRepresentation(forTypeIdentifier: UTType.png.identifier, visibility: .all) { completion in
                    Task {
                        entered.open()
                        await release.wait()
                        completion(data, nil)
                    }
                    return nil
                }
            let owner = OpenClawChatAttachmentCaptureOwner(viewModel: model)
            let task = try XCTUnwrap(owner.addDroppedImages([provider]))
            await entered.wait()
            if remove {
                try model.removeAttachment(XCTUnwrap(model.preparingAttachments.first?.id))
            } else {
                model.switchSession(to: "other")
                XCTAssertEqual(model.sessionKey, "main")
            }
            release.open()
            await task.value
            XCTAssertEqual(model.attachments.count, remove ? 0 : 1)
            XCTAssertTrue(model.preparingAttachments.isEmpty)
        }
    }

    func testStaleCaptureOwnerRejectsTheDrop() throws {
        let model = self.model()
        defer { model.detachTransport() }
        let provider = try NSItemProvider(item: self.imageData() as NSData, typeIdentifier: UTType.png.identifier)
        let owner = OpenClawChatAttachmentCaptureOwner(viewModel: model)
        model.switchSession(to: "other")
        XCTAssertTrue(model.attachments.isEmpty)
        XCTAssertNil(owner.addDroppedImages([provider]))
    }
}
