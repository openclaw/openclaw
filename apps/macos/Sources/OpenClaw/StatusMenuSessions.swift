import AppKit
import Foundation
import Observation
import OpenClawChatUI
import OpenClawKit
import SwiftUI

@MainActor
@Observable
final class StatusMenuSessions: NSObject {
    static let shared = StatusMenuSessions()

    private final class SessionMenu: NSMenu {
        var source: GatewayConnection.ServerLease?
        var sessionKey = ""
        var agentId: String?
        var previews: [(item: NSMenuItem, title: String, maxLines: Int)] = []
    }

    private struct Cache {
        let revision: UInt64?
        var lease: GatewayConnection.ServerLease?
        var snapshot: SessionStoreSnapshot?
        var error: String?
        var updatedAt: Date?
    }

    private var cache: Cache?
    @ObservationIgnored private let control: ControlChannel
    @ObservationIgnored private let previewCache: SessionPreviewCache
    @ObservationIgnored private var previewTasks: [ObjectIdentifier: Task<Void, Never>] = [:]
    @ObservationIgnored private var prewarmTask: Task<Void, Never>?
    @ObservationIgnored private let refreshInterval: TimeInterval = 12

    init(control: ControlChannel = .shared, previewCache: SessionPreviewCache = .shared) {
        self.control = control
        self.previewCache = previewCache
        super.init()
    }

    private var currentCache: Cache? {
        guard let cache,
              cache.revision == self.control.gateway.selectedEndpointRevision,
              cache.lease.map(self.control.gateway.serverLeaseMatchesCurrentRoute) != false
        else { return nil }
        return cache
    }

    var cachedSnapshot: SessionStoreSnapshot? {
        self.currentCache?.snapshot
    }

    var rows: [SessionRow] {
        self.cachedSnapshot?.rows ?? []
    }

    var errorText: String? {
        self.currentCache?.error
    }

    func refresh(force: Bool = false) async {
        guard !Task.isCancelled else { return }
        var cache = self.currentCache ?? Cache(revision: self.control.gateway.selectedEndpointRevision)
        if !force, let updatedAt = cache.updatedAt, Date().timeIntervalSince(updatedAt) < self.refreshInterval {
            return
        }

        guard case .connected = self.control.state else {
            cache.error = cache.snapshot == nil ? nil : String(localized: "Gateway disconnected (showing cached)")
            cache.updatedAt = Date()
            self.cache = cache
            return
        }

        func isCurrent() -> Bool {
            !Task.isCancelled && cache.revision == self.control.gateway.selectedEndpointRevision &&
                cache.lease.map(self.control.gateway.serverLeaseMatchesCurrentState) != false
        }
        do {
            cache.lease = try await self.control.acquireServerLease()
            guard isCurrent() else { return }
            cache.snapshot = try await SessionLoader.loadSnapshot(limit: 32, control: self.control)
            guard isCurrent() else { return }
            cache.error = nil
            cache.updatedAt = Date()
            self.cache = cache
            self.prewarmPreviews(for: cache.snapshot?.rows ?? [])
        } catch {
            guard isCurrent() else { return }
            cache.snapshot = nil
            cache.error = self.compactError(error)
            cache.updatedAt = Date()
            self.cache = cache
        }
    }

    func configureSessionItem(_ item: NSMenuItem, row: SessionRow) {
        item.title = StatusMenuMetrics.fittedTitle(row.label)
        item.isEnabled = true
        StatusMenuRenderer.configureHostedView(item, rootView: StatusSessionCard(row: row), highlights: true)

        let submenu: SessionMenu
        if let existing = item.submenu as? SessionMenu,
           existing.source == self.currentCache?.lease, existing.sessionKey == row.key,
           row.key != "global" || existing.agentId == row.agentId
        {
            submenu = existing
            self.updateSessionSubmenu(submenu, row: row)
        } else {
            if let previous = item.submenu {
                self.previewTasks.removeValue(forKey: ObjectIdentifier(previous))?.cancel()
            }
            submenu = self.buildSessionSubmenu(for: row)
            item.submenu = submenu
        }
        if let cached = self.previewCache.cachedSnapshot(
            for: row.key,
            agentId: submenu.agentId,
            gateway: self.control.gateway,
            maxAge: SessionMenuPreviewLoader.cacheMaxAgeSeconds)
        {
            self.renderPreviews(cached.snapshot, in: submenu)
        } else {
            self.renderPreviews(SessionMenuPreviewSnapshot(items: [], status: .loading), in: submenu)
        }
        self.refreshPreviews(in: submenu)
    }

    func configureApprovalItem(
        _ item: NSMenuItem,
        request: ExecApprovalQueueItem,
        approvalQueue: ExecApprovalQueueStore)
    {
        item.title = String(localized: "Approval requested")
        item.isEnabled = true
        item.submenu = nil
        StatusMenuRenderer.configureHostedView(
            item,
            rootView: StatusApprovalCard(request: request, approvalQueue: approvalQueue))
    }

    func cancelPreviewTasks() {
        self.previewTasks.values.forEach { $0.cancel() }
        self.previewTasks.removeAll()
        self.prewarmTask?.cancel()
        self.prewarmTask = nil
    }

    private func prewarmPreviews(for rows: [SessionRow]) {
        let keys = StatusMenuDescriptor.activeRows(
            from: rows,
            mainSessionKey: WorkActivityStore.shared.mainSessionKey)
            .prefix(6)
            .filter { $0.key != "global" || $0.agentId == nil }
            .map(\.key)
        guard !keys.isEmpty else { return }
        self.prewarmTask?.cancel()
        self.prewarmTask = Task {
            await SessionMenuPreviewLoader.prewarm(
                sessionKeys: keys, maxItems: 10, gateway: self.control.gateway, cache: self.previewCache)
        }
    }

    private func compactError(_ error: Error) -> String {
        if case .gatewayUnavailable = error as? SessionLoadError {
            return String(localized: "No connection to gateway")
        }
        return String(localized: "Sessions unavailable")
    }
}

extension StatusMenuSessions {
    private func buildSessionSubmenu(for row: SessionRow) -> SessionMenu {
        let menu = SessionMenu()
        menu.source = self.currentCache?.lease
        menu.sessionKey = row.key
        menu.agentId = row.key == "global" ? row.agentId : nil
        menu.autoenablesItems = false
        menu.delegate = StatusMenuHighlightDelegate.shared
        StatusMenuAppearance.pin(menu)

        menu.addItem(self.makePreviewItem(
            in: menu,
            title: String(localized: "Recent messages (last 10)"),
            maxLines: 3))

        let morePreview = NSMenuItem(title: String(localized: "More preview…"), action: nil, keyEquivalent: "")
        morePreview.submenu = self.buildPreviewSubmenu(in: menu)
        menu.addItem(morePreview)

        if self.shouldRecommendCompaction(for: row) {
            menu.addItem(self.makeCompactItem(key: row.key, recommended: true))
        }

        menu.addItem(NSMenuItem.separator())

        for (title, identifier, levels, current, action) in [
            (
                String(localized: "Thinking"),
                "session.thinking",
                ["off", "minimal", "low", "medium", "high"],
                row.thinkingLevel,
                #selector(self.patchThinking(_:))),
            (
                String(localized: "Verbose"),
                "session.verbose",
                ["on", "off"],
                row.verboseLevel,
                #selector(self.patchVerbose(_:))),
        ] {
            let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            item.identifier = NSUserInterfaceItemIdentifier(identifier)
            item.submenu = self.buildPreferenceMenu(key: row.key, levels: levels, current: current, action: action)
            menu.addItem(item)
        }

        let color = NSMenuItem(title: String(localized: "Color"), action: nil, keyEquivalent: "")
        color.identifier = NSUserInterfaceItemIdentifier("session.color")
        color.submenu = self.buildColorMenu(for: row)
        menu.addItem(color)

        self.updateDebugLogItem(in: menu, row: row)

        menu.addItem(NSMenuItem.separator())
        menu.addItem(self.makeActionItem(
            title: String(localized: "Reset Session"),
            action: #selector(self.resetSession(_:)),
            payload: row.key))
        menu.addItem(self.makeCompactItem(key: row.key, recommended: false))

        if row.key != WorkActivityStore.shared.mainSessionKey, row.key != "global" {
            menu.addItem(self.makeActionItem(
                title: String(localized: "Delete Session"),
                action: #selector(self.deleteSession(_:)),
                payload: row.key))
        }

        return menu
    }

    private func updateSessionSubmenu(_ menu: NSMenu, row: SessionRow) {
        let recommendedID = NSUserInterfaceItemIdentifier("session.compact-recommended")
        let recommendedIndex = menu.items.firstIndex { $0.identifier == recommendedID }
        if self.shouldRecommendCompaction(for: row), recommendedIndex == nil {
            menu.insertItem(self.makeCompactItem(key: row.key, recommended: true), at: min(2, menu.items.count))
        } else if !self.shouldRecommendCompaction(for: row), let recommendedIndex {
            menu.removeItem(at: recommendedIndex)
        }

        self.updatePreferenceMenu(
            menu.items.first { $0.identifier?.rawValue == "session.thinking" }?.submenu,
            current: row.thinkingLevel)
        self.updatePreferenceMenu(
            menu.items.first { $0.identifier?.rawValue == "session.verbose" }?.submenu,
            current: row.verboseLevel)
        menu.items.first { $0.identifier?.rawValue == "session.color" }?.submenu = self.buildColorMenu(for: row)
        self.updateDebugLogItem(in: menu, row: row)
    }

    private func buildColorMenu(for row: SessionRow) -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.showsStateColumn = true
        menu.delegate = StatusMenuHighlightDelegate.shared
        StatusMenuAppearance.pin(menu)
        let selected = OpenClawSessionColor(name: row.color)
        let scheme: ColorScheme = menu.appearance?.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
            ? .dark : .light
        for color in [OpenClawSessionColor?.none] + OpenClawSessionColor.allCases.map(Optional.some) {
            let item = self.makeActionItem(
                title: color?.label ?? String(localized: "Default"),
                action: #selector(patchColor(_:)),
                payload: ["key": row.key, "value": color?.rawValue ?? ""])
            item.state = selected == color ? .on : .off
            if let color {
                let tint = NSColor(color.tint(in: scheme))
                item.image = NSImage(size: NSSize(width: 14, height: 14), flipped: false) { rect in
                    tint.setFill()
                    NSBezierPath(ovalIn: rect.insetBy(dx: 2, dy: 2)).fill()
                    return true
                }
            }
            menu.addItem(item)
        }
        return menu
    }

    private func updateDebugLogItem(in menu: NSMenu, row: SessionRow) {
        let logID = NSUserInterfaceItemIdentifier("session.open-log")
        let separatorID = NSUserInterfaceItemIdentifier("session.open-log-separator")
        let existing = menu.items.first { $0.identifier == logID }

        guard AppStateStore.shared.debugPaneEnabled,
              AppStateStore.shared.connectionMode == .local,
              let sessionId = row.sessionId,
              !sessionId.isEmpty
        else {
            if let existing {
                menu.removeItem(existing)
            }
            if let separator = menu.items.first(where: { $0.identifier == separatorID }) {
                menu.removeItem(separator)
            }
            return
        }

        let payload = ["sessionId": sessionId, "storePath": self.cachedSnapshot?.storePath ?? ""]
        if let existing {
            existing.representedObject = payload
            return
        }

        guard let verboseIndex = menu.items.firstIndex(where: { $0.identifier?.rawValue == "session.verbose" })
        else { return }
        let separator = NSMenuItem.separator()
        separator.identifier = separatorID
        menu.insertItem(separator, at: verboseIndex + 1)

        let openLog = self.makeActionItem(
            title: String(localized: "Open Session Log"),
            action: #selector(self.openSessionLog(_:)),
            payload: payload)
        openLog.identifier = logID
        menu.insertItem(openLog, at: verboseIndex + 2)
    }

    private func shouldRecommendCompaction(for row: SessionRow) -> Bool {
        guard let percentUsed = row.tokens.percentUsed else { return false }
        return Double(percentUsed) / 100 >= ContextRingView.compactThreshold
    }

    private func makeCompactItem(key: String, recommended: Bool) -> NSMenuItem {
        let title = recommended
            ? String(localized: "Compact Session Log (recommended)")
            : String(localized: "Compact Session Log")
        let item = self.makeActionItem(title: title, action: #selector(self.compactSession(_:)), payload: key)
        if recommended {
            item.identifier = NSUserInterfaceItemIdentifier("session.compact-recommended")
            item.image = NSImage(systemSymbolName: "exclamationmark.circle", accessibilityDescription: nil)
        }
        return item
    }

    private func buildPreferenceMenu(key: String, levels: [String], current: String?, action: Selector) -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.showsStateColumn = true
        menu.delegate = StatusMenuHighlightDelegate.shared
        StatusMenuAppearance.pin(menu)
        let selected = levels.contains(current ?? "") ? current ?? "off" : "off"

        for level in levels {
            let item = self.makeActionItem(
                title: self.preferenceTitle(for: level),
                action: action,
                payload: ["key": key, "value": level])
            item.state = selected == level ? .on : .off
            menu.addItem(item)
        }

        return menu
    }

    private func preferenceTitle(for level: String) -> String {
        switch level {
        case "off": String(localized: "Off")
        case "on": String(localized: "On")
        case "minimal": String(localized: "Minimal")
        case "low": String(localized: "Low")
        case "medium": String(localized: "Medium")
        case "high": String(localized: "High")
        default: level.capitalized
        }
    }

    private func updatePreferenceMenu(_ menu: NSMenu?, current: String?) {
        guard let menu else { return }
        let selected = menu.items.contains {
            ($0.representedObject as? [String: String])?["value"] == current
        } ? current : "off"

        for item in menu.items {
            let value = (item.representedObject as? [String: String])?["value"]
            item.state = value == selected ? .on : .off
        }
    }

    private func buildPreviewSubmenu(in sessionMenu: SessionMenu) -> NSMenu {
        let menu = NSMenu()
        menu.delegate = StatusMenuHighlightDelegate.shared
        StatusMenuAppearance.pin(menu)
        menu.addItem(self.makePreviewItem(
            in: sessionMenu,
            title: String(localized: "Recent messages (expanded)"),
            maxLines: 8))
        return menu
    }

    private func makePreviewItem(in menu: SessionMenu, title: String, maxLines: Int) -> NSMenuItem {
        let item = NSMenuItem()
        item.isEnabled = false
        StatusMenuRenderer.configureHostedView(
            item,
            rootView: SessionMenuPreviewView(
                maxLines: maxLines,
                title: title,
                items: [],
                status: .loading)
                .environment(\.isEnabled, true))
        menu.previews.append((item, title, maxLines))
        return item
    }

    private func refreshPreviews(in menu: SessionMenu) {
        let gateway = self.control.gateway
        let id = ObjectIdentifier(menu)
        guard self.previewTasks[id] == nil, let source = menu.source,
              gateway.serverLeaseMatchesCurrentRoute(source) else { return }
        let sessionKey = menu.sessionKey
        let cache = self.previewCache
        // Both retained views show the same ten messages; one load owns their refresh.
        self.previewTasks[id] = Task { [weak self] in
            let snapshot = await SessionMenuPreviewLoader.load(
                sessionKey: sessionKey, agentId: menu.agentId, maxItems: 10, gateway: gateway, cache: cache)
            // A cancelled task must not clear or paint over its replacement after reopening.
            guard !Task.isCancelled, let self else { return }
            self.previewTasks[id] = nil
            guard gateway.serverLeaseMatchesCurrentRoute(source) else { return }
            self.renderPreviews(snapshot, in: menu)
        }
    }

    private func renderPreviews(_ snapshot: SessionMenuPreviewSnapshot, in menu: SessionMenu) {
        for preview in menu.previews {
            StatusMenuRenderer.configureHostedView(
                preview.item,
                rootView: SessionMenuPreviewView(
                    maxLines: preview.maxLines,
                    title: preview.title,
                    items: snapshot.items,
                    status: snapshot.status)
                    .environment(\.isEnabled, true))
        }
    }

    private func makeActionItem(title: String, action: Selector, payload: Any) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
        item.target = self
        item.representedObject = payload
        item.isEnabled = true
        return item
    }
}

extension StatusMenuSessions {
    @objc private func patchColor(_ sender: NSMenuItem) {
        guard let payload = sender.representedObject as? [String: String],
              let key = payload["key"],
              let value = payload["value"]
        else { return }
        let agentId = self.sessionAgentId(for: sender)
        Task {
            await self.performSessionAction(
                sender,
                request: OpenClawChatGatewayRequests.patchSession(
                    sessionKey: key,
                    agentID: agentId,
                    label: nil,
                    category: nil,
                    color: .some(value.isEmpty ? nil : value),
                    pinned: nil,
                    archived: nil,
                    unreadPatch: nil),
                errorTitle: String(localized: "Update color failed"))
        }
    }

    @objc private func patchThinking(_ sender: NSMenuItem) {
        self.patchSessionSettings(sender, thinking: true)
    }

    @objc private func patchVerbose(_ sender: NSMenuItem) {
        self.patchSessionSettings(sender, thinking: false)
    }

    private func patchSessionSettings(_ sender: NSMenuItem, thinking: Bool) {
        guard let payload = sender.representedObject as? [String: String],
              let key = payload["key"],
              let value = payload["value"]
        else { return }

        let agentId = self.sessionAgentId(for: sender)
        Task {
            await self.performSessionAction(
                sender,
                request: OpenClawChatGatewayRequests.patchSessionSettings(
                    sessionKey: key,
                    agentID: agentId,
                    thinkingLevel: thinking ? .some(value) : nil,
                    verboseLevel: thinking ? nil : .some(value)),
                errorTitle: thinking
                    ? String(localized: "Update thinking failed") : String(localized: "Update verbose failed"))
        }
    }

    @objc private func openSessionLog(_ sender: NSMenuItem) {
        guard let payload = sender.representedObject as? [String: String],
              let sessionId = payload["sessionId"]
        else { return }
        SessionActions.openSessionLogInCode(sessionId: sessionId, storePath: payload["storePath"])
    }

    @objc private func resetSession(_ sender: NSMenuItem) {
        guard let key = sender.representedObject as? String else { return }
        let agentId = self.sessionAgentId(for: sender)
        Task {
            await self.performSessionAction(
                sender,
                request: OpenClawChatGatewayRequests.resetSession(sessionKey: key, agentID: agentId),
                errorTitle: String(localized: "Reset failed"))
            {
                await SessionActions.confirmDestructiveAction(
                    title: String(localized: "Reset session?"),
                    message: String(format: String(localized: "Starts a new session ID for “%@”."), key),
                    action: String(localized: "Reset"))
            }
        }
    }

    @objc private func compactSession(_ sender: NSMenuItem) {
        guard let key = sender.representedObject as? String else { return }
        let agentId = self.sessionAgentId(for: sender)
        Task {
            await self.performSessionAction(
                sender,
                request: OpenClawChatGatewayRequests.compactSession(sessionKey: key, agentID: agentId, maxLines: 400),
                errorTitle: String(localized: "Compact failed"))
            {
                await SessionActions.confirmDestructiveAction(
                    title: String(localized: "Compact session log?"),
                    message: String(localized: "Keeps the last 400 lines and archives the old file."),
                    action: String(localized: "Compact"))
            }
        }
    }

    @objc private func deleteSession(_ sender: NSMenuItem) {
        guard let key = sender.representedObject as? String,
              key != WorkActivityStore.shared.mainSessionKey,
              key != "global"
        else { return }

        Task {
            await self.performSessionAction(
                sender,
                request: OpenClawChatGatewayRequests.deleteSession(sessionKey: key, agentID: nil),
                errorTitle: String(localized: "Delete failed"))
            {
                await SessionActions.confirmDestructiveAction(
                    title: String(localized: "Delete session?"),
                    message: String(
                        format: String(localized: "Removes “%@” from the list and archives its chat history."),
                        key),
                    action: String(localized: "Delete"))
            }
        }
    }

    func sessionAgentId(for sender: NSMenuItem) -> String? {
        var menu = sender.menu
        while let current = menu, !(current is SessionMenu) {
            menu = current.supermenu
        }
        return (menu as? SessionMenu)?.agentId
    }

    func performSessionAction(
        _ sender: NSMenuItem,
        request: OpenClawChatGatewayRequest,
        errorTitle: String,
        confirm: @MainActor () async -> Bool = { true }) async
    {
        var menu = sender.menu
        while let current = menu, !(current is SessionMenu) {
            menu = current.supermenu
        }
        // Retain the rendered row's owner across nested menus and confirmation dialogs.
        guard let source = (menu as? SessionMenu)?.source,
              self.control.gateway.serverLeaseMatchesCurrentRoute(source), !Task.isCancelled,
              await confirm(), !Task.isCancelled,
              self.control.gateway.serverLeaseMatchesCurrentRoute(source) else { return }
        do {
            let response = try await self.control.gateway.request(request, ifCurrentRoute: source.route)
            if request.method == "sessions.compact" {
                try OpenClawSessionsCompactResponse.requireSuccess(from: response)
            }
            await self.refresh(force: true)
        } catch {
            guard !Task.isCancelled, !(error is CancellationError),
                  self.control.gateway.serverLeaseMatchesCurrentRoute(source) else { return }
            SessionActions.presentError(title: errorTitle, error: error)
        }
    }
}
