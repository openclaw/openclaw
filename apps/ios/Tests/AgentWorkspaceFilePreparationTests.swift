import UIKit
import XCTest
@testable import OpenClaw

@MainActor
final class AgentWorkspaceFilePreparationTests: XCTestCase {
    func testImagePreviewSharesOriginalBytes() async throws {
        let image = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 2), format: .init()).image { context in
            UIColor(red: 0, green: 0, blue: 1, alpha: 1).setFill()
            context.fill(CGRect(x: 0, y: 0, width: 4, height: 2))
        }
        let original = try XCTUnwrap(image.pngData())
        let prepared = try await PreparedWorkspaceFile.decode(Self.reply(with: original.base64EncodedString()))
        guard case let .image(preview, _) = prepared.content else {
            return XCTFail("Expected a native image preview")
        }
        XCTAssertEqual(preview.cgImage?.width, image.cgImage?.width)
        XCTAssertEqual(preview.cgImage?.height, image.cgImage?.height)
        XCTAssertEqual(try Self.sharedBytes(of: prepared), original)
    }

    func testUnreadableImageKeepsFallbackAndOriginalSharePolicy() async throws {
        let original = Data("not an image".utf8)
        let encoded = original.base64EncodedString()
        let corrupt = try await PreparedWorkspaceFile.decode(Self.reply(with: encoded))
        guard case let .unreadableImage(fallback, _) = corrupt.content else {
            return XCTFail("Expected the original text when UIKit cannot open the bytes")
        }
        XCTAssertEqual(fallback, encoded)
        XCTAssertEqual(try Self.sharedBytes(of: corrupt), original)

        let invalidBase64 = "invalid!"
        let invalid = try await PreparedWorkspaceFile.decode(Self.reply(with: invalidBase64))
        guard case let .unreadableImage(text, _) = invalid.content else {
            return XCTFail("Expected the original text for invalid base64")
        }
        XCTAssertEqual(text, invalidBase64)
        XCTAssertThrowsError(try Self.sharedBytes(of: invalid))
    }

    func testCancelledPreviewDoesNotPrepareReply() async throws {
        let reply = try Self.reply(with: "invalid!")
        let decode = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await PreparedWorkspaceFile.decode(reply)
        }
        do {
            _ = try await decode.value
            XCTFail("A cancelled visit must not prepare a preview")
        } catch is CancellationError {
            // Expected.
        }
    }

    private static func reply(with content: String) throws -> Data {
        try JSONSerialization.data(withJSONObject: [
            "agentId": "main",
            "file": [
                "path": "preview.png",
                "name": "preview.png",
                "size": content.utf8.count,
                "updatedAtMs": 1_700_000_000_000,
                "mimeType": "image/png",
                "encoding": "base64",
                "content": content,
            ],
        ])
    }

    private static func sharedBytes(of file: PreparedWorkspaceFile) throws -> Data {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: url) }
        try file.writeContents(to: url)
        return try Data(contentsOf: url)
    }
}
