import Observation
import SwiftUI
import Testing
import UIKit
@testable import OpenClawChatUI

@Suite(.serialized, .testWaitLimit)
struct ChatInlineMessageReaderTests {
    @MainActor
    @Observable
    final class Connection {
        var ready = false
        var shown = ""
        @ObservationIgnored var requests = 0

        var resources: ChatGatewayResources {
            ChatGatewayResources(
                owner: ObjectIdentifier(self),
                isResolverReady: { self.ready },
                faviconContext: { nil },
                loadFavicon: { _ in nil },
                resolveWidgetResource: { _, _ in nil },
                loadMedia: { _, _, _ in nil },
                loadImageThumbnail: { _ in nil })
        }

        func read() throws -> OpenClawChatMessage {
            self.requests += 1
            guard self.ready else { throw URLError(.notConnectedToInternet) }
            return OpenClawChatMessage(
                role: "assistant",
                content: [.init(type: "text", text: "Opening lines and the rest")],
                timestamp: 1,
                transcriptMessageID: "m1")
        }
    }

    private struct Transport: OpenClawChatTransport {
        let connection: Connection

        func requestFullMessage(sessionKey _: String, messageID _: String) async throws -> OpenClawChatMessage? {
            try await self.connection.read()
        }

        func requestHistory(sessionKey _: String) async throws -> OpenClawChatHistoryPayload {
            throw URLError(.notConnectedToInternet)
        }

        func sendMessage(
            sessionKey _: String,
            message _: String,
            thinking _: String,
            idempotencyKey _: String,
            attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
        {
            throw URLError(.notConnectedToInternet)
        }

        func requestHealth(timeoutMs _: Int) async throws -> Bool {
            false
        }

        func events() -> AsyncStream<OpenClawChatTransportEvent> {
            AsyncStream { $0.finish() }
        }
    }

    @Test @MainActor func `a long reply restored before connecting expands once connected`() async throws {
        let connection = Connection()
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport(connection: connection))
        defer { model.detachTransport() }
        let preview = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "Opening lines\n...(truncated)...")],
            timestamp: 1,
            transcriptMessageID: "m1",
            isTruncated: true)
        try #require(preview.inlinePreviewID == "m1")
        let reader = ChatInlineMessageReader(
            preview: preview,
            request: ChatFullMessageReaderRequest(viewModel: model, messageID: "m1"))
        { message in
            Text(verbatim: message.rawText).onChange(of: message.rawText, initial: true) { connection.shown = $1 }
        }
        .environment(\.openClawChatGateway, connection.resources)
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: reader)
        window.isHidden = false
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }

        while connection.requests == 0 {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(connection.shown == "Opening lines")
        connection.ready = true
        while connection.shown != "Opening lines and the rest" {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(connection.requests == 2)
    }
}
