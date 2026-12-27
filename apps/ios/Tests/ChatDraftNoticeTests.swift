import Observation
import OpenClawKit
import SwiftUI
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatDraftNoticeTests: XCTestCase {
    func testExpiredMessageShowsItsReasonUntilTheRestoredDraftIsSent() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let store = databases.store(gatewayID: "draft-notice")
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: LocalFixtureChatTransport(fixture: .appScreenshots),
            activeAgentId: "main",
            sessionRoutingContract: "per-sender|main|main",
            outbox: store)
        defer { model.detachTransport() }
        model.load()
        await model.bootstrapTask?.value
        await model.composerDraftSync.load?.value
        model.setComposerPresentationActive(true)

        let restored = self.expectation(description: "Expired draft restored")
        withObservationTracking {
            XCTAssertNil(model.composerNotice)
        } onChange: { restored.fulfill() }
        let queued = await store.enqueueCommand(OpenClawChatOutboxCommand(
            id: "stale",
            sessionKey: "main",
            routingContract: OpenClawChatOutboxCommand.legacyUnboundRoutingContract,
            text: "Review the outline",
            thinking: "off",
            createdAt: Date().timeIntervalSince1970 - OpenClawChatSQLiteTranscriptCache.outboxCommandMaxAge - 60,
            status: .queued,
            retryCount: 0,
            lastError: nil))
        XCTAssertTrue(queued)
        await model.restoreOutboxMessages(session: model.currentSessionSnapshot())?.value
        await model.refreshHistoryAfterRun(historyRequest: model.beginHistoryRequest())
        await model.restoreOutboxMessages(session: model.currentSessionSnapshot())?.value
        await self.fulfillment(of: [restored], timeout: 5)

        XCTAssertEqual(model.input, "Review the outline")
        XCTAssertEqual(model.composerNotice, "Not sent · Queued for more than 48 hours")
        XCTAssertNil(model.inlineComposerNotice)
        let status = try XCTUnwrap(model.composerStatuses.strip)
        XCTAssertEqual(status.id, OpenClawChatStatus.restoredDraftID)
        XCTAssertEqual(status.text, model.composerNotice)
        XCTAssertFalse(status.isWide)
        model.statusStrip.post(.init(id: "connection", priority: 90, text: "Offline", tone: .error))
        XCTAssertEqual(model.composerStatuses.strip?.id, "connection")
        XCTAssertEqual(model.composerStatuses.pill, status)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let previous = scene.windows.first(where: \.isKeyWindow)
        let panels = ChatComposerPanelController()
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: OpenClawChatView(
            viewModel: model, loadsOnAppear: false, composerChrome: .clean)
            .environment(\.openClawChatComposerPanels, panels))
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKeyAndVisible()
        }
        window.layoutIfNeeded()
        let editor = try XCTUnwrap(panels.editor)
        XCTAssertFalse(editor.isFirstResponder)
        editor.selectedRange = NSRange(location: 2, length: 0)
        panels.focusRestoredDraft()
        XCTAssertTrue(editor.isFirstResponder)
        XCTAssertEqual(editor.selectedRange, NSRange(location: "Review the outline".utf16.count, length: 0))
        XCTAssertEqual(model.input, "Review the outline")
        XCTAssertEqual(model.composerStatuses.pill, status)
        let sessions = model.sessions
        model.sessions = [.init(key: model.sessionKey, archived: true)]
        XCTAssertEqual(model.composerStatuses.strip?.id, "connection")
        XCTAssertNil(model.composerStatuses.pill)
        model.sessions = sessions
        XCTAssertEqual(model.composerStatuses.pill, status)
        model.statusStrip.clear("connection")
        XCTAssertEqual(model.composerStatuses.strip, status)
        XCTAssertNil(model.composerStatuses.pill)

        let send = try XCTUnwrap(model.send())
        XCTAssertNil(model.composerStatuses.strip)
        await send.value

        model.restoreEditorAttachments(nil, incomplete: true)
        XCTAssertNil(model.composerStatuses.strip)
        model.statusStrip.post(.init(id: "connection", priority: 90, text: "Offline", tone: .error))
        XCTAssertEqual(model.composerStatuses.strip?.id, "connection")
        XCTAssertEqual(
            model.inlineComposerNotice,
            "An attachment could not be loaded. Review the message and reattach the file before sending.")
    }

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
        for loss in [
            NSError(domain: NSPOSIXErrorDomain, code: Int(POSIXErrorCode.ECONNRESET.rawValue)),
            URLError(.networkConnectionLost) as NSError,
        ] {
            model.reportChatLoadFailure(loss)
            XCTAssertTrue(chatErrorIsDisconnected(model.errorText ?? ""))
        }
        model.reportChatLoadFailure(GatewayResponseError(
            method: "chat.history", code: "INVALID_REQUEST", message: "Rejected", details: nil))
        XCTAssertEqual(model.errorText, "Couldn’t load this chat.")
    }
}
