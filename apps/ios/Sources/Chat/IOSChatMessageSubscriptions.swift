import Foundation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol

/// The server stores message subscriptions on the operator socket, not on a SwiftUI presentation.
actor IOSChatMessageSubscriptions {
    private var owners: [UUID: OpenClawChatSessionTarget] = [:]
    private var route: GatewayNodeSessionRoute?
    private var subscribed: Set<OpenClawChatSessionTarget> = []
    private var unconfirmed: Set<OpenClawChatSessionTarget> = []
    private var refused: Set<OpenClawChatSessionTarget> = []
    private var tail: Task<Void, Error>?
    private var rejectsOpeningPage = false
    private var wanted: [UUID: OpenClawChatSessionTarget] = [:]
    private var openingReads: [UUID: OpeningRead] = [:]
    private var known: KnownRows?
    private var knownRowsRefusal: GatewayNodeSessionRoute?

    struct OpeningPageRequest {
        let cursor: String?
    }

    private struct KnownRows {
        let rows: OpenClawChatKnownHistoryRows
        let chat: OpenClawChatSessionTarget
        let route: GatewayNodeSessionRoute
    }

    private struct OpeningRead {
        var owner: UUID?
        let target: OpenClawChatSessionTarget
        let route: GatewayNodeSessionRoute
        let includesApprovals: Bool
        let known: OpenClawChatKnownHistoryRows?
        let response: Task<Data, any Error>
        let settled: Task<Void, Never>
        let waiting: AsyncStream<Void>
        let stopWaiting: @Sendable () -> Void
    }

    func acceptsKnownRows(route: GatewayNodeSessionRoute) -> Bool {
        self.knownRowsRefusal != route
    }

    func refuseKnownRows(route: GatewayNodeSessionRoute) {
        self.knownRowsRefusal = route
    }

    func knownRows(
        for target: OpenClawChatSessionTarget,
        route: GatewayNodeSessionRoute) -> OpenClawChatKnownHistoryRows?
    {
        self.known?.chat == Self.chat(target) && self.known?.route == route ? self.known?.rows : nil
    }

    func keep(
        _ rows: OpenClawChatKnownHistoryRows,
        for target: OpenClawChatSessionTarget,
        route: GatewayNodeSessionRoute)
    {
        self.known = KnownRows(rows: rows, chat: Self.chat(target), route: route)
    }

    /// Queued sends name the agent even when the key already does.
    private static func chat(_ target: OpenClawChatSessionTarget) -> OpenClawChatSessionTarget {
        let keyAgentID = OpenClawChatSessionKey.agentID(from: target.sessionKey)
        return OpenClawChatSessionTarget(
            sessionKey: target.sessionKey, agentID: keyAgentID?.lowercased() ?? target.agentID)
    }

    func needsAttach(_ target: OpenClawChatSessionTarget, gateway: GatewayNodeSession) async -> Bool {
        guard let current = await gateway.currentRoute() else { return false }
        return self.route != current || !self.subscribed.contains(target)
    }

    @discardableResult
    func update(
        owner: UUID,
        target: OpenClawChatSessionTarget?,
        gateway: GatewayNodeSession,
        openingPage: OpeningPageRequest? = nil) async throws -> OpenClawChatOpeningPage?
    {
        if self.wanted[owner] != target {
            self.wanted[owner] = target
            for (id, read) in self.openingReads where read.owner == owner {
                self.openingReads[id]?.owner = nil
                read.stopWaiting()
            }
        } else if let read = self.openingReads.values.first(where: { $0.owner == owner && $0.target == target }) {
            await read.settled.value
            guard self.wanted[owner] == target else { throw CancellationError() }
        }
        return try await self.attach(owner: owner, target: target, gateway: gateway, openingPage: openingPage)
    }

    private func attach(
        owner: UUID,
        target: OpenClawChatSessionTarget?,
        gateway: GatewayNodeSession,
        openingPage: OpeningPageRequest?,
        bundlesHistory: Bool = true,
        allowsApprovals: Bool = true) async throws -> OpenClawChatOpeningPage?
    {
        let previous = self.tail
        let attach = Task<OpeningRead?, Error> {
            _ = await previous?.result
            self.owners[owner] = target
            guard let route = await gateway.currentRoute() else {
                self.route = nil
                self.subscribed.removeAll()
                self.unconfirmed.removeAll()
                self.refused.removeAll()
                self.openingReads.removeAll()
                if target != nil { throw URLError(.notConnectedToInternet) }
                return nil
            }
            if self.route != route {
                self.route = route
                self.rejectsOpeningPage = false
                self.subscribed.removeAll()
                self.unconfirmed.removeAll()
                self.refused.removeAll()
                self.openingReads.removeAll()
            }
            var openingRead: OpeningRead?
            // Attach before retiring: the visible chat must receive its events even if release fails.
            let missing = Set(self.owners.values).subtracting(self.subscribed)
            for scope in missing.sorted(by: { first, _ in first == target })
                where scope == target || !self.openingReads.values.contains(where: { $0.target == scope })
            {
                self.refused.remove(scope)
                var params = OpenClawChatGatewayRequests.subscribeSessionMessages(
                    sessionKey: scope.sessionKey, agentID: scope.agentID).params
                if allowsApprovals, await Self.mayReceiveApprovals(gateway: gateway, route: route) {
                    params["includeApprovals"] = AnyCodable(true)
                }
                if bundlesHistory, let openingPage, scope == target, self.wanted[owner] == target,
                   !self.rejectsOpeningPage
                {
                    params["initialHistory"] = if let cursor = openingPage.cursor {
                        AnyCodable(["cursor": AnyCodable(cursor)])
                    } else {
                        AnyCodable([
                            "maxBytes": AnyCodable(IOSGatewayChatTransport.historyPageMaxBytes),
                            "knownState": OpenClawChatKnownHistoryRows.requestState(
                                self.knownRows(for: scope, route: route)),
                        ])
                    }
                    openingRead = self.startOpeningRead(
                        owner: owner, target: scope, params: params, gateway: gateway, route: route)
                    continue
                }
                do {
                    try await self.subscribe(scope, params: params, gateway: gateway, route: route)
                } catch {
                    self.refused.insert(scope)
                    if scope == target { throw error }
                }
            }
            return openingRead
        }
        // Keep the next switch behind cleanup, but let this chat use its opening page immediately.
        let release = Task {
            _ = await attach.result
            try await self.retireUnused(gateway: gateway)
        }
        self.tail = release
        if openingPage == nil {
            _ = try await attach.value
            do {
                try await release.value
            } catch {
                guard let target, self.subscribed.contains(target) else { throw error }
            }
            return nil
        }
        if let read = try await attach.value {
            return try await Task {
                try await self.finishOpeningRead(read, owner: owner, gateway: gateway, openingPage: openingPage)
            }.value
        }
        return nil
    }

    private func subscribe(
        _ scope: OpenClawChatSessionTarget,
        params: [String: AnyCodable],
        gateway: GatewayNodeSession,
        route: GatewayNodeSessionRoute) async throws
    {
        let request = OpenClawChatGatewayRequests.subscribeSessionMessages(
            sessionKey: scope.sessionKey, agentID: scope.agentID)
        var params = params
        let data: Data
        do {
            data = try await gateway.request(
                method: request.method,
                params: params,
                timeoutMs: request.timeoutMs,
                ifCurrentRoute: route)
        } catch {
            guard params.removeValue(forKey: "includeApprovals") != nil else { throw error }
            data = try await gateway.request(
                method: request.method,
                params: params,
                timeoutMs: request.timeoutMs,
                ifCurrentRoute: route)
        }
        self.subscribed.insert(scope)
        if params["includeApprovals"] != nil {
            await Self.replayOwnTurnApprovals(data, gateway: gateway, route: route)
        }
    }

    private func startOpeningRead(
        owner: UUID,
        target: OpenClawChatSessionTarget,
        params: [String: AnyCodable],
        gateway: GatewayNodeSession,
        route: GatewayNodeSessionRoute) -> OpeningRead
    {
        let id = UUID()
        let (waiting, continuation) = AsyncStream.makeStream(of: Void.self)
        let response = Task {
            try await gateway.request(
                method: "sessions.messages.subscribe",
                params: params,
                timeoutMs: Double(IOSGatewayChatTransport.transcriptTimeoutMs),
                ifCurrentRoute: route)
        }
        let settled = Task {
            let result = await response.result
            defer {
                continuation.yield()
                continuation.finish()
            }
            guard let read = self.openingReads.removeValue(forKey: id) else { return }
            switch result {
            case .success:
                self.subscribed.insert(target)
            case let .failure(error):
                self.unconfirmed.insert(target)
                if read.owner == nil || !Self.retriesWithoutOpeningPage(read, after: error) {
                    self.refused.insert(target)
                }
            }
            let previous = self.tail
            self.tail = Task {
                _ = await previous?.result
                try await self.retireUnused(gateway: gateway)
            }
        }
        let read = OpeningRead(
            owner: owner,
            target: target,
            route: route,
            includesApprovals: params["includeApprovals"] != nil,
            known: self.knownRows(for: target, route: route),
            response: response,
            settled: settled,
            waiting: waiting,
            stopWaiting: { continuation.finish() })
        self.openingReads[id] = read
        return read
    }

    private func finishOpeningRead(
        _ read: OpeningRead,
        owner: UUID,
        gateway: GatewayNodeSession,
        openingPage: OpeningPageRequest?) async throws -> OpenClawChatOpeningPage?
    {
        var waiting = read.waiting.makeAsyncIterator()
        guard await waiting.next() != nil, self.wanted[owner] == read.target else { throw CancellationError() }
        let data: Data
        do {
            data = try await read.response.value
        } catch {
            guard Self.retriesWithoutOpeningPage(read, after: error),
                  await gateway.currentRoute() == read.route else { throw error }
            let refused = Self.rejectsOpeningPage(error)
            if refused { self.rejectsOpeningPage = true }
            return try await self.attach(
                owner: owner,
                target: read.target,
                gateway: gateway,
                openingPage: openingPage,
                bundlesHistory: false,
                allowsApprovals: refused)
        }
        if read.includesApprovals {
            await Self.replayOwnTurnApprovals(data, gateway: gateway, route: read.route)
        }
        return {
            guard let response = Self.decodeOpeningPage(data)?.resolvingRows(from: read.known) else { return nil }
            if let rows = response.knownRows { await self.keep(rows, for: read.target, route: read.route) }
            guard let snapshot = Self.usableOpeningPage(response, cursor: openingPage?.cursor),
                  await gateway.currentRoute() == read.route
            else { return nil }
            return snapshot
        }
    }

    private static func rejectsOpeningPage(_ error: any Error) -> Bool {
        guard let refusal = error as? GatewayResponseError else { return false }
        return refusal.code == "INVALID_REQUEST" &&
            refusal.message == "invalid sessions.messages.subscribe params: " +
            "at root: unexpected property 'initialHistory'"
    }

    private static func retriesWithoutOpeningPage(_ read: OpeningRead, after error: any Error) -> Bool {
        read.includesApprovals || self.rejectsOpeningPage(error)
    }

    private func retireUnused(gateway: GatewayNodeSession) async throws {
        let desired = Set(self.owners.values)
        guard let route = self.route, desired.isSubset(of: self.subscribed.union(self.refused)) else { return }
        for scope in self.subscribed.union(self.unconfirmed).subtracting(desired) {
            try await self.unsubscribe(scope, gateway: gateway, route: route)
        }
    }

    private func unsubscribe(
        _ target: OpenClawChatSessionTarget,
        gateway: GatewayNodeSession,
        route: GatewayNodeSessionRoute) async throws
    {
        let subscription = OpenClawChatGatewayRequests.subscribeSessionMessages(
            sessionKey: target.sessionKey, agentID: target.agentID)
        _ = try await gateway.request(
            method: "sessions.messages.unsubscribe",
            params: subscription.params,
            timeoutMs: subscription.timeoutMs,
            ifCurrentRoute: route)
        self.subscribed.remove(target)
        self.unconfirmed.remove(target)
    }

    private static func decodeOpeningPage(_ data: Data) -> OpenClawChatHistoryPayload? {
        struct Response: Decodable {
            struct History: Decodable {
                let ok: Bool
                let payload: OpenClawChatHistoryPayload?
            }

            let subscribed: Bool
            let key: String
            let initialHistory: History?
        }
        guard let response = try? JSONDecoder().decode(Response.self, from: data), response.subscribed,
              let history = response.initialHistory, history.ok, let page = history.payload,
              page.kind != nil || page.sessionKey == response.key else { return nil }
        return page
    }

    private static func usableOpeningPage(
        _ page: OpenClawChatHistoryPayload,
        cursor: String?) -> OpenClawChatHistoryPayload?
    {
        if page.kind == "reset" { return cursor == nil ? nil : page }
        guard page.messages != nil else { return nil }
        if page.kind == "delta" { return cursor == nil ? nil : page }
        if page.inFlightRun != nil, page.deltaCursor == nil { return nil }
        return IOSGatewayChatTransport.clipsUnpageableHistory(page) ? nil : page
    }

    /// Reviewers, and signed-in people whose own turn may wait for the creator
    /// (ui/src/app/session-approval-access.ts).
    private static func mayReceiveApprovals(gateway: GatewayNodeSession, route: GatewayNodeSessionRoute) async -> Bool {
        guard let facts = await gateway.currentReactionAccess(ifCurrentRoute: route),
              facts.role?.trimmingCharacters(in: .whitespacesAndNewlines) == "operator" else { return false }
        let scopes = Set((facts.scopes ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) })
        return !scopes.isDisjoint(with: ["operator.approvals", "operator.admin"]) || facts.userID != nil
    }

    /// Your own turns already waiting when the chat opens arrive as the same events as later changes.
    private static func replayOwnTurnApprovals(
        _ data: Data,
        gateway: GatewayNodeSession,
        route: GatewayNodeSessionRoute) async
    {
        struct Response: Decodable {
            struct Replay: Decodable { let participantApprovals: [AnyCodable]? }
            let approvalReplay: Replay?
        }
        guard let approvals = (try? JSONDecoder().decode(Response.self, from: data))?.approvalReplay?
            .participantApprovals else { return }
        for approval in approvals {
            let frame = ["type": AnyCodable("event"), "event": AnyCodable("session.approval"), "payload": approval]
            guard let wire = try? JSONEncoder().encode(frame),
                  let event = try? JSONDecoder().decode(EventFrame.self, from: wire) else { continue }
            await gateway.deliverReplayedServerEvent(event, ifCurrentRoute: route)
        }
    }
}
