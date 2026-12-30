import Observation
import SwiftUI
import Testing
import UIKit
@testable import OpenClaw
@testable import OpenClawChatUI

@Suite("iOS completed chat bubble render gate")
@MainActor
struct ChatMessageBubbleEquatableTests {
    @Test(.timeLimit(.minutes(1)))
    func `reply keeps its reading block across turns`() async throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appleReviewDemo))
        defer { model.detachTransport() }
        let question = OpenClawChatMessage(
            role: "user", content: [.init(type: "text", text: "How far?")], timestamp: 1, transcriptRunID: "route")
        var reply = Self.message(text: "Ten miles.")
        reply.transcriptRunID = "route"
        let next = OpenClawChatMessage(
            role: "user", content: [.init(type: "text", text: "And back?")], timestamp: 3, transcriptRunID: "next")
        model.replaceMessages([question, reply])
        let window = Self.host(OpenClawChatView(viewModel: model, loadsOnAppear: false, showsComposer: false)
            .transaction { $0.disablesAnimations = true })
        defer { window.isHidden = true }
        func markers(in view: UIView) -> [ChatReadingPosition.Marker] {
            if let marker = view as? ChatReadingPosition.Marker, marker.owner != nil { return [marker] }
            return view.subviews.flatMap { markers(in: $0) }
        }
        func answerBlock() -> ChatReadingPosition.Marker? {
            markers(in: window).first {
                if case .answerBlock("route", _)? = $0.key { return true }
                return false
            }
        }
        try await TestWait.state("answer on screen") { answerBlock() != nil }
        let original = try #require(answerBlock())
        let key = try #require(original.key)
        model.replaceMessages([question, reply, next])
        try await TestWait.state("next question on screen") {
            markers(in: window).contains { $0.key == .cell(.row(next.id)) }
        }
        #expect(answerBlock() === original)
        reply.content = [.init(type: "text", text: "Eleven miles.")]
        model.replaceMessages([question, reply, next])
        try await TestWait.state("edited reply on screen") { answerBlock()?.key.map { $0 != key } == true }
    }

    @Test func `identical render inputs compare equal`() {
        let message = Self.message(text: "A completed answer with **reasoning**.")

        #expect(Self.bubble(message: message) == Self.bubble(message: message))
    }

    @Test func `message and presentation changes invalidate the gate`() {
        let original = Self.message(text: "Original answer")
        let changed = Self.message(text: "Changed answer")
        let baseline = Self.bubble(message: original)

        #expect(baseline != Self.bubble(message: changed))
        #expect(baseline != Self.bubble(message: original, displayOptions: .assistantTrace))
        #expect(baseline != Self.bubble(message: original, contextWindowTokens: 200_000))
    }

    @Test func `same answer still updates sources, metadata, and live tools`() throws {
        let message = Self.message(text: "Unchanged answer")
        let baseline = Self.bubble(message: message)
        let source = try Self.source()
        let tool = OpenClawChatPendingToolCall(
            toolCallId: "call-1", name: "web_fetch", args: nil, startedAt: 1, isError: nil)

        #expect(baseline != Self.bubble(message: message) { $0.sourcePreviews = [source] })
        #expect(baseline != Self.bubble(message: message) {
            $0.metadata = ChatMessageMetadata(timestamp: 1, model: "model")
        })
        #expect(baseline != Self.bubble(message: message) { $0.liveToolCalls = [tool] })
    }

    @Test func `a user message redraws when its send state changes`() {
        let message = OpenClawChatMessage(
            role: "user",
            content: [OpenClawChatMessageContent(type: "text", text: "Two more from the trip.")],
            timestamp: 1)
        func bubble(_ phase: ChatUserSendPresentation.Phase?) -> ChatMessageBubble {
            Self.bubble(message: message) {
                $0.userBubbleAccessories = ChatUserBubbleAccessories(
                    confirmRewind: {},
                    menu: { _ in AnyView(EmptyView()) },
                    reactions: { AnyView(EmptyView()) },
                    send: phase.map { ChatUserSendPresentation(phase: $0) })
            }
        }

        #expect(bubble(.uploading) != bubble(nil))
        #expect(bubble(.sending) != bubble(.notSent))
        #expect(bubble(.queued) == bubble(.queued))
    }

    @Test func `Gateway state changes leave the row environment equal`() throws {
        // Rows take no Gateway state. ChatView hands leaves one value per owner, and the leaves read
        // health and the source context through it, so a health flip or a source refresh changes
        // neither a row's inputs nor the environment value the rows sit in.
        let gateway = GatewayStateFixture()
        let offline = gateway.resources
        gateway.ready = true
        gateway.faviconContext = try Self.faviconContext()

        #expect(offline == gateway.resources)
        #expect(offline.isResolverReady())
        #expect(offline.faviconContext() != nil)
        #expect(offline != GatewayStateFixture().resources)
    }

    @Test(.timeLimit(.minutes(1))) func `media rows start loading when the Gateway turns healthy`() async {
        let gateway = GatewayStateFixture()
        let artifactId = "artifact_managed_image_11111111-1111-4111-8111-111111111111"
        let message = OpenClawChatMessage(
            role: "assistant",
            content: [OpenClawChatMessageContent(
                type: "image",
                text: nil,
                mimeType: "image/png",
                fileName: nil,
                artifactId: artifactId,
                url: "/api/chat/media/outgoing/main/11111111-1111-4111-8111-111111111111/full",
                alt: "Managed preview",
                playback: nil,
                content: nil)],
            timestamp: 1)
        let window = Self.host(Self.bubble(message: message)
            .environment(\.openClawChatGateway, gateway.resources))
        defer { window.isHidden = true }

        // No new row: the attachment observes readiness itself.
        gateway.ready = true
        var loads = gateway.loads.stream.makeAsyncIterator()
        #expect(await loads.next() == "media \(artifactId)")
    }

    @Test(.timeLimit(.minutes(1))) func `a gated row's favicons load when the source context arrives`() async throws {
        let gateway = GatewayStateFixture()
        let source = try Self.source()
        let bubble = Self.bubble(message: Self.message(text: "Answer citing a source.")) {
            $0.sourcePreviews = [source]
        }
        #expect(bubble.canUseIOSRenderGate)
        let window = Self.host(bubble.equatable()
            .environment(\.openClawChatGateway, gateway.resources))
        defer { window.isHidden = true }

        // The gated row stays put; its favicon leaf observes the context itself.
        gateway.faviconContext = try Self.faviconContext()
        var loads = gateway.loads.stream.makeAsyncIterator()
        #expect(await loads.next() == "favicon example.com")
    }

    @Test func `inline link favicons follow gateway context`() async throws {
        let gateway = GatewayStateFixture()
        let message = Self.message(text: """
        [First](https://example.com/one) and [second](https://example.com/two), \
        [GitHub](https://github.com/openclaw/openclaw), [session](https://gateway.example.com/chat/main).
        """)
        let window = Self.host(Self.bubble(message: message).equatable()
            .environment(\.openClawChatGateway, gateway.resources))
        defer { window.isHidden = true }
        await Task.yield()
        #expect(gateway.faviconHosts.isEmpty)
        gateway.faviconContext = try Self.faviconContext()
        for _ in 0..<50 where gateway.faviconHosts.isEmpty {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(gateway.faviconHosts == ["example.com"])
    }

    @Test func `render gate is limited to assistant bubbles without dynamic content`() {
        let assistant = Self.message(text: "Stable answer")
        let user = OpenClawChatMessage(
            role: "user",
            content: assistant.content,
            timestamp: 1)
        let audio = OpenClawChatMessage(
            role: "assistant",
            content: [OpenClawChatMessageContent(
                type: "audio",
                text: nil,
                mimeType: "audio/mpeg",
                fileName: "reply.mp3",
                content: nil)],
            timestamp: 1)

        #expect(Self.bubble(message: assistant).canUseIOSRenderGate)
        #expect(!Self.bubble(message: user).canUseIOSRenderGate)
        #expect(!Self.bubble(message: audio).canUseIOSRenderGate)
    }

    private static func message(text: String) -> OpenClawChatMessage {
        OpenClawChatMessage(
            role: "assistant",
            content: [OpenClawChatMessageContent(
                type: "text",
                text: text,
                mimeType: nil,
                fileName: nil,
                content: nil)],
            timestamp: 1)
    }

    private static func source() throws -> ChatSourcePreview {
        try ChatSourcePreview(
            url: #require(URL(string: "https://example.com")),
            title: "Example",
            domain: "example.com",
            excerpt: nil,
            excerptKind: nil)
    }

    private static func faviconContext() throws -> OpenClawChatSourceContext {
        try OpenClawChatSourceContext(
            gatewayURL: #require(URL(string: "https://gateway.example.com")),
            basePath: "",
            automaticallyFetchFavicons: true)
    }

    private static func host(_ view: some View) -> UIWindow {
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 600))
        window.rootViewController = UIHostingController(rootView: view)
        window.makeKeyAndVisible()
        window.rootViewController?.view.layoutIfNeeded()
        return window
    }

    private static func bubble(
        message: OpenClawChatMessage,
        displayOptions: OpenClawChatDisplayOptions = [],
        contextWindowTokens: Int? = nil,
        configure: (inout ChatMessageBubble) -> Void = { _ in }) -> ChatMessageBubble
    {
        var bubble = ChatMessageBubble(
            message: message,
            style: .standard,
            markdownVariant: .standard,
            displayOptions: displayOptions,
            showsAssistantAvatar: false,
            contextWindowTokens: contextWindowTokens,
            userMessageExpanded: false,
            onToggleUserMessageExpanded: {},
            inlineWidgetScope: ChatInlineWidgetScope(
                modelID: ObjectIdentifier(Self.self),
                sessionTarget: OpenClawChatSessionTarget(sessionKey: "main", agentID: nil),
                sessionGeneration: 0),
            mediaPlaybackAllowed: { true })
        configure(&bubble)
        return bubble
    }
}

/// Stands in for the view model behind ChatView's Gateway resources: observable health and source
/// context, and loaders that report each request.
@MainActor
@Observable
private final class GatewayStateFixture {
    var ready = false
    var faviconContext: OpenClawChatSourceContext?
    var faviconHosts: [String] = []
    let loads = AsyncStream<String>.makeStream()

    var resources: ChatGatewayResources {
        let loads = self.loads.continuation
        return ChatGatewayResources(
            owner: ObjectIdentifier(self),
            isResolverReady: { self.ready },
            faviconContext: { self.faviconContext },
            loadFavicon: { host in
                self.faviconHosts.append(host)
                loads.yield("favicon \(host)")
                return nil
            },
            resolveWidgetResource: { _, _ in nil },
            loadMedia: { artifactId, _, _ in
                loads.yield("media \(artifactId)")
                return nil
            })
    }
}
