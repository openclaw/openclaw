import XCTest
@testable import OpenClawChatUI

final class ChatHistoryInlineImageTests: XCTestCase {
    func testTextOnlyPreprocessingLeavesImagesForTheRenderer() {
        let pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4ryDwHwAFgAIvGuEDTwAAAABJRU5ErkJggg=="
        let text = """
        Prompt
        ![Pixel](data:image/png;base64,\(pixel))
        ![Remote](https://example.com/image.png)
        """
        let history = ChatMarkdownPreprocessor.preprocess(markdown: text, extractImages: false)
        let rendered = ChatMarkdownPreprocessor.preprocess(markdown: text)
        XCTAssertEqual(history.cleaned, "Prompt\n\nRemote")
        XCTAssertEqual(history.cleaned, rendered.cleaned)
        XCTAssertTrue(history.images.isEmpty)
        XCTAssertEqual(rendered.images.map(\.label), ["Pixel"])
        XCTAssertNotNil(rendered.images.first?.image)
    }
}
