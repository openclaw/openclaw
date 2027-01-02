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
        var shown = "" {
            didSet { self.history.append(self.shown) }
        }

        @ObservationIgnored var history: [String] = []
        @ObservationIgnored var incomplete: [Bool] = []
        @ObservationIgnored var requests = 0
        @ObservationIgnored var text = "Opening lines and the rest"
        @ObservationIgnored var onRead: (@MainActor () -> Void)?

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
            self.onRead?()
            guard self.ready else { throw URLError(.notConnectedToInternet) }
            return OpenClawChatMessage(
                role: "assistant",
                content: [.init(type: "text", text: self.text)],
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

    @Test(arguments: [
        ("Too large to show", "Opening lines", "Too large to show"),
        ("Opening lines\n...(truncated)...", "Opening lines\n...(truncated)...", "Opening lines"),
    ])
    @MainActor func `streamed text is unused when either copy is not the whole reply`(
        saved: String, streamed: String, shown: String) async throws
    {
        let connection = Connection()
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport(connection: connection))
        defer { model.detachTransport() }
        let preview = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: saved)],
            timestamp: 1,
            transcriptMessageID: "m1",
            isTruncated: true)
        let reader = ChatInlineMessageReader(
            preview: preview,
            request: ChatFullMessageReaderRequest(viewModel: model, messageID: "m1"),
            shownReply: OpenClawChatMessage(
                role: "assistant", content: [.init(type: "text", text: streamed)], timestamp: nil))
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
        #expect(connection.history == [shown])
    }

    @Test(arguments: [false, true])
    @MainActor func `a long reply keeps its text while the saved copy loads`(finalArrivesFirst: Bool) async throws {
        let connection = Connection()
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport(connection: connection))
        defer { model.detachTransport() }
        let preview = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "Opening lines\n...(truncated)...")],
            timestamp: 1,
            transcriptMessageID: "m1",
            transcriptRunID: "run",
            isTruncated: true,
            phase: "final_answer")
        if finalArrivesFirst {
            var complete = preview
            complete.content = [.init(type: "text", text: "Opening lines and the rest")]
            complete.isTruncated = false
            model.updateStreamingAssistantText("Opening lines and", runID: "run")
            model.replaceMessages([complete])
        } else {
            model.updateStreamingAssistantText("Opening lines and the rest", runID: "run")
        }
        model.replaceMessages([preview])
        model.updateStreamingAssistantText(nil)
        var other = preview
        other.id = UUID()
        #expect(model.shownReply(for: other) == nil)
        let reader = ChatInlineMessageReader(
            preview: preview,
            request: ChatFullMessageReaderRequest(viewModel: model, messageID: "m1"),
            shownReply: model.shownReply(for: preview))
        { message in
            Text(verbatim: message.rawText).onChange(of: message.rawText, initial: true) { connection.shown = $1 }
                .onChange(of: message.isTruncated, initial: true) { connection.incomplete.append($1) }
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
        connection.ready = true
        while connection.requests == 1 {
            try await Task.sleep(for: .milliseconds(10))
        }
        try await Task.sleep(for: .milliseconds(100))
        #expect(connection.history == ["Opening lines and the rest"])
        #expect(connection.incomplete == [true, false])
    }

    @Test @MainActor func `remounting a loaded long reply reuses the cached full message`() async throws {
        let connection = Connection()
        connection.ready = true
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport(connection: connection))
        defer { model.detachTransport() }
        let preview = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "Opening lines\n...(truncated)...")],
            timestamp: 1,
            transcriptMessageID: "m1",
            isTruncated: true)
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.isHidden = false
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }

        for _ in 0..<3 {
            let reader = ChatInlineMessageReader(
                preview: preview,
                request: ChatFullMessageReaderRequest(viewModel: model, messageID: "m1"))
            { message in
                Text(verbatim: message.rawText).onChange(of: message.rawText, initial: true) { connection.shown = $1 }
            }
            .environment(\.openClawChatGateway, connection.resources)
            window.rootViewController = UIHostingController(rootView: reader)
            window.layoutIfNeeded()
            while connection.shown != "Opening lines and the rest" {
                try await Task.sleep(for: .milliseconds(10))
            }
            window.rootViewController = nil
        }
        #expect(connection.requests == 1)
        #expect(connection.history.filter { $0 == "Opening lines" }.count == 1)

        // A revision change during load must prevent storing stale text under the new revision.
        model.fullMessageRevisions["m1"] = UUID()
        model.invalidateCachedFullMessage(for: "m1")
        connection.text = "Opening lines stale"
        connection.onRead = {
            if connection.requests == 2 {
                model.fullMessageRevisions["m1"] = UUID()
            }
        }
        func mount(expecting expected: String) async throws {
            let reader = ChatInlineMessageReader(
                preview: preview,
                request: ChatFullMessageReaderRequest(viewModel: model, messageID: "m1"))
            { message in
                Text(verbatim: message.rawText).onChange(of: message.rawText, initial: true) { connection.shown = $1 }
            }
            .environment(\.openClawChatGateway, connection.resources)
            window.rootViewController = UIHostingController(rootView: reader)
            window.layoutIfNeeded()
            while connection.shown != expected {
                try await Task.sleep(for: .milliseconds(10))
            }
            window.rootViewController = nil
        }
        let staleReader = ChatInlineMessageReader(
            preview: preview,
            request: ChatFullMessageReaderRequest(viewModel: model, messageID: "m1"))
        { message in
            Text(verbatim: message.rawText).onChange(of: message.rawText, initial: true) { connection.shown = $1 }
        }
        .environment(\.openClawChatGateway, connection.resources)
        window.rootViewController = UIHostingController(rootView: staleReader)
        window.layoutIfNeeded()
        while connection.requests < 2 {
            try await Task.sleep(for: .milliseconds(10))
        }
        try await Task.sleep(for: .milliseconds(50))
        #expect(connection.shown == "Opening lines")
        #expect(model.cachedFullMessage(for: "m1") == nil)
        window.rootViewController = nil
        connection.onRead = nil
        connection.text = "Opening lines edited"
        try await mount(expecting: "Opening lines edited")
        #expect(model.cachedFullMessage(for: "m1")?.rawText == "Opening lines edited")
        #expect(connection.requests == 3)
    }
}
