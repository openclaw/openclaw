import OpenClawKit
import SwiftUI
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatDraftNoticeTests: XCTestCase {
    func testHistoryFailureReplacesDraftIdentityUntilRecovery() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let model = OpenClawChatViewModel(
            sessionKey: "draft", transport: LocalFixtureChatTransport(fixture: .appleReviewDemo))
        let arrived = self.expectation(description: "Draft identity appeared")
        let left = self.expectation(description: "Draft identity yielded to the error card")
        let returned = self.expectation(description: "Draft identity returned after recovery")
        let removed = self.expectation(description: "Draft identity disappeared during teardown")
        var first = true
        var tearingDown = false
        let identity = Color.clear.onAppear {
            (first ? arrived : returned).fulfill()
            first = false
        }.onDisappear { (tearingDown ? removed : left).fulfill() }
        let chat = OpenClawChatView(viewModel: model, loadsOnAppear: false, showsComposer: false)
            .environment(\.openClawChatDraftIdentity, AnyView(identity))
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: chat)
        window.isHidden = false
        defer { model.detachTransport() }
        await self.fulfillment(of: [arrived], timeout: 2)
        model.reportChatLoadFailure(GatewayResponseError(
            method: "chat.history", code: "UNAVAILABLE", message: "Rejected", details: nil))
        await self.fulfillment(of: [left], timeout: 2)
        model.errorText = nil
        await self.fulfillment(of: [returned], timeout: 2)
        tearingDown = true
        window.isHidden = true
        window.rootViewController = nil
        await self.fulfillment(of: [removed], timeout: 2)
    }

    func testInterruptedHistoryUsesDisconnectNoticeButServerFailureDoesNot() {
        let model = OpenClawChatViewModel(
            sessionKey: "draft", transport: LocalFixtureChatTransport(fixture: .appleReviewDemo))
        defer { model.detachTransport() }
        for loss in [NSError(domain: NSPOSIXErrorDomain, code: Int(POSIXErrorCode.ECONNRESET.rawValue)),
                     URLError(.networkConnectionLost) as NSError]
        {
            model.reportChatLoadFailure(loss)
            XCTAssertTrue(chatErrorIsDisconnected(model.errorText ?? ""))
        }
        model.reportChatLoadFailure(GatewayResponseError(
            method: "chat.history", code: "INVALID_REQUEST", message: "Rejected", details: nil))
        XCTAssertEqual(model.errorText, "Couldn’t load this chat.")
    }
}
