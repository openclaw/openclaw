import Foundation
import Network
import OpenClawChatUI
import OpenClawKit
import SwiftUI

struct IOSRecentChats: View {
    let app: NodeAppModel
    let drawer: RootSidebarModel

    var body: some View {
        let ready = self.app.isSceneActive ? self.drawer.recentChatRead(app: self.app) : nil
        let saved = self.offlineSelection
        Color.clear
            .task(id: saved) {
                guard let saved, let model = self.app.chatPresentation.viewModel,
                      let page = await self.app.confirmedRecentPage(
                          for: saved.key,
                          ownerID: self.app.chatViewModelOwnerID),
                      let store = self.app.makeChatOfflineStore(),
                      saved.matchesSession(page) else { return }
                let messages = await store.recentSelection(saved)
                guard !Task.isCancelled, self.app.chatPresentation.viewModel === model,
                      self.offlineSelection == saved,
                      self.drawer.recentCredentialBinding == self.app.sidebarCredentialBinding else { return }
                model.showRecentTranscript(messages, from: saved)
            }
            .task(id: ready, priority: .background) {
                guard let ready else { return }
                await self.drawer.prepareRecentChats(ready, app: self.app)
            }
    }

    private var offlineSelection: OpenClawChatRecentPage? {
        guard !self.app.isOperatorGatewayConnected,
              let model = self.app.chatPresentation.viewModel,
              model.sessionKey == self.app.chatSessionKey, !model.hasLoadedLiveHistory,
              !model.isShowingCachedTranscript else { return nil }
        return self.drawer.recentPage(for: model.sessionKey, app: self.app)
    }
}

extension NodeAppModel {
    func liveRecentPage(for key: String, ownerID: String) -> OpenClawChatRecentPage? {
        guard self.chatViewModelOwnerID == ownerID, self.isOperatorGatewayConnected,
              let drawer = self.confirmedSidebarDrawer, let page = drawer.recentPage(for: key, app: self),
              drawer.recentCredentialBinding == self.sidebarCredentialBinding else { return nil }
        return page
    }

    func confirmedRecentPage(for key: String, ownerID: String) async -> OpenClawChatRecentPage? {
        guard self.chatViewModelOwnerID == ownerID,
              let confirmed = await self.loadConfirmedSidebar(), confirmed.owner == self.sidebarOwner,
              let row = confirmed.snapshot.sessions.first(where: { $0.key == key }) else { return nil }
        return OpenClawChatRecentPage(
            row,
            agentID: confirmed.owner.agentID,
            profileID: confirmed.owner.profileID,
            binding: confirmed.binding)
    }
}

extension RootSidebarModel {
    struct RecentChatRead: Equatable {
        let owner: IOSSidebarOwner
        let authority: UInt64
        let chat: String
        let refresh: Int
    }

    func recentChatRead(app: NodeAppModel) -> RecentChatRead? {
        guard app.isOperatorGatewayConnected, let owner = app.sidebarOwner,
              self.hasLiveRoster(for: owner, authority: app.operatorAuthorityGeneration),
              let chat = app.chatPresentation.viewModel, chat.sessionKey == app.chatSessionKey,
              chat.canReadInactiveChats, !app.isTalkCaptureActive else { return nil }
        return RecentChatRead(
            owner: owner,
            authority: app.operatorAuthorityGeneration,
            chat: chat.sessionKey,
            refresh: self.recentChatRefresh)
    }

    func recentPage(for key: String, app: NodeAppModel) -> OpenClawChatRecentPage? {
        guard let owner = app.sidebarOwner, self.hasDrawer(for: owner), let binding = self.recentCredentialBinding,
              !app.isOperatorGatewayConnected || self.hasLiveRoster(
                  for: owner, authority: app.operatorAuthorityGeneration),
              let row = self.sessionsByKey[key] else { return nil }
        return OpenClawChatRecentPage(row, agentID: owner.agentID, profileID: owner.profileID, binding: binding)
    }

    func prepareRecentChats(
        _ read: RecentChatRead,
        app: NodeAppModel,
        wakeDeadline: ContinuousClock.Instant? = nil) async
    {
        let previous = self.recentChatTask
        let task = Task(priority: .background) {
            await previous?.value
            guard !Task.isCancelled, self.recentChatRead(app: app) == read else { return }
            if let wakeDeadline {
                guard app.isBackgrounded, ContinuousClock.now < wakeDeadline else { return }
            } else if !app.isSceneActive {
                return
            }
            await self.readRecentBatch(read, app: app, wakeDeadline: wakeDeadline)
        }
        self.recentChatTask = task
        await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            task.cancel()
        }
    }

    private func readRecentBatch(
        _ read: RecentChatRead,
        app: NodeAppModel,
        wakeDeadline: ContinuousClock.Instant?) async
    {
        if wakeDeadline != nil { self.recentBatch = nil }
        if let batch = self.recentBatch, batch.authority == read.authority, batch.owner == read.owner,
           batch.pages.isEmpty { return }
        guard !Task.isCancelled, !ProcessInfo.processInfo.isLowPowerModeEnabled,
              self.recentChatRead(app: app) == read,
              let binding = self.recentCredentialBinding, binding == app.sidebarCredentialBinding,
              let store = app.makeChatOfflineStore(),
              let commands = await store.loadCommandStatusesIfAvailable(),
              commands.allSatisfy({ $0.status == .failed }),
              let route = await app.operatorSession.currentRoute(ifGatewayID: store.gatewayID) else { return }
        let monitor = NWPathMonitor()
        defer { monitor.cancel() }
        var paths = monitor.makeAsyncIterator()
        guard let path = await paths.next(), path.status == .satisfied, !path.isConstrained else { return }
        let mobile = path.isExpensive || path.usesInterfaceType(.cellular)
        let capacity = mobile ? 10 : 20
        do {
            if self.recentBatch?.authority != read.authority || self.recentBatch?.owner != read.owner {
                let pages = self.recentPages(read, app: app)
                let missing = try await store.missingRecentPages(Array(pages.prefix(capacity)))
                guard !Task.isCancelled, self.recentChatRead(app: app) == read else { return }
                self.recentBatch = (read.owner, read.authority, missing)
            }
            while let page = self.recentBatch?.pages.first {
                guard !Task.isCancelled, self.recentChatRead(app: app) == read,
                      !ProcessInfo.processInfo.isLowPowerModeEnabled,
                      monitor.currentPath.status == .satisfied, !monitor.currentPath.isConstrained,
                      mobile || !monitor.currentPath.isExpensive else { return }
                let remaining = wakeDeadline.map { ContinuousClock.now.duration(to: $0) }
                if let remaining {
                    guard app.isBackgrounded, remaining > .zero else { return }
                } else if !app.isSceneActive {
                    return
                }
                guard page.key != read.chat, self.recentPage(for: page.key, app: app) == page,
                      self.sessionsByKey[page.key]?.hasActiveRun != true
                else {
                    self.recentBatch?.pages.removeFirst()
                    continue
                }
                let started = ContinuousClock.now
                let request = OpenClawChatGatewayRequests.history(
                    sessionKey: page.key, agentID: page.agentID, limit: mobile ? 10 : 20, maxBytes: 32 * 1024)
                let timeout = remaining.map { duration in
                    let parts = duration.components
                    return min(request.timeoutMs, Double(parts.seconds) * 1000 + Double(parts.attoseconds) / 1e15)
                } ?? request.timeoutMs
                let history: OpenClawChatHistoryPayload
                do {
                    history = try await app.operatorSession.request(
                        method: request.method,
                        params: request.params,
                        timeoutMs: timeout,
                        ifCurrentRoute: route,
                        as: OpenClawChatHistoryPayload.self)
                } catch let error as GatewayResponseError
                    where error.code == "FORBIDDEN" || error.code == "NOT_FOUND"
                {
                    try await store.discardRecentPage(page)
                    guard !Task.isCancelled, self.recentBatch?.pages.first == page else { return }
                    self.recentBatch?.pages.removeFirst()
                    continue
                }
                guard !Task.isCancelled, self.recentChatRead(app: app) == read,
                      self.recentPage(for: page.key, app: app) == page else { return }
                await store.saveRecentPage(page, history: history)
                guard !Task.isCancelled, self.recentBatch?.pages.first == page else { return }
                self.recentBatch?.pages.removeFirst()
                if ContinuousClock.now - started > .seconds(2) { return }
            }
        } catch { return }
    }

    private func recentPages(_ read: RecentChatRead, app: NodeAppModel) -> [OpenClawChatRecentPage] {
        let sections = Self.sections(
            sessions: self.sessions,
            query: "",
            currentSessionKey: read.chat,
            mainSessionKey: app.mainSessionKey,
            activeAgentID: read.owner.agentID,
            groups: [],
            rosterIsComplete: true,
            sessionRoutingContract: app.chatSessionRoutingContract,
            personalPins: app.displayedSidebarPins)
        let layout = RootSidebar.sessionLayout(sections)
        let recent = ChatSessionSidebarModel.recentRoots(in: layout.sections, limit: RootSidebar.recentSessionCap)
        let ordered = layout.pinnedNodes + recent.filter { $0.session.unread == true } +
            recent.filter { $0.session.unread != true }
        return ordered.compactMap { node -> OpenClawChatRecentPage? in
            guard node.id != read.chat, node.session.hasActiveRun != true else { return nil }
            return self.recentPage(for: node.id, app: app)
        }
    }
}
