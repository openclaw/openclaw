import ImageIO
import UIKit
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI
@testable import OpenClawKit

final class ChatCameraUploadTests: XCTestCase {
    private func fixture(width: Int, height: Int, orientation: UIImage.Orientation) throws -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let size = CGSize(width: width, height: height)
        let image = UIGraphicsImageRenderer(size: size, format: format).image { context in
            let half = CGSize(width: size.width / 2, height: size.height / 2)
            let colors = [
                UIColor(red: 1, green: 0, blue: 0, alpha: 1),
                UIColor(red: 0, green: 1, blue: 0, alpha: 1),
                UIColor(red: 0, green: 0, blue: 1, alpha: 1),
                UIColor(red: 1, green: 1, blue: 0, alpha: 1),
            ]
            for (index, color) in colors.enumerated() {
                context.cgContext.setFillColor(color.cgColor)
                context.fill(CGRect(
                    origin: CGPoint(x: CGFloat(index % 2) * half.width, y: CGFloat(index / 2) * half.height),
                    size: half))
            }
        }
        return try UIImage(cgImage: XCTUnwrap(image.cgImage), scale: 2, orientation: orientation)
    }

    private func quadrantColors(_ image: CGImage) throws -> [UInt8] {
        var bytes = [UInt8](repeating: 0, count: 16)
        try bytes.withUnsafeMutableBytes { buffer in
            let context = try XCTUnwrap(CGContext(
                data: buffer.baseAddress,
                width: 2,
                height: 2,
                bitsPerComponent: 8,
                bytesPerRow: 8,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
            context.interpolationQuality = .none
            context.draw(image, in: CGRect(x: 0, y: 0, width: 2, height: 2))
        }
        return stride(from: 0, to: bytes.count, by: 4).map { i in
            (bytes[i] > 127 ? 4 : 0) | (bytes[i + 1] > 127 ? 2 : 0) | (bytes[i + 2] > 127 ? 1 : 0)
        }
    }

    func testCameraPixelsMatchOrientedUploadWithoutUpscaling() throws {
        let cases: [(Int, Int, UIImage.Orientation, CGSize)] = [
            (2400, 1800, .right, CGSize(width: 1200, height: 1600)), (
                2400,
                1800,
                .leftMirrored,
                CGSize(width: 1200, height: 1600)),
            (8064, 6048, .up, CGSize(width: 1600, height: 1200)), (
                120,
                80,
                .downMirrored,
                CGSize(width: 120, height: 80)),
            (120, 80, .upMirrored, CGSize(width: 120, height: 80)), (120, 80, .down, CGSize(width: 120, height: 80)),
            (120, 80, .left, CGSize(width: 80, height: 120)), (120, 80, .rightMirrored, CGSize(width: 80, height: 120)),
        ]
        for (width, height, orientation, expectedSize) in cases {
            let image = try self.fixture(width: width, height: height, orientation: orientation)
            let oldInput = try XCTUnwrap(image.jpegData(compressionQuality: 0.92))
            let reference = try ChatImageProcessor.processForUpload(data: oldInput)
            let upload = try ChatImageProcessor.processForUpload(image: image)
            XCTAssertLessThanOrEqual(upload.count, ChatImageProcessor.maxPayloadBytes)
            let expected = try XCTUnwrap(UIImage(data: reference)?.cgImage)
            let actual = try XCTUnwrap(UIImage(data: upload)?.cgImage)
            XCTAssertEqual(actual.width, Int(expectedSize.width))
            XCTAssertEqual(actual.height, Int(expectedSize.height))
            XCTAssertEqual(actual.width, expected.width)
            XCTAssertEqual(actual.height, expected.height)
            let colors = try self.quadrantColors(actual)
            XCTAssertEqual(Set(colors).count, 4)
            XCTAssertEqual(try self.quadrantColors(expected), colors)
        }
    }

    @MainActor
    func testCameraUploadStagesExactBytesAndHonorsRemovedTile() async throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: CameraUploadTransport())
        defer { model.detachTransport() }
        let image = try self.fixture(width: 80, height: 60, orientation: .rightMirrored)
        let jpeg = try ChatImageProcessor.processForUpload(image: image)
        let session = model.currentSessionSnapshot()
        let name = "camera.jpg"
        let kept = try XCTUnwrap(model.beginAttachmentPreparation(
            fileName: name,
            mimeType: "image/jpeg",
            preview: image))
        await model.addProcessedCameraImage(jpeg, fileName: name, for: session, preparation: kept)
        XCTAssertEqual(model.attachments.map(\.id), [kept])
        XCTAssertEqual(model.attachments.first?.data, jpeg)
        let removed = try XCTUnwrap(model.beginAttachmentPreparation(
            fileName: name,
            mimeType: "image/jpeg",
            preview: image))
        model.removeAttachment(removed)
        await model.addProcessedCameraImage(jpeg, fileName: name, for: session, preparation: removed)
        XCTAssertEqual(model.attachments.map(\.id), [kept])
        model.removeAttachment(kept)
        model.switchSession(to: "other")
        XCTAssertFalse(model.isCurrentSession(session))
        await model.addProcessedCameraImage(jpeg, fileName: name, for: session, preparation: kept)
        XCTAssertTrue(model.attachments.isEmpty)
    }

    @MainActor
    func testCameraUploadHonorsIndividualAndAggregateLimits() async throws {
        let image = try self.fixture(width: 80, height: 60, orientation: .up)
        let jpeg = try ChatImageProcessor.processForUpload(image: image)
        for individual in [true, false] {
            let limits = GatewayAttachmentLimits(
                maxBytes: jpeg.count,
                maxImageBytes: individual ? jpeg.count - 1 : jpeg.count)
            let model = OpenClawChatViewModel(sessionKey: "main", transport: CameraUploadTransport(limits: limits))
            defer { model.detachTransport() }
            let session = model.currentSessionSnapshot()
            let first = try XCTUnwrap(model.beginAttachmentPreparation(fileName: "one.jpg", mimeType: "image/jpeg"))
            await model.addProcessedCameraImage(jpeg, fileName: "one.jpg", for: session, preparation: first)
            if individual {
                XCTAssertTrue(model.attachments.isEmpty)
                XCTAssertNotNil(model.preparingAttachments.first?.failure)
            } else {
                let second = try XCTUnwrap(model.beginAttachmentPreparation(
                    fileName: "two.jpg",
                    mimeType: "image/jpeg"))
                await model.addProcessedCameraImage(jpeg, fileName: "two.jpg", for: session, preparation: second)
                XCTAssertEqual(model.attachments.map(\.id), [first])
                XCTAssertEqual(model.attachments.first?.data, jpeg)
                XCTAssertEqual(model.preparingAttachments.map(\.id), [second])
                XCTAssertNotNil(model.preparingAttachments.first?.failure)
            }
        }
    }

    @MainActor
    func testCameraUploadRevalidatesAfterSuspendedLimits() async throws {
        let image = try self.fixture(width: 80, height: 60, orientation: .up)
        let jpeg = try ChatImageProcessor.processForUpload(image: image)
        for action in ["switch", "remove", "cancel", "detach"] {
            let gate = CameraUploadGate()
            let model = OpenClawChatViewModel(sessionKey: "main", transport: CameraUploadTransport(gate: gate))
            defer { model.detachTransport() }
            let session = model.currentSessionSnapshot()
            let tile = try XCTUnwrap(model.beginAttachmentPreparation(fileName: "photo.jpg", mimeType: "image/jpeg"))
            let task = Task { await model.addProcessedCameraImage(
                jpeg,
                fileName: "photo.jpg",
                for: session,
                preparation: tile) }
            await gate.waitUntilEntered()
            switch action {
            case "switch": model.switchSession(to: "other")
            case "remove": model.removeAttachment(tile)
            case "detach": model.detachTransport()
            default: task.cancel()
            }
            await gate.release()
            await task.value
            if action == "switch" {
                XCTAssertEqual(model.sessionKey, session.key)
                XCTAssertEqual(model.attachments.map(\.id), [tile])
                XCTAssertNotNil(model.errorText)
            } else {
                XCTAssertTrue(model.attachments.isEmpty, action)
                XCTAssertNil(model.errorText, action)
            }
        }
    }

    func testSharedEncoderStillEnforcesByteBudget() throws {
        let image = try self.fixture(width: 800, height: 600, orientation: .up)
        let data = try XCTUnwrap(image.jpegData(compressionQuality: 0.92))
        XCTAssertThrowsError(try JPEGTranscoder.transcodeToJPEG(imageData: data, quality: 0.8, maxBytes: 1)) { error in
            guard case let JPEGTranscodeError.sizeLimitExceeded(maxBytes, actualBytes) = error else {
                return XCTFail("Expected the unchanged byte-budget error, got \(error)")
            }
            XCTAssertEqual(maxBytes, 1)
            XCTAssertGreaterThan(actualBytes, maxBytes)
        }
        XCTAssertThrowsError(try ChatImageProcessor.processForUpload(image: UIImage()))
    }
}

private struct CameraUploadTransport: OpenClawChatTransport {
    var limits: GatewayAttachmentLimits = .legacyClientFallback
    var gate: CameraUploadGate?
    let base = ToolResultIngestionTransport()

    func attachmentLimits() async -> GatewayAttachmentLimits? {
        await self.gate?.wait()
        return self.limits
    }

    func requestHealth(timeoutMs: Int) async throws -> Bool {
        try await self.base.requestHealth(timeoutMs: timeoutMs)
    }

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        self.base.events()
    }

    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        try await self.base.requestHistory(sessionKey: sessionKey)
    }

    func sendMessage(
        sessionKey: String,
        message: String,
        thinking: String,
        idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        try await self.base.sendMessage(
            sessionKey: sessionKey,
            message: message,
            thinking: thinking,
            idempotencyKey: idempotencyKey,
            attachments: attachments)
    }
}

private actor CameraUploadGate {
    private var entered = false
    private var arrival: CheckedContinuation<Void, Never>?
    private var continuation: CheckedContinuation<Void, Never>?

    func wait() async {
        await withCheckedContinuation { continuation in
            self.continuation = continuation
            self.entered = true
            self.arrival?.resume()
            self.arrival = nil
        }
    }

    func waitUntilEntered() async {
        guard !self.entered else { return }
        await withCheckedContinuation { self.arrival = $0 }
    }

    func release() {
        self.continuation?.resume()
        self.continuation = nil
    }
}
