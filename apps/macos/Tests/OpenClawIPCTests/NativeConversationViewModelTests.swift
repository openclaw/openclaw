import AppKit
import Foundation
import OpenClawKit
import SwiftUI
import Testing
@testable import OpenClawChatUI

@Suite(.serialized, .testWaitLimit)
@MainActor
struct NativeConversationViewModelTests {
    @Test func `probing and web modes keep roster but never use native conversation owners`() async throws {
        let fixture = try Fixture()
        defer { fixture.close() }
        for mode in [OpenClawWebConversation.Mode.probing, .web] {
            fixture.model.setWebConversationMode(mode)
            fixture.model.load()
            await fixture.model.bootstrapTask?.value
            fixture.model.handleTransportEvent(.routeChanged)
            await fixture.model.bootstrapTask?.value
            fixture.model.handleTransportEvent(.sessionsChanged(.init(
                sessionKey: Fixture.session, agentId: "main", phase: "message")))
            fixture.model.input = "native draft must not dispatch"
            #expect(!fixture.model.canSend)
            fixture.model.send()
            #expect(!fixture.model.isSubmittingDraft)
        }
        #expect(await fixture.transport.rosterCount > 0)
        #expect(fixture.model.sessions.count == 1)
        #expect(await fixture.transport.historyCount == 0)
        #expect(await fixture.transport.subscriptionCount == 0)
        #expect(await fixture.transport.sendCount == 0)
        #expect(await fixture.transport.readAckCount == 0)
        #expect(fixture.model.messages.isEmpty)
    }

    @Test func `native navigation forwards once and web route changes update selection without echo`() throws {
        let fixture = try Fixture()
        defer { fixture.close() }
        var destinations: [NativeConversationContext] = []
        var sources: [OpenClawWebConversation.NavigationSource] = []
        fixture.owner.navigate = { context, source in
            destinations.append(context)
            sources.append(source)
        }
        let sidebar = NativeConversationContext(agentId: "main", sessionKey: "agent:main:sidebar")
        fixture.model.switchSession(to: sidebar.sessionKey)
        #expect(destinations == [sidebar])
        #expect(sources == [.user])
        let fork = NativeConversationContext(agentId: "main", sessionKey: "agent:main:fork")
        fixture.model.acceptWebRoute(fork)
        #expect(fixture.model.sessionKey == fork.sessionKey)
        #expect(destinations == [sidebar])
        let state = try JSONDecoder().decode(NativeConversationState.self, from: Data("""
        {"revision":2,"context":{"agentId":"main","sessionKey":"agent:main:fork"},
         "title":"Fork title","run":{"active":true},"connection":"connected"}
        """.utf8))
        fixture.model.acceptWebConversation(state)
        #expect(fixture.owner.state == state)
        #expect(destinations == [sidebar])
        fixture.model.syncSession(to: "agent:main:synchronized")
        #expect(sources == [.user, .synchronization])
    }

    @Test func `unsupported conversation fallback restores native history subscription and read ownership`() async throws {
        let fixture = try Fixture()
        defer { fixture.close() }
        fixture.model.load()
        await fixture.model.bootstrapTask?.value
        #expect(await fixture.transport.historyCount == 0)
        fixture.model.setWebConversationMode(.native)
        await fixture.model.bootstrapTask?.value
        #expect(!fixture.model.usesWebConversation)
        #expect(await fixture.transport.historyCount == 1)
        #expect(await fixture.transport.subscriptionCount > 0)
        #expect(await fixture.transport.readAckCount == 1)
        fixture.model.input = "native draft"
        #expect(fixture.model.canSend)
    }

    /// Rendered only in the disposable macOS runner, never on the operator desktop.
    @Test func `web detail shares the titlebar and native fallback restores its toolbar`() async throws {
        try await AppKitTestSupport.startApplication()
        let fixture = try Fixture()
        defer { fixture.close() }
        let detail = NSView()
        detail.setAccessibilityElement(true)
        detail.setAccessibilityRole(.group)
        detail.setAccessibilityIdentifier("conversation-detail-fixture")
        let hosting = NSHostingController(rootView: OpenClawChatWindowShell(
            viewModel: fixture.model,
            detailHost: AnyView(ConversationDetailFixture(view: detail)))
            .defaultAppStorage(fixture.defaults))
        let contentSize = NSSize(width: 1000, height: 700)
        let window = NSWindow(
            contentRect: NSRect(origin: .zero, size: contentSize),
            styleMask: [.titled, .closable, .resizable, .fullSizeContentView],
            backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.toolbar = NSToolbar(identifier: "ConversationTitlebarFixture")
        window.toolbarStyle = .unified
        window.titlebarSeparatorStyle = .none
        window.contentViewController = hosting
        hosting.sceneBridgingOptions = [.toolbars]
        // Installing the hosting controller resizes the window to the hosting view.
        window.setContentSize(contentSize)
        window.makeKeyAndOrderFront(nil)
        defer { window.close() }

        for mode in [OpenClawWebConversation.Mode.native, .web, .native] {
            fixture.model.setWebConversationMode(mode)
            _ = try await AppKitTestSupport.waitForAccessibilityElement(
                in: window, description: "the \(mode) conversation layout")
            { elements in
                let identity = elements.first { $0.accessibilityIdentifier?() == "chat-conversation-identity" }
                guard mode == .web else {
                    let menu = elements.first {
                        let role = $0.accessibilityRole?()
                        let names = [$0.accessibilityLabel?(), AppKitTestSupport.accessibilityTitle(of: $0)]
                        return (role == .button || role == .popUpButton || role == .menuButton) &&
                            (names.contains("Thread") || names.contains("More"))
                    }
                    return menu == nil ? nil : identity
                }
                guard identity == nil, detail.window === window,
                      detail.bounds.width > 0, detail.bounds.height > 0 else { return nil }
                return elements.first { $0.accessibilityIdentifier?() == "conversation-detail-fixture" }
            }
            let elements = try await AppKitTestSupport.accessibilityElements(in: window)
            let toolbar = try #require(elements.first { $0.accessibilityRole?() == .toolbar })
            let controls = try await AppKitTestSupport.accessibilityElements(in: toolbar)
            let names = controls.flatMap {
                [$0.accessibilityLabel?(), AppKitTestSupport.accessibilityTitle(of: $0)].compactMap(\.self)
            }
            if mode == .web {
                #expect(!names.contains("New Thread"))
                #expect(!names.contains("Thread"))
                #expect(!names.contains("More"))
                let content = try #require(window.contentView)
                #expect(abs(detail.convert(detail.bounds, to: nil).maxY -
                        content.convert(content.bounds, to: nil).maxY) < 1)
            } else {
                #expect(names.contains("Thread") || names.contains("More"))
            }
        }
    }

    @Test func `static sidebar attention expires without another model update`() async throws {
        try await AppKitTestSupport.startApplication()
        let fixture = try Fixture()
        defer { fixture.close() }
        fixture.model.load()
        await fixture.model.bootstrapTask?.value
        let expires = Date.now.addingTimeInterval(10)
        let preview = "Static sidebar expiry fixture"
        let request = OpenClawChatAttentionRequest(
            id: "static-expiry",
            kind: .approval,
            sessionKey: Fixture.session,
            agentID: "main",
            createdAtMs: Date.now.timeIntervalSince1970 * 1000,
            expiresAtMs: expires.timeIntervalSince1970 * 1000,
            preview: preview)
        let initialRosterCount = await fixture.transport.rosterCount
        let window = fixture.showSidebar(attentionRequests: [request])
        defer { window.close() }
        try await fixture.settleSidebar(after: initialRosterCount)
        _ = try await AppKitTestSupport.waitForAccessibilityElement(
            in: window, description: "the static approval badge")
        { elements in
            elements.first {
                $0.accessibilityIdentifier?() == "sidebar-attention-approval" &&
                    Self.accessibilityText($0).contains { $0.contains(preview) }
            }
        }
        try #require(Date.now < expires)
        let counts = await fixture.transport.requestCounts
        let title = try ChatSessionSidebarModel.sidebarDisplayName(for: #require(fixture.model.sessions.first))
        try await Task.sleep(for: .seconds(max(0, expires.timeIntervalSinceNow) + 1))
        let elements = try await Self.sidebarElements(in: window)
        #expect(!elements.contains { Self.accessibilityText($0).contains { $0.contains(preview) } })
        #expect(elements.contains { Self.accessibilityText($0).contains(title) })
        #expect(fixture.model.sessionKey == Fixture.session)
        #expect(await fixture.transport.requestCounts == counts)
    }

    @Test func `snooze label crosses the rolling week without rebuilding the roster`() async throws {
        try await AppKitTestSupport.startApplication()
        let crossing = Date.now.addingTimeInterval(10)
        let wakeAt = try #require(Calendar.current.date(byAdding: .day, value: 7, to: crossing))
        let fixture = try Fixture(snoozedUntil: wakeAt)
        defer { fixture.close() }
        fixture.defaults.set("all", forKey: "openclaw.chat.sidebar.status")
        fixture.model.load()
        await fixture.model.bootstrapTask?.value
        let initial = Self.wakeLabel(wakeAt, now: .now)
        let expected = Self.wakeLabel(wakeAt, now: crossing.addingTimeInterval(1))
        try #require(initial != expected)
        let initialRosterCount = await fixture.transport.rosterCount
        let window = fixture.showSidebar()
        defer { window.close() }
        try await fixture.settleSidebar(after: initialRosterCount)
        _ = try await AppKitTestSupport.waitForAccessibilityElement(
            in: window, description: "the month and day snooze label")
        { elements in
            elements.first { Self.accessibilityText($0).contains(initial) }
        }
        try #require(Date.now < crossing)
        let counts = await fixture.transport.requestCounts
        try await Task.sleep(for: .seconds(max(0, crossing.timeIntervalSinceNow) + 35))
        let elements = try await Self.sidebarElements(in: window)
        #expect(elements.contains { Self.accessibilityText($0).contains(expected) })
        #expect(!elements.contains { Self.accessibilityText($0).contains(initial) })
        #expect(fixture.model.sessionKey == Fixture.session)
        #expect(await fixture.transport.requestCounts == counts)
    }

    private static func sidebarElements(in window: NSWindow) async throws -> [AnyObject] {
        let sidebar = try await AppKitTestSupport.waitForAccessibilityElement(
            in: window, description: "the sidebar list")
        { elements in
            elements.first {
                let role = $0.accessibilityRole?()
                return role == .outline || role == .table || role == .list
            }
        }
        return try await AppKitTestSupport.accessibilityElements(in: sidebar)
    }

    private static func accessibilityText(_ element: AnyObject) -> [String] {
        [
            element.accessibilityLabel?(),
            AppKitTestSupport.accessibilityTitle(of: element),
            element.accessibilityValue?() as? String,
        ].compactMap(\.self)
    }

    private static func wakeLabel(_ wakeAt: Date, now: Date) -> String {
        String(
            format: String(localized: "Wakes %@"),
            OpenClawChatSessionSnooze.wakeDescription(wakeAt, now: now))
    }

    @MainActor
    private final class Fixture {
        static let session = "agent:main:thread"
        let suiteName = "NativeConversationViewModelTests.\(UUID().uuidString)"
        let defaults: UserDefaults
        let owner = OpenClawWebConversation()
        let transport: NativeConversationTestTransport
        let model: OpenClawChatViewModel

        init(snoozedUntil: Date? = nil) throws {
            self.transport = NativeConversationTestTransport(snoozedUntil: snoozedUntil)
            self.defaults = try #require(UserDefaults(suiteName: self.suiteName))
            self.model = OpenClawChatViewModel(
                sessionKey: Self.session,
                transport: self.transport,
                webConversation: self.owner,
                activeAgentId: "main",
                modelPickerStore: ChatModelPickerStore(defaults: self.defaults))
        }

        func settleSidebar(after rosterCount: Int) async throws {
            try await TestWait.state("the initial sidebar roster refresh") {
                await self.transport.rosterCount > rosterCount
            }
            await self.model.fetchSessions(limit: 200)
        }

        func showSidebar(attentionRequests: [OpenClawChatAttentionRequest] = []) -> NSWindow {
            let hosting = NSHostingController(rootView: OpenClawChatWindowShell(
                viewModel: self.model,
                detailHost: AnyView(Color.clear),
                attentionRequests: attentionRequests)
                .defaultAppStorage(self.defaults))
            let size = NSSize(width: 1000, height: 700)
            let window = NSWindow(
                contentRect: NSRect(origin: .zero, size: size),
                styleMask: [.titled, .closable, .resizable],
                backing: .buffered,
                defer: false)
            window.isReleasedWhenClosed = false
            window.contentViewController = hosting
            window.setContentSize(size)
            window.makeKeyAndOrderFront(nil)
            return window
        }

        func close() {
            self.owner.navigate = nil
            self.model.detachTransport()
            self.defaults.removePersistentDomain(forName: self.suiteName)
        }
    }
}

private actor NativeConversationTestTransport: OpenClawChatTransport {
    private let snoozedUntil: Date?

    init(snoozedUntil: Date? = nil) {
        self.snoozedUntil = snoozedUntil
    }

    var requestCounts: [Int] {
        [self.historyCount, self.sendCount, self.subscriptionCount, self.rosterCount, self.readAckCount]
    }

    private(set) var historyCount = 0
    private(set) var sendCount = 0
    private(set) var subscriptionCount = 0
    private(set) var rosterCount = 0
    private(set) var readAckCount = 0

    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        self.historyCount += 1
        return .init(sessionKey: sessionKey, sessionId: nil, messages: [], thinkingLevel: "off")
    }

    func sendMessage(
        sessionKey _: String, message _: String, thinking _: String, idempotencyKey _: String,
        attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        self.sendCount += 1
        return .init(runId: "native-run", status: "ok")
    }

    func listSessions(
        limit _: Int?, search _: String?, archived _: Bool) async throws -> OpenClawChatSessionsListResponse
    {
        self.rosterCount += 1
        var response = try JSONDecoder().decode(OpenClawChatSessionsListResponse.self, from: Data("""
        {"sessions":[{"key":"agent:main:thread","agentId":"main","unread":true,"updatedAt":1700000001000}]}
        """.utf8))
        response.sessions[0].snoozedUntil = self.snoozedUntil.map { $0.timeIntervalSince1970 * 1000 }
        return response
    }

    func patchSession(
        key _: String, expectedSessionID _: String?, label _: String??, category _: String??, color _: String??,
        pinned _: Bool?, archived _: Bool?, unread: Bool?) async throws
    {
        if unread == false { self.readAckCount += 1 }
    }

    func setActiveSessionKey(_: String) async throws {
        self.subscriptionCount += 1
    }

    func requestHealth(timeoutMs _: Int) async throws -> Bool {
        true
    }

    nonisolated func events() -> AsyncStream<OpenClawChatTransportEvent> {
        AsyncStream { $0.finish() }
    }
}

private struct ConversationDetailFixture: NSViewRepresentable {
    let view: NSView

    func makeNSView(context _: Context) -> NSView {
        self.view
    }

    func updateNSView(_: NSView, context _: Context) {}
}
