import SwiftUI
import Testing
import UIKit
import WebKit
@testable import OpenClawChatUI

@MainActor
@Suite(.serialized, .timeLimit(.minutes(1)))
struct ChatWidgetScreenRegistryTests {
    @Test func `recycled row reattaches provisional page but reloads presented document`() async throws {
        let rows = [WidgetScreen.widget()] + (0..<60).map {
            OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "Step \($0)")], timestamp: nil)
        }
        let screen = try await WidgetScreen(rows: rows)
        defer { screen.close() }
        try await TestWait.state("transcript longer than three viewports") {
            guard let list = screen.list else { return false }
            return list.bounds.height > 0 && list.contentSize.height > 3 * list.bounds.height
        }
        let list = try #require(screen.list)
        func scrollToWidget() {
            list.setContentOffset(CGPoint(x: 0, y: -list.adjustedContentInset.top), animated: false)
            list.layoutIfNeeded()
        }
        func scrollAway() async {
            // Give the list a second viewport of new rows to actually reuse offscreen cells.
            let end = list.contentSize.height - list.bounds.height + list.adjustedContentInset.bottom
            for offset in [end / 2, end] {
                list.setContentOffset(CGPoint(x: 0, y: offset), animated: false)
                list.layoutIfNeeded()
                await Task.yield()
            }
        }

        scrollToWidget()
        let original = try await screen.mountedPage()
        try await screen.waitForRequest(1)
        await scrollAway()
        try await screen.waitForDismantle(original)
        try #require(original.view != nil, "The detached provisional page must still be owned by this chat")
        scrollToWidget()
        let reattached = try await screen.mountedPage()
        try #require(reattached.view === original.view)
        screen.responses.open()
        try await reattached.waitForDocument()
        #expect(screen.documentResponses == 1)

        await scrollAway()
        try await TestWait.state("presented document released offscreen") { original.view == nil }
        scrollToWidget()
        let fresh = try await screen.mountedPage()
        try await fresh.waitForDocument()
        #expect(screen.documentResponses == 2)
    }

    @Test func `third provisional row evicts oldest and leaving chat releases remaining pages`() async throws {
        let screen = try await WidgetScreen()
        defer { screen.close() }
        // Same URL, sandbox, viewId and ordinal; only the message presentation identities differ.
        var pages: [WeakWidgetPage] = []
        for n in 1...3 {
            screen.model.replaceMessages([WidgetScreen.widget()])
            let page = try await screen.mountedPage()
            try await screen.waitForRequest(n)
            screen.model.replaceMessages([screen.placeholder])
            try await screen.waitForDismantle(page)
            try #require(page.view != nil, "The latest provisional page was not retained")
            pages.append(page)
        }
        try await TestWait.state("oldest of three provisional pages released") { pages[0].view == nil }
        try #require(pages[1].view != nil && pages[2].view != nil)
        // Push, don't destroy the hosting controller, model, window or WebKit process.
        screen.navigation.pushViewController(UIViewController(), animated: false)
        try await TestWait.state("hidden chat released both retained pages") { pages.allSatisfy { $0.view == nil } }
        #expect(screen.navigation.viewControllers.first === screen.host)
    }

    @Test func `replacing model cannot reattach another tenant page with identical row and URL`() async throws {
        let message = WidgetScreen.widget()
        let screen = try await WidgetScreen(rows: [message])
        defer { screen.close() }
        let old = try await screen.mountedPage()
        try await screen.waitForRequest(1)
        screen.model.replaceMessages([screen.placeholder])
        try await screen.waitForDismantle(old)
        try #require(old.view != nil)

        let other = OpenClawChatViewModel(sessionKey: screen.model.sessionKey, transport: screen.transport)
        defer { other.detachTransport() }
        await other.pollHealthIfNeeded(force: true)
        other.replaceMessages([message])
        screen.host.rootView = OpenClawChatView(viewModel: other, loadsOnAppear: false, showsComposer: false)
        let replacement = try await screen.mountedPage(in: other)
        try #require(replacement.view !== old.view)
        try await screen.waitForRequest(2)
        try await TestWait.state("previous model's detached page released") { old.view == nil }
        screen.responses.open()
        try await replacement.waitForDocument()
    }
}

@MainActor
private final class WeakWidgetPage {
    weak var view: WKWebView?

    init(_ view: WKWebView) {
        self.view = view
    }

    func waitForDocument() async throws {
        try await TestWait.state("fixture document committed and loaded") {
            self.view?.title == "Widget fixture" && self.view?.isLoading == false
        }
    }
}

@MainActor
private final class WidgetScreen {
    let placeholder = OpenClawChatMessage(
        role: "user",
        content: [.init(type: "text", text: "Next row")],
        timestamp: nil)
    let transport: WidgetFixtureTransport
    let model: OpenClawChatViewModel
    let host: UIHostingController<OpenClawChatView>
    let navigation: UINavigationController
    let responses = AsyncTestGate()
    private let server: DashboardHTTPFixture
    private let window: UIWindow
    private final class Requests {
        var resolutions = 0
        var arrivals = 0
        var documentResponses = 0
    }

    private let requests = Requests()
    var documentResponses: Int {
        self.requests.documentResponses
    }

    init(rows: [OpenClawChatMessage] = []) async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let gate = self.responses, requests = self.requests
        self.server = try await DashboardHTTPFixture.start(
            html: "<!doctype html><title>Widget fixture</title><main>Widget</main>",
            beforeResponse: {
                requests.arrivals += 1
                await gate.wait()
            }, requestHandler: { request in
                if request.hasPrefix("GET /widget.html ") { requests.documentResponses += 1 }
                return nil
            })
        self.transport = WidgetFixtureTransport(url: self.server.url("/widget.html")) { requests.resolutions += 1 }
        self.model = OpenClawChatViewModel(sessionKey: "main", transport: self.transport)
        await self.model.pollHealthIfNeeded(force: true)
        self.model.replaceMessages(rows.isEmpty ? [self.placeholder] : rows)
        self.host = UIHostingController(rootView: OpenClawChatView(
            viewModel: self.model, loadsOnAppear: false, showsComposer: false))
        self.navigation = UINavigationController(rootViewController: self.host)
        self.window = UIWindow(windowScene: scene)
        self.window.frame = CGRect(x: 0, y: 0, width: 390, height: 680)
        self.window.rootViewController = self.navigation
        self.window.isHidden = false
        self.window.layoutIfNeeded()
    }

    func close() {
        self.window.isHidden = true
        self.window.rootViewController = nil
        self.model.detachTransport()
        self.server.stop()
        self.responses.open()
    }

    static func widget() -> OpenClawChatMessage {
        let canvas = OpenClawChatCanvasPreview(
            kind: "canvas",
            surface: "assistant_message",
            render: "url",
            title: "Widget",
            preferredHeight: 160,
            url: "/__openclaw__/canvas/documents/fixture/index.html",
            viewId: "widget",
            sandbox: "scripts")
        // Like C-500: the text makes the assistant row visible before its canvas is rendered.
        return OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "H3 widget message"), .init(type: "canvas", preview: canvas)],
            timestamp: nil)
    }

    var list: UICollectionView? {
        Self.find(UICollectionView.self, in: self.host.view)
    }

    private var visiblePage: WKWebView? {
        self.list?.visibleCells.lazy.compactMap { Self.find(WKWebView.self, in: $0) }.first
    }

    private static func find<T: UIView>(_ type: T.Type, in view: UIView) -> T? {
        if let result = view as? T { return result }
        return view.subviews.lazy.compactMap { Self.find(type, in: $0) }.first
    }

    func mountedPage(in replacement: OpenClawChatViewModel? = nil) async throws -> WeakWidgetPage {
        let model = replacement ?? self.model
        let rows = ChatTranscriptPresentation.Inputs(
            model.transcriptMessages,
            model: model,
            displayOptions: [],
            searchActive: false,
            collapsesWork: true,
            streamingTextRunID: nil).project().rows
        let hasWidget = rows.contains { row in
            guard case let .message(message) = row else { return false }
            return message.content.contains { $0.type == "canvas" && $0.preview?.inlineWidgetPath != nil }
        }
        try #require(
            model.healthOK && hasWidget,
            "Before mount: healthy=\(model.healthOK) rows=\(rows.count) projectedWidget=\(hasWidget)")
        do {
            try await TestWait.state("widget mounted in visible transcript cell") { self.visiblePage != nil }
        } catch {
            let cells = self.list?.indexPathsForVisibleItems.map(\.item).sorted()
            Issue.record("""
            Mount: attached=\(self.host.view.window === self.window) cells=\(String(describing: cells)) \
            resolutions=\(self.requests.resolutions) arrivals=\(self.requests.arrivals)
            """)
            throw error
        }
        return try WeakWidgetPage(#require(self.visiblePage))
    }

    func waitForRequest(_ count: Int) async throws {
        try await TestWait.state("initial HTTP request \(count) reached the closed response gate") {
            self.requests.arrivals >= count
        }
    }

    func waitForDismantle(_ page: WeakWidgetPage) async throws {
        try await TestWait.state("visible cell removed and provisional browser dismantled") {
            self.visiblePage == nil && page.view?.superview == nil
        }
    }
}

/// All chat behavior is the test target's existing fake; only the canvas resolver gets a loopback document.
private struct WidgetFixtureTransport: OpenClawChatTransport {
    let url: URL
    let didResolve: @MainActor @Sendable () -> Void
    let base = ToolResultIngestionTransport()

    func resolveInlineWidgetURL(path _: String, replacing failed: URL?) async -> URL? {
        await self.didResolve()
        return failed == nil ? self.url : nil
    }

    func requestHealth(timeoutMs: Int) async throws -> Bool {
        try await self.base.requestHealth(timeoutMs: timeoutMs)
    }

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        self.base.events()
    }

    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        try await self.base.requestHistory(sessionKey: sessionKey)
    }

    func sendMessage(
        sessionKey: String,
        message: String,
        thinking: String,
        idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        try await self.base.sendMessage(
            sessionKey: sessionKey,
            message: message,
            thinking: thinking,
            idempotencyKey: idempotencyKey,
            attachments: attachments)
    }
}
