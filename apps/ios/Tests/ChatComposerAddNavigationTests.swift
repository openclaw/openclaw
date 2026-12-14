import XCTest
@testable import OpenClawChatUI

@MainActor
final class ChatComposerAddNavigationTests: XCTestCase {
    func testOnlyRootOffersCloseDuringConnectorRoundTrip() {
        var path: [ChatComposerAddSheet.Route] = []
        XCTAssertTrue(ChatComposerAddSheet.showsCloseButton(for: path))
        path.append(.connectors)
        XCTAssertFalse(ChatComposerAddSheet.showsCloseButton(for: path))
        path.append(.connector("GitHub"))
        XCTAssertFalse(ChatComposerAddSheet.showsCloseButton(for: path))
        path.removeLast()
        XCTAssertFalse(ChatComposerAddSheet.showsCloseButton(for: path))
        path.removeLast()
        XCTAssertTrue(ChatComposerAddSheet.showsCloseButton(for: path))
    }
}
