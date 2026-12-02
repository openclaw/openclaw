import Foundation
import OpenClawKit
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class PickedVideoAttachmentTests: XCTestCase {
    /// Two seconds of a synthetic moving test chart, Motion JPEG, 160 × 112 at 10 fps.
    private func movie() throws -> URL {
        try XCTUnwrap(Bundle(for: Self.self).url(forResource: "picked-video-chart", withExtension: "mov"))
    }

    private func model(remaining: Int) -> OpenClawChatViewModel {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
        let used = GatewayAttachmentLimits.legacyClientFallback.maxBytes - remaining
        if used > 0 {
            model.attachments = [OpenClawPendingAttachment(
                url: nil, data: Data(count: used), fileName: "notes.zip", mimeType: "application/zip", preview: nil)]
        }
        return model
    }

    func testPickedMovieKeepsOriginalBytesWhenItFits() async throws {
        let url = try self.movie()
        let original = try Data(contentsOf: url)
        let model = self.model(remaining: original.count)
        defer { model.detachTransport() }
        await model.addVideoAttachment(url: url, fileName: "chart.mov", mimeType: "video/quicktime")
        let movie = try XCTUnwrap(model.attachments.last)
        XCTAssertEqual(movie.fileName, "chart.mov")
        XCTAssertEqual(movie.mimeType, "video/quicktime")
        XCTAssertEqual(movie.data, original)
    }

    func testPickedMovieFitsBesideAnotherAttachmentWithoutTrimming() async throws {
        let url = try self.movie()
        let remaining = 65000
        let model = self.model(remaining: remaining)
        defer { model.detachTransport() }
        XCTAssertGreaterThan(try Data(contentsOf: url).count, remaining)
        await model.addVideoAttachment(url: url, fileName: "chart.mov", mimeType: "video/quicktime")
        XCTAssertEqual(model.attachments.map(\.fileName), ["notes.zip", "chart.mp4"])
        let movie = try XCTUnwrap(model.attachments.last)
        XCTAssertEqual(movie.mimeType, "video/mp4")
        XCTAssertLessThanOrEqual(movie.data.count, remaining)
        XCTAssertEqual(try XCTUnwrap(movie.durationSeconds), 2, accuracy: 0.05)
    }

    func testOversizedExportLeavesTheOtherAttachmentAndExplainsTheBudget() async throws {
        let model = self.model(remaining: 1000)
        defer { model.detachTransport() }
        let tile = model.beginAttachmentPreparation(fileName: "chart.mov", mimeType: "video/quicktime")
        try await model.addVideoAttachment(
            url: self.movie(),
            fileName: "chart.mov",
            mimeType: "video/quicktime",
            preparation: tile)
        XCTAssertEqual(model.attachments.map(\.fileName), ["notes.zip"])
        let failure = try XCTUnwrap(model.preparingAttachments.first?.failure)
        XCTAssertTrue(failure.contains(ByteCountFormatter.string(fromByteCount: 1000, countStyle: .file)))
        XCTAssertTrue(failure.contains("select it again"))
        XCTAssertTrue(failure.contains("smaller video"))
    }
}
