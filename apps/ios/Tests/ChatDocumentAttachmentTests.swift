import OpenClawKit
import XCTest
@testable import OpenClawChatUI

final class ChatDocumentAttachmentTests: XCTestCase {
    @MainActor func testDocumentCardMetadataAndDownloadFailures() {
        XCTAssertEqual(
            ChatDocumentAttachment.metadata(name: "plan.pdf", mimeType: "application/pdf", size: 248_000),
            "PDF · 248 KB")
        XCTAssertEqual(ChatDocumentAttachment.metadata(name: "plan", mimeType: "application/pdf", size: nil), "PDF")
        XCTAssertEqual(ChatDocumentAttachment.metadata(name: "logs.zip", mimeType: "", size: -1), "ZIP")
        XCTAssertEqual(ChatDocumentAttachment.metadata(name: "notes", mimeType: "", size: nil), "File")
        typealias Failure = OpenClawChatMediaArtifactLoader.LoadError
        XCTAssertEqual(ChatDocumentAttachment.Phase(error: Failure.requestFailed(statusCode: 503)), .failed)
        XCTAssertEqual(ChatDocumentAttachment.Phase(error: Failure.requestFailed(statusCode: 401)), .failed)
        XCTAssertEqual(ChatDocumentAttachment.Phase(error: Failure.requestFailed(statusCode: 410)), .unavailable)
        let removed = GatewayResponseError(
            method: "artifacts.download",
            code: "INVALID_REQUEST",
            message: nil,
            details: ["type": .init("artifact_not_found")])
        XCTAssertEqual(ChatDocumentAttachment.Phase(error: removed), .unavailable)
    }

    @MainActor func testOfflineCardKeepsRecordedTypeAndSize() {
        typealias Detail = ChatDocumentAttachment.Detail
        XCTAssertEqual(Detail(phase: .ready, offline: true), .metadata)
        XCTAssertEqual(Detail(phase: .failed, offline: true), .metadata)
        XCTAssertEqual(Detail(phase: .failed, offline: false), .retry)
        XCTAssertEqual(Detail(phase: .unavailable, offline: true), .unavailable)
    }
}
