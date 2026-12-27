import Foundation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol

/// The server stores message subscriptions on the operator socket, not on a SwiftUI presentation.
actor IOSChatMessageSubscriptions {
    private var owners: [UUID: OpenClawChatSessionTarget] = [:]
    private var route: GatewayNodeSessionRoute?
    private var subscribed: Set<OpenClawChatSessionTarget> = []
    private var tail: Task<Void, Error>?
    private var rejectsOpeningPage = false
    private var wanted: [UUID: OpenClawChatSessionTarget] = [:]
    private var openingRead: (owner: UUID, target: OpenClawChatSessionTarget, abandon: () -> Void)?

    struct OpeningPageRequest {
        let cursor: String?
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
        self.wanted[owner] = target
        if let openingRead, openingRead.owner == owner, openingRead.target != target {
            openingRead.abandon()
        }
        let previous = self.tail
        let attach = Task<(page: OpenClawChatOpeningPage?, retired: Set<OpenClawChatSessionTarget>), Error> {
            _ = await previous?.result
            self.owners[owner] = target
            guard let route = await gateway.currentRoute() else {
                self.route = nil
                self.subscribed.removeAll()
                if target != nil { throw URLError(.notConnectedToInternet) }
                return (nil, [])
            }
            if self.route != route {
                self.route = route
                self.rejectsOpeningPage = false
                self.subscribed.removeAll()
            }
            var page: OpenClawChatOpeningPage?
            let desired = Set(self.owners.values)
            // Attach before retiring: the visible chat must receive its events even if release fails.
            for scope in desired.subtracting(self.subscribed) {
                let request = OpenClawChatGatewayRequests.subscribeSessionMessages(
                    sessionKey: scope.sessionKey, agentID: scope.agentID)
                let approvals = await Self.mayReceiveApprovals(gateway: gateway, route: route)
                var params = request.params
                if approvals { params["includeApprovals"] = AnyCodable(true) }
                var bundled = openingPage != nil && scope == target && self.wanted[owner] == target &&
                    !self.rejectsOpeningPage
                if bundled {
                    params["initialHistory"] = if let cursor = openingPage?.cursor {
                        AnyCodable(["cursor": AnyCodable(cursor)])
                    } else {
                        AnyCodable(["maxBytes": AnyCodable(IOSGatewayChatTransport.historyPageMaxBytes)])
                    }
                }
                let data: Data
                while true {
                    do {
                        data = if bundled {
                            try await self.readOpeningPage(
                                owner: owner, target: scope, params: params, gateway: gateway, route: route)
                        } else {
                            try await gateway.request(
                                method: request.method,
                                params: params,
                                timeoutMs: request.timeoutMs,
                                ifCurrentRoute: route)
                        }
                        break
                    } catch let error as CancellationError where bundled {
                        throw error
                    } catch {
                        if bundled, let refusal = error as? GatewayResponseError, refusal.code == "INVALID_REQUEST",
                           refusal.message == "invalid sessions.messages.subscribe params: " +
                           "at root: unexpected property 'initialHistory'"
                        {
                            self.rejectsOpeningPage = true
                            params.removeValue(forKey: "initialHistory")
                            bundled = false
                        } else if params.removeValue(forKey: "includeApprovals") != nil {
                            params.removeValue(forKey: "initialHistory")
                            bundled = false
                        } else {
                            throw error
                        }
                    }
                }
                self.subscribed.insert(scope)
                if params["includeApprovals"] != nil {
                    await Self.replayOwnTurnApprovals(data, gateway: gateway, route: route)
                }
                if bundled {
                    page = {
                        guard let snapshot = Self.decodeOpeningPage(data, cursor: openingPage?.cursor),
                              await gateway.currentRoute() == route
                        else { return nil }
                        return snapshot
                    }
                }
            }
            return (page, self.subscribed.subtracting(desired))
        }
        // Keep the next switch behind cleanup, but let this chat use its opening page immediately.
        let release = Task {
            let retired = try await attach.value.retired
            guard let route = self.route else { return }
            for scope in retired {
                try await self.unsubscribe(scope, gateway: gateway, route: route)
            }
        }
        self.tail = release
        let page = try await attach.value.page
        if openingPage != nil { return page }
        try await release.value
        return nil
    }

    private func readOpeningPage(
        owner: UUID,
        target: OpenClawChatSessionTarget,
        params: [String: AnyCodable],
        gateway: GatewayNodeSession,
        route: GatewayNodeSessionRoute) async throws -> Data
    {
        let (results, continuation) = AsyncStream.makeStream(of: Result<Data, any Error>.self)
        let request = Task {
            do {
                try await continuation.yield(.success(gateway.request(
                    method: "sessions.messages.subscribe",
                    params: params,
                    timeoutMs: Double(IOSGatewayChatTransport.transcriptTimeoutMs),
                    ifCurrentRoute: route)))
            } catch {
                continuation.yield(.failure(error))
            }
            continuation.finish()
        }
        self.openingRead = (owner, target, { continuation.finish() })
        defer { self.openingRead = nil }
        for await result in results {
            return try result.get()
        }
        Task {
            await request.value
            self.retireAbandoned(target, gateway: gateway, route: route)
        }
        throw CancellationError()
    }

    private func retireAbandoned(
        _ target: OpenClawChatSessionTarget,
        gateway: GatewayNodeSession,
        route: GatewayNodeSessionRoute)
    {
        let previous = self.tail
        self.tail = Task {
            _ = await previous?.result
            guard self.route == route, !self.owners.values.contains(target) else { return }
            try await self.unsubscribe(target, gateway: gateway, route: route)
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
    }

    private static func decodeOpeningPage(_ data: Data, cursor: String?) -> OpenClawChatHistoryPayload? {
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
              let history = response.initialHistory, history.ok, let page = history.payload else { return nil }
        if page.kind == "reset" { return cursor == nil ? nil : page }
        guard page.messages != nil else { return nil }
        if page.kind == "delta" { return cursor == nil ? nil : page }
        guard page.sessionKey == response.key else { return nil }
        if IOSGatewayChatTransport.requiresDefaultOpeningHistoryWindow(page) { return nil }
        return page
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
