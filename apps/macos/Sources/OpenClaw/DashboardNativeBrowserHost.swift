import AppKit
import Foundation
import WebKit

struct DashboardBrowserTabState: Codable, Equatable, Sendable {
    let id: String
    let sessionKey: String?
    let url: String
    let title: String
    let loading: Bool
    let canGoBack: Bool
    let canGoForward: Bool
    let openedBy: String
    let openerTabId: String?
    let favicon: String?
}

struct DashboardBrowserState: Codable, Equatable, Sendable {
    let revision: Int
    let tabs: [DashboardBrowserTabState]
}

/// The window retains tabs; a nil sessionKey marks legacy window-owned tabs.
/// A panel scope owns only its current presentation.
@MainActor
final class DashboardNativeBrowserHost {
    private struct Tab {
        let id: String
        let sessionKey: String?
        let browser: DashboardBrowserTab
        let openedBy: String
        let openerTabId: String?
    }

    private struct Presentation {
        let tabId: String
        let rect: DashboardBrowserRect
        let order: UInt64
    }

    weak var navigationDelegate: WKNavigationDelegate? {
        didSet { self.tabs.forEach { $0.browser.webView.navigationDelegate = self.navigationDelegate } }
    }

    weak var uiDelegate: WKUIDelegate? {
        didSet { self.tabs.forEach { $0.browser.webView.uiDelegate = self.uiDelegate } }
    }

    var onOpen: (() -> Void)?
    private weak var dashboardWebView: WKWebView?
    private weak var container: NSView?
    private let websiteDataStore: WKWebsiteDataStore
    private let onStateChange: (DashboardBrowserState) -> Void
    private var tabs: [Tab] = []
    private var downloads: [String: DashboardBrowserDownload] = [:]
    private var presentations: [String: Presentation] = [:]
    private var overlayCutouts: [DashboardBrowserCutout] = []
    private var colorScheme: DashboardBrowserColorScheme?
    private var presentationOrder: UInt64 = 0
    private var revision = 0
    private var pushScheduled = false
    private var frameObserver: NSObjectProtocol?

    init(
        dashboardWebView: WKWebView,
        container: NSView,
        websiteDataStore: WKWebsiteDataStore,
        onStateChange: @escaping (DashboardBrowserState) -> Void)
    {
        self.dashboardWebView = dashboardWebView
        self.container = container
        self.websiteDataStore = websiteDataStore
        self.onStateChange = onStateChange
        dashboardWebView.postsFrameChangedNotifications = true
        self.frameObserver = NotificationCenter.default.addObserver(
            forName: NSView.frameDidChangeNotification, object: dashboardWebView, queue: .main)
        { [weak self] _ in
            MainActor.assumeIsolated { self?.updatePresentations() }
        }
    }

    isolated deinit {
        if let frameObserver { NotificationCenter.default.removeObserver(frameObserver) }
        self.downloads.values.forEach { $0.cancel() }
        self.tabs.forEach { $0.browser.dispose() }
    }

    var hasTabs: Bool {
        !self.tabs.isEmpty
    }

    var state: DashboardBrowserState {
        DashboardBrowserState(revision: self.revision, tabs: self.tabs.map { tab in
            let browser = tab.browser
            return DashboardBrowserTabState(
                id: tab.id,
                sessionKey: tab.sessionKey,
                url: (browser.failedURL ?? browser.representedURL ?? browser.requestedURL).absoluteString,
                title: browser.title ?? "",
                loading: browser.webView.isLoading,
                canGoBack: browser.webView.canGoBack,
                canGoForward: browser.webView.canGoForward,
                openedBy: tab.openedBy,
                openerTabId: tab.openerTabId,
                favicon: browser.favicon)
        })
    }

    func owns(_ webView: WKWebView) -> Bool {
        self.tabs.contains { $0.browser.webView === webView }
    }

    func browserTab(for webView: WKWebView) -> DashboardBrowserTab? {
        self.tabs.first { $0.browser.webView === webView }?.browser
    }

    func webView(for tabId: String) -> WKWebView? {
        self.tabs.first { $0.id == tabId }?.browser.webView
    }

    func presentationScope(for webView: WKWebView) -> String? {
        guard !webView.isHiddenOrHasHiddenAncestor,
              let tab = self.tabs.first(where: { $0.browser.webView === webView }) else { return nil }
        return self.presentation(for: tab.id)?.key
    }

    @discardableResult
    func open(tabId: String, url requestedURL: URL, sessionKey: String?) throws -> String {
        // Prefer the page currently at this URL over another tab's initial redirect alias.
        // An explicit blank new tab must never collapse onto an existing blank tab.
        if requestedURL.absoluteString != "about:blank",
           let existing = self.tabs
               .first(where: { $0.sessionKey == sessionKey && $0.browser.representedURL == requestedURL }) ??
               self.tabs.first(where: { $0.sessionKey == sessionKey && $0.browser.requestedURLAlias == requestedURL })
        {
            self.onOpen?()
            self.scheduleStatePush()
            return existing.id
        }
        try self.createTab(
            tabId: tabId, url: requestedURL, sessionKey: sessionKey, openedBy: "web", openerTabId: nil)
        return tabId
    }

    private func createTab(
        tabId: String, url: URL, sessionKey: String?, openedBy: String, openerTabId: String?) throws
    {
        guard self.webView(for: tabId) == nil else { throw DashboardBrowserError.duplicateTab }
        guard let container, let dashboardWebView else { throw DashboardBrowserError.unavailable }
        let browser = DashboardBrowserTab(websiteDataStore: self.websiteDataStore, requestedURL: url)
        browser.webView.appearance = self.readingAppearance
        browser.webView.navigationDelegate = self.navigationDelegate
        browser.webView.uiDelegate = self.uiDelegate
        browser.isHidden = true
        container.addSubview(browser, positioned: .above, relativeTo: dashboardWebView)
        self.tabs.append(Tab(
            id: tabId, sessionKey: sessionKey, browser: browser, openedBy: openedBy, openerTabId: openerTabId))
        browser.observeNavigationState { [weak self, weak browser] in
            guard let self, let browser, self.owns(browser.webView) else { return }
            self.scheduleStatePush()
        }
        self.scheduleStatePush()
        self.onOpen?()
        browser.trackNavigation(browser.webView.load(URLRequest(url: url)))
    }

    func navigate(tabId: String, url: URL) throws {
        let webView = try self.requireWebView(tabId)
        let browser = self.browserTab(for: webView)
        browser?.resetAutomaticReloads()
        browser?.trackNavigation(webView.load(URLRequest(url: url)))
    }

    func perform(_ action: DashboardBrowserAction, tabId: String) throws {
        let webView = try self.requireWebView(tabId)
        let browser = self.browserTab(for: webView)
        if action == .reload { browser?.resetAutomaticReloads() }
        switch action {
        case .back: self.goBack(in: webView)
        case .forward: self.goForward(in: webView)
        case .reload:
            if let url = browser?.failedURL {
                browser?.trackNavigation(webView.load(URLRequest(url: url)))
            } else {
                browser?.trackNavigation(webView.reload())
            }
        case .stop: browser?.stopLoading()
        case .close: try self.close(tabId: tabId)
        case .snapshot, .download: throw DashboardBrowserError.invalidRequest
        }
        self.scheduleStatePush()
    }

    /// Back and Forward are user navigation from the Browser panel and the Navigate menu alike.
    func goBack(in webView: WKWebView) {
        let browser = self.browserTab(for: webView)
        browser?.resetAutomaticReloads()
        let navigation = webView.goBack()
        browser?.trackNavigation(navigation)
    }

    func goForward(in webView: WKWebView) {
        let browser = self.browserTab(for: webView)
        browser?.resetAutomaticReloads()
        let navigation = webView.goForward()
        browser?.trackNavigation(navigation)
    }

    func close(tabId: String) throws {
        guard let index = self.tabs.firstIndex(where: { $0.id == tabId }) else {
            throw DashboardBrowserError.unknownTab
        }
        self.downloads.removeValue(forKey: tabId)?.cancel()
        self.tabs.remove(at: index).browser.dispose()
        self.presentations = self.presentations.filter { $0.value.tabId != tabId }
        self.updatePresentations()
        self.scheduleStatePush()
    }

    func present(scope: String, tabId: String?, rect: DashboardBrowserRect?, visible: Bool) throws {
        if visible, let tabId, let rect {
            _ = try self.requireWebView(tabId)
            self.presentationOrder &+= 1
            self.presentations[scope] = Presentation(tabId: tabId, rect: rect, order: self.presentationOrder)
        } else {
            self.presentations.removeValue(forKey: scope)
        }
        self.updatePresentations()
    }

    func setOverlayCutouts(_ cutouts: [DashboardBrowserCutout]) {
        self.overlayCutouts = cutouts
        self.updatePresentations()
    }

    func releaseScope(_ scope: String) {
        self.presentations.removeValue(forKey: scope)
        self.updatePresentations()
    }

    func releaseAllScopes() {
        self.presentations.removeAll()
        self.overlayCutouts.removeAll()
        self.updatePresentations()
    }

    func openNewWindow(_ url: URL, opener: WKWebView) {
        guard let tab = self.tabs.first(where: { $0.browser.webView === opener }),
              let requestedURL = try? DashboardBrowserMessageHandler.url(url.absoluteString)
        else { return }
        try? self.createTab(
            tabId: "mac-" + UUID().uuidString,
            url: requestedURL,
            sessionKey: tab.sessionKey,
            openedBy: "native",
            openerTabId: tab.id)
    }

    func navigationWillStart(_ url: URL, in webView: WKWebView) {
        guard let browser = self.browserTab(for: webView) else { return }
        browser.updateRepresentedURL(url)
        self.scheduleStatePush()
    }

    func navigationDidStart(_ navigation: WKNavigation?, in webView: WKWebView) {
        let browser = self.browserTab(for: webView)
        browser?.clearFailure()
        if let navigation {
            browser?.startNavigation(navigation)
        }
        self.scheduleStatePush()
    }

    /// Fragment, failed, and response-cancelled navigations never commit, so the
    /// displayed page keeps its icon until a new document replaces it.
    func navigationDidCommit(in webView: WKWebView) {
        guard let browser = self.browserTab(for: webView) else { return }
        browser.favicon = nil
        browser.faviconGeneration &+= 1
        self.scheduleStatePush()
    }

    func navigationDidFinish(_ navigation: WKNavigation?, for webView: WKWebView) {
        guard let browser = self.browserTab(for: webView) else { return }
        browser.finishNavigation(navigation, at: webView.url, title: webView.title)
        self.scheduleStatePush()
        self.refreshFavicon(for: browser)
    }

    private var readingAppearance: NSAppearance? {
        self.colorScheme.flatMap { NSAppearance(named: $0 == .dark ? .darkAqua : .aqua) }
    }

    func setColorScheme(_ colorScheme: DashboardBrowserColorScheme) {
        guard self.colorScheme != colorScheme else { return }
        self.colorScheme = colorScheme
        // The dashboard must keep observing the system preference for System mode.
        let appearance = self.readingAppearance
        for tab in self.tabs {
            let browser = tab.browser
            browser.webView.appearance = appearance
            if browser.webView.isLoading {
                browser.faviconRefreshPending = true
            } else {
                self.refreshFavicon(for: browser)
            }
        }
    }

    private func refreshFavicon(for browser: DashboardBrowserTab) {
        let webView = browser.webView
        browser.faviconRefreshPending = false
        browser.faviconGeneration &+= 1
        let generation = browser.faviconGeneration
        let colorScheme = self.colorScheme
        Task { @MainActor [weak self, weak browser] in
            guard let self, let browser, self.browserTab(for: webView) === browser,
                  browser.faviconGeneration == generation else { return }
            let value = try? await webView.callAsyncJavaScript(
                "return (\(BrowserFaviconScript.source))(65536, 10000, colorScheme)",
                arguments: ["colorScheme": colorScheme?.rawValue as Any? ?? NSNull()],
                in: nil,
                contentWorld: .defaultClient)
            guard self.browserTab(for: webView) === browser,
                  browser.faviconGeneration == generation,
                  let favicon = Self.acceptedFavicon(value) else { return }
            browser.favicon = favicon
            self.scheduleStatePush()
        }
    }

    func navigationDidFail(_ navigation: WKNavigation?, for webView: WKWebView, error: Error) {
        guard let tab = self.tabs.first(where: { $0.browser.webView === webView }) else { return }
        let browser = tab.browser
        let nsError = error as NSError
        // WebKit reports a standalone media document as a failed load when its player takes over.
        // The document is still open, including through its original redirect URL.
        if nsError.domain == "WebKitErrorDomain", nsError.code == 204 {
            self.navigationDidFinish(navigation, for: webView)
            return
        }
        browser.failNavigation(navigation)
        // Stop, replacement navigations, and response-policy handoffs (downloads,
        // external browser) cancel deliberately and keep the current page.
        if Self.isDeliberateInterruption(nsError) {
            if browser.faviconRefreshPending {
                self.refreshFavicon(for: browser)
            }
        } else {
            let url = nsError.userInfo[NSURLErrorFailingURLErrorKey] as? URL ??
                browser.representedURL ?? browser.requestedURL
            browser.showFailure(
                at: url,
                title: String(localized: "This page couldn't be opened"),
                message: nsError.localizedDescription,
                reload: self.reloadAction(tabId: tab.id))
        }
        self.scheduleStatePush()
    }

    /// WebKit leaves a terminated page blank. A bounded number of automatic reloads
    /// keeps one-off recovery; a page that keeps crashing waits for the user.
    func webContentProcessDidTerminate(_ webView: WKWebView) {
        guard let tab = self.tabs.first(where: { $0.browser.webView === webView }) else { return }
        let browser = tab.browser
        if browser.consumeAutomaticReload() {
            browser.trackNavigation(webView.reload())
            return
        }
        browser.showFailure(
            at: browser.failedURL ?? webView.url ?? browser.representedURL ?? browser.requestedURL,
            title: String(localized: "This page stopped repeatedly"),
            message: String(localized: "Choose Reload to try loading it again."),
            reload: self.reloadAction(tabId: tab.id))
        self.scheduleStatePush()
    }

    nonisolated static func isDeliberateInterruption(_ error: NSError) -> Bool {
        // WKError.Code has no case for the legacy policy interruption (102).
        (error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled) ||
            (error.domain == "WebKitErrorDomain" && error.code == 102)
    }

    private func reloadAction(tabId: String) -> @MainActor () -> Void {
        { [weak self] in try? self?.perform(.reload, tabId: tabId) }
    }

    func dispose() {
        self.downloads.values.forEach { $0.cancel() }
        self.downloads.removeAll()
        self.releaseAllScopes()
        self.tabs.forEach { $0.browser.dispose() }
        self.tabs.removeAll()
        self.scheduleStatePush()
    }

    func scheduleStatePush() {
        guard !self.pushScheduled else { return }
        self.pushScheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.pushScheduled = false
            self.revision += 1
            self.onStateChange(self.state)
        }
    }

    nonisolated static func mappedFrame(rect: DashboardBrowserRect, dashboardFrame: CGRect) -> CGRect {
        guard rect.x.isFinite, rect.y.isFinite, rect.width.isFinite, rect.height.isFinite,
              rect.width > 0, rect.height > 0 else { return .zero }
        let frame = CGRect(
            x: dashboardFrame.minX + rect.x,
            y: dashboardFrame.maxY - rect.y - rect.height,
            width: rect.width,
            height: rect.height).intersection(dashboardFrame)
        return frame.isNull || frame.isEmpty ? .zero : frame
    }

    nonisolated static func acceptedFavicon(_ value: Any?) -> String? {
        // ICU case folding accepts Unicode lookalikes that the bridge's ASCII pattern rejects.
        guard let favicon = value as? String,
              favicon.utf8.count <= 98304,
              favicon.unicodeScalars.allSatisfy(\.isASCII),
              favicon.range(
                  of: #"^data:image/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$"#,
                  options: [.regularExpression, .caseInsensitive]) != nil else { return nil }
        return favicon
    }

    private func updatePresentations() {
        guard let dashboardWebView else { return }
        for tab in self.tabs {
            // One WKWebView cannot be in two scopes: the newest presenter wins.
            // Releasing it restores the older scope if that scope is still visible.
            let presentation = self.presentation(for: tab.id)?.value
            guard let presentation else {
                tab.browser.isHidden = true
                continue
            }
            let frame = Self.mappedFrame(rect: presentation.rect, dashboardFrame: dashboardWebView.frame)
            let browser = tab.browser
            if browser.frame != frame {
                browser.frame = frame
                browser.findBarViewDidChangeHeight()
            }
            browser.applyCutouts(self.overlayCutouts, dashboardFrame: dashboardWebView.frame)
            browser.isHidden = frame.isEmpty
        }
    }

    private func presentation(for tabId: String) -> (key: String, value: Presentation)? {
        self.presentations.filter { $0.value.tabId == tabId }.max { $0.value.order < $1.value.order }
    }

    private func requireWebView(_ tabId: String) throws -> WKWebView {
        guard let webView = self.webView(for: tabId) else { throw DashboardBrowserError.unknownTab }
        return webView
    }
}

extension DashboardNativeBrowserHost {
    func download(tabId: String, isCurrent: @escaping @MainActor () -> Bool) async throws -> Bool {
        let webView = try self.requireWebView(tabId)
        guard self.downloads[tabId] == nil else { throw DashboardBrowserError.downloadInProgress }
        guard let url = self.browserTab(for: webView)?.representedURL,
              ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
              let window = self.dashboardWebView?.window,
              isCurrent()
        else { throw DashboardBrowserError.downloadFailed }
        let transfer = DashboardBrowserDownload(window: window) { [weak self, weak webView] in
            guard let self, let webView else { return false }
            return self.webView(for: tabId) === webView && isCurrent()
        }
        self.downloads[tabId] = transfer
        defer { self.downloads.removeValue(forKey: tabId) }
        return try await transfer.start(using: webView, url: url)
    }

    func snapshot(tabId: String) async throws -> [String: Any] {
        let webView = try self.requireWebView(tabId)
        let size = webView.bounds.size
        guard size.width > 0, size.height > 0 else { throw DashboardBrowserError.captureFailed }
        let image = try await webView.takeSnapshot(configuration: nil)
        guard self.webView(for: tabId) === webView,
              let tiff = image.tiffRepresentation,
              let bitmap = NSBitmapImageRep(data: tiff),
              let png = bitmap.representation(using: .png, properties: [:])
        else { throw DashboardBrowserError.captureFailed }
        return [
            "ok": true,
            "dataUrl": "data:image/png;base64," + png.base64EncodedString(),
            "cssWidth": size.width,
            "cssHeight": size.height,
        ]
    }

    func inspect(tabId: String, x: Double, y: Double) async throws -> [String: Any] {
        let webView = try self.requireWebView(tabId)
        // The client world keeps page-replaced DOM methods from answering or observing the inspection.
        let node = try await webView.callAsyncJavaScript(
            "return (\(BrowserInspectScript.source))(x, y)",
            arguments: ["x": x, "y": y],
            in: nil,
            contentWorld: .defaultClient)
        guard self.webView(for: tabId) === webView else { throw DashboardBrowserError.unknownTab }
        return ["ok": true, "node": node ?? NSNull()]
    }
}
