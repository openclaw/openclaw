import Foundation
import UniformTypeIdentifiers
import XCTest

final class ShareDocumentTests: XCTestCase {
    @MainActor func testPDFKeepsItsContentsAndNameWithoutExposingTheFileURL() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".pdf")
        let bytes = Data("%PDF-1.4\nDocument fixture\n%%EOF".utf8)
        try bytes.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        let provider = NSItemProvider()
        provider.suggestedName = "Packing slip.pdf"
        provider.registerFileRepresentation(
            forTypeIdentifier: UTType.pdf.identifier,
            fileOptions: [],
            visibility: .all)
        { @Sendable completion in
            completion(url, false, nil)
            return nil
        }
        let item = NSExtensionItem()
        item.attachments = [provider]
        let extracted = await ShareContentExtractor.extract(from: [item])
        let document = try XCTUnwrap(extracted.documents.first)
        XCTAssertEqual(document.data, bytes)
        XCTAssertEqual(document.fileName, "Packing slip.pdf")
        XCTAssertEqual(document.mimeType, "application/pdf")
        XCTAssertTrue(ShareDraftComposer.compose(from: extracted.payload).isEmpty)
        XCTAssertTrue(ShareComposeControlState.resolve(status: .ready, hasDraftText: false, hasAttachments: true)
            .isSendEnabled)
    }
}
