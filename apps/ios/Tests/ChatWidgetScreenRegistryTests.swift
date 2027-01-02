import Observation
import SwiftUI
import Testing
import UIKit
import WebKit
@testable import OpenClawChatUI

@MainActor
@Suite(.serialized, .timeLimit(.minutes(1)))
struct ChatWidgetScreenRegistryTests {
    @Test func `recycled row reattaches provisional page but reloads presented document`() async throws {
        let screen = try await WidgetScreen()
        defer { screen.close() }
        let row = UUID()
        let registry = try await screen.activeRegistry()
        func move(_ distance: CGFloat) {
            registry.readerMoved(to: ChatWidgetReaderPosition(distanceFromEnd: distance, viewportHeight: 600))
        }

        move(0)
        let original = try await screen.mount(row)
        try await screen.waitForRequest(1)
        try await screen.unmount(original)
        move(3000)
        try #require(original.view != nil, "Moving away must not cancel an in-flight document")
        move(0)
        let reattached = try await screen.mount(row)
        try #require(reattached.view === original.view)
        screen.responses.open()
        try await reattached.waitForDocument()
        #expect(screen.documentResponses == 1)

        try await screen.unmount(reattached)
        move(600)
        let nearby = try await screen.mount(row)
        try #require(nearby.view === original.view, "A nearby return keeps the presented document")
        try await screen.unmount(nearby)
        move(3000)
        try await TestWait.state("distant presented page released") { original.view == nil }
        move(0)
        let fresh = try await screen.mount(row)
        try await fresh.waitForDocument()
        #expect(screen.documentResponses == 2)
    }

    @Test func `detached page that commits after a distant scroll is released without another scroll`() async throws {
        let screen = try await WidgetScreen()
        defer { screen.close() }
        let registry = try await screen.activeRegistry()
        registry.readerMoved(to: ChatWidgetReaderPosition(distanceFromEnd: 0, viewportHeight: 600))
        let page = try await screen.mount(UUID())
        try await screen.waitForRequest(1)
        try await screen.unmount(page)
        registry.readerMoved(to: ChatWidgetReaderPosition(distanceFromEnd: 3000, viewportHeight: 600))
        try #require(page.view != nil, "The distant provisional page still owns its in-flight request")

        screen.responses.open()
        try await TestWait.state("distant response delivered while the reader stayed still") {
            screen.documentResponses == 1 && (page.view == nil || page.view?.title == "Widget fixture")
        }
        try await TestWait.state("detached document retired on commit without another scroll") { page.view == nil }
    }

    @Test func `third provisional row evicts oldest and leaving chat releases remaining pages`() async throws {
        let screen = try await WidgetScreen()
        defer { screen.close() }
        var pages: [WeakWidgetPage] = []
        for n in 1...3 {
            // Only the row changes; URL, view ID and ordinal are identical.
            let page = try await screen.mount(UUID())
            try await screen.waitForRequest(n)
            try await screen.unmount(page)
            try #require(page.view != nil, "The latest provisional page must survive its row")
            pages.append(page)
        }
        try await TestWait.state("oldest provisional page released") { pages[0].view == nil }
        try #require(pages[1].view != nil && pages[2].view != nil)

        // Keep the owner and model alive; only the real chat screen disappears.
        screen.navigation.pushViewController(UIViewController(), animated: false)
        try await TestWait.state("hidden chat released both retained pages") { pages.allSatisfy { $0.view == nil } }
        #expect(screen.navigation.viewControllers.first === screen.host)
    }

    enum CloseMoment: CaseIterable {
        case rowReturned, rowAway, chatCovered
    }

    @Test(arguments: CloseMoment.allCases)
    func `opened page outlives its row and comes back live on close`(moment: CloseMoment) async throws {
        let screen = try await WidgetScreen()
        defer { screen.close() }
        let row = UUID()
        let registry = try await screen.activeRegistry()
        registry.readerMoved(to: ChatWidgetReaderPosition(distanceFromEnd: 0, viewportHeight: 600))
        screen.responses.open()
        let page = try await screen.mount(row)
        try await page.waitForDocument()

        let entry = try #require(registry.entries.first)
        screen.stage.present(ChatArtifact(title: "Widget", content: .widget(entry)))
        try await TestWait.state("page moved out of its row") { page.view?.superview !== entry.inlineHost }
        screen.removeRow()
        registry.readerMoved(to: ChatWidgetReaderPosition(distanceFromEnd: 3000, viewportHeight: 600))
        try await TestWait.state("row left the chat") { entry.inlineHost == nil }
        try #require(page.view != nil, "Scrolling its row away must not unload an open page")
        if moment == .rowAway { screen.stage.close() }
        if moment == .chatCovered {
            screen.navigation.pushViewController(UIViewController(), animated: false)
            try await TestWait.state("covered chat dropped its scope") { registry.scope == nil }
            screen.stage.close()
            screen.navigation.popViewController(animated: false)
            _ = try await screen.activeRegistry()
        }

        registry.readerMoved(to: ChatWidgetReaderPosition(distanceFromEnd: 0, viewportHeight: 600))
        try await screen.mount(row)
        try await TestWait.state("row mounted again") { entry.inlineHost != nil }
        screen.stage.close()
        #expect(page.view?.superview === entry.inlineHost)
        #expect(screen.documentResponses == 1)
    }

    @Test func `an open page that fails after its row returns lets that row recover`() async throws {
        let screen = try await WidgetScreen()
        defer { screen.close() }
        let row = UUID()
        let registry = try await screen.activeRegistry()
        screen.responses.open()
        let page = try await screen.mount(row)
        try await page.waitForDocument()
        let entry = try #require(registry.entries.first)
        screen.stage.present(ChatArtifact(title: "Widget", content: .widget(entry)))
        screen.removeRow()
        try await TestWait.state("row left the chat") { entry.inlineHost == nil }
        try await screen.mount(row)
        try await TestWait.state("row mounted again") { entry.inlineHost != nil }

        entry.delegate.webView(
            entry.webView, didFailProvisionalNavigation: nil, withError: URLError(.cannotConnectToHost))
        #expect(!screen.stage.isPresented)
        try await TestWait.state("row replaced the failed page") { entry.inlineHost == nil }
    }

    @Test func `open page closes when its row may no longer run scripts`() async throws {
        let screen = try await WidgetScreen()
        defer { screen.close() }
        let registry = try await screen.activeRegistry()
        screen.responses.open()
        let page = try await screen.mount(UUID())
        try await page.waitForDocument()
        try screen.stage.present(ChatArtifact(title: "Widget", content: .widget(#require(registry.entries.first))))
        try await TestWait.state("page opened beside the chat") { registry.entries.first?.isStaged == true }

        screen.setSandbox(nil)
        try await TestWait.state("open page closed") { !screen.stage.isPresented }
        #expect(registry.entries.map(\.allowsScripts) == [false])
    }

    @Test func `closing an open page keeps the browser bound`() async throws {
        let screen = try await WidgetScreen()
        defer { screen.close() }
        let registry = try await screen.activeRegistry()
        try await screen.mount(UUID())
        try await screen.waitForRequest(1)
        let opened = try #require(registry.entries.first)
        screen.stage.present(ChatArtifact(title: "Widget", content: .widget(opened)))
        for n in 2...3 {
            try await screen.mount(UUID())
            try await screen.waitForRequest(n)
        }
        try #require(registry.entries.count == 3)

        screen.stage.close()
        #expect(registry.entries.count == 2)
        #expect(registry.entries.contains { $0 === opened })
    }

    @Test(arguments: [false, true])
    func `opening a row the registry already let go keeps its page through a remount`(
        leavesChat: Bool) async throws
    {
        let screen = try await WidgetScreen()
        defer { screen.close() }
        let registry = try await screen.activeRegistry()
        var pages: [ChatInlineWidgetPage] = []
        for n in 1...3 {
            try await screen.mount(UUID(), keepingOthers: true)
            try await screen.waitForRequest(n)
            try pages.append(#require(registry.entries.last))
        }
        try #require(!registry.entries.contains { $0 === pages[0] })

        screen.stage.present(ChatArtifact(title: "Widget", content: .widget(pages[0])))
        screen.removeRow()
        try await TestWait.state("row left the chat") { pages[0].inlineHost == nil }
        if leavesChat {
            screen.navigation.pushViewController(UIViewController(), animated: false)
            try await TestWait.state("hidden chat dropped its scope") { registry.scope == nil }
            screen.navigation.popViewController(animated: false)
            _ = try await screen.activeRegistry()
        }
        try await screen.mount(pages[0].id.row)
        try await TestWait.state("row mounted again") { pages[0].inlineHost != nil }
        screen.stage.close()
        #expect(pages[0].webView.superview === pages[0].inlineHost)
        #expect(screen.requestCount == 3)
    }

    @Test func `switching chats closes a reader even without browser access`() async throws {
        let screen = try await WidgetScreen()
        defer { screen.close() }
        screen.host.rootView.browserUnavailableReason = "Unavailable"
        let reader = ChatBlockReader()
        reader.open(
            ChatCodeBlock(language: "json", code: "{}", isComplete: true),
            from: .init(reply: .init(run: "run"), index: 0),
            isShort: false)
        screen.stage.present(ChatArtifact(title: nil, content: .reader(reader)))

        let other = OpenClawChatViewModel(sessionKey: "other", transport: screen.transport)
        defer { other.detachTransport() }
        screen.host.rootView.model = other
        try await TestWait.state("previous chat's reader closed") { !screen.stage.isPresented }
    }

    @Test func `replacing model cannot reattach another tenant page with identical row and URL`() async throws {
        let screen = try await WidgetScreen()
        defer { screen.close() }
        let row = UUID()
        let old = try await screen.mount(row)
        try await screen.waitForRequest(1)
        try await screen.unmount(old)
        try #require(old.view != nil)

        let other = OpenClawChatViewModel(sessionKey: screen.model.sessionKey, transport: screen.transport)
        defer { other.detachTransport() }
        await other.pollHealthIfNeeded(force: true)
        screen.host.rootView.model = other
        // The model change alone must retire the old page, before mounting a row could evict it.
        try await TestWait.state("previous model's detached page released") { old.view == nil }
        let replacement = try await screen.mount(row)
        try await screen.waitForRequest(2)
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

@Observable @MainActor
private final class WidgetSlot {
    var ids: [ChatInlineWidgetID] = []
    var sandbox: String? = "scripts"
    @ObservationIgnored weak var registry: ChatInlineWidgetPageRegistry?
}

/// The chat owns its registry, Gateway environment and visibility lifecycle. Place the widget in
/// its fixed header so the test, not List's reuse pool or live-edge anchor, chooses when to dismantle it.
private struct FixtureChat: View {
    var model: OpenClawChatViewModel
    let slot: WidgetSlot
    let stage: OpenClawChatArtifactStage
    var browserUnavailableReason: String?

    var body: some View {
        OpenClawChatView(viewModel: self.model, loadsOnAppear: false, showsComposer: false)
            .environment(\.openClawChatFloatingHeader, AnyView(WidgetHeader(slot: self.slot)))
            .environment(\.openClawChatArtifactStage, self.stage)
            .environment(\.openClawEmbeddedBrowserUnavailableReason, self.browserUnavailableReason)
            .overlay {
                if self.stage.isPresented { OpenClawChatArtifactView(stage: self.stage, placement: .beside) }
            }
    }
}

private struct WidgetHeader: View {
    @Environment(\.chatWidgetPages) private var registry
    let slot: WidgetSlot

    private var preview: OpenClawChatCanvasPreview {
        OpenClawChatCanvasPreview(
            kind: "canvas",
            surface: "assistant_message",
            render: "url",
            title: "Widget",
            preferredHeight: 160,
            url: "/__openclaw__/canvas/documents/fixture/index.html",
            viewId: "widget",
            sandbox: self.slot.sandbox)
    }

    var body: some View {
        ZStack {
            Color.clear
            ForEach(self.slot.ids, id: \.self) { id in
                ChatInlineWidgetView(preview: self.preview, widgetID: id).id(id)
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: 190)
        .onAppear { self.slot.registry = self.registry }
    }
}

@MainActor
private final class WidgetScreen {
    let transport: WidgetFixtureTransport
    let model: OpenClawChatViewModel
    let host: UIHostingController<FixtureChat>
    let navigation: UINavigationController
    let responses = AsyncTestGate()
    let stage = OpenClawChatArtifactStage()
    private let slot = WidgetSlot()
    private let server: DashboardHTTPFixture
    private let window: UIWindow
    private final class Requests {
        var arrivals = 0
        var documentResponses = 0
    }

    private let requests = Requests()
    var requestCount: Int {
        self.requests.arrivals
    }

    var documentResponses: Int {
        self.requests.documentResponses
    }

    init() async throws {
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
        self.transport = WidgetFixtureTransport(url: self.server.url("/widget.html"))
        self.model = OpenClawChatViewModel(sessionKey: "main", transport: self.transport)
        await self.model.pollHealthIfNeeded(force: true)
        self.host = UIHostingController(rootView: FixtureChat(
            model: self.model,
            slot: self.slot,
            stage: self.stage))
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

    func activeRegistry() async throws -> ChatInlineWidgetPageRegistry {
        let model = self.host.rootView.model
        let scope = ChatInlineWidgetScope(
            modelID: ObjectIdentifier(model),
            sessionTarget: model.currentSessionTarget,
            sessionGeneration: model.sessionGeneration)
        try await TestWait.state("chat installed its on-screen model scope") { self.slot.registry?.scope == scope }
        return try #require(self.slot.registry)
    }

    @discardableResult
    func mount(_ row: UUID, keepingOthers: Bool = false) async throws -> WeakWidgetPage {
        let registry = try await self.activeRegistry()
        let scope = try #require(registry.scope)
        let id = ChatInlineWidgetID(scope: scope, row: row, index: 0, viewID: "widget")
        self.slot.ids = keepingOthers ? self.slot.ids + [id] : [id]
        try await TestWait.state("widget mounted in chat") { Self.page(in: self.host.view) != nil }
        return try WeakWidgetPage(#require(Self.page(in: self.host.view)))
    }

    private static func page(in view: UIView) -> WKWebView? {
        if let page = view as? WKWebView { return page }
        return view.subviews.lazy.compactMap { Self.page(in: $0) }.first
    }

    func setSandbox(_ sandbox: String?) {
        self.slot.sandbox = sandbox
    }

    func removeRow() {
        self.slot.ids = []
    }

    func unmount(_ page: WeakWidgetPage) async throws {
        self.removeRow()
        try await TestWait.state("removed widget's representable dismantled") { page.view?.superview == nil }
    }

    func waitForRequest(_ count: Int) async throws {
        try await TestWait.state("HTTP request \(count) reached the response gate") { self.requests.arrivals >= count }
    }
}

/// All chat behavior is the test target's existing fake; only the canvas resolver gets a loopback document.
private struct WidgetFixtureTransport: OpenClawChatTransport {
    let url: URL
    let base = ToolResultIngestionTransport()

    func resolveInlineWidgetURL(path _: String, replacing failed: URL?) async -> URL? {
        failed == nil ? self.url : nil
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
