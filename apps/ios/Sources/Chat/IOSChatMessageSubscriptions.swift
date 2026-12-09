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

    func update(owner: UUID, target: OpenClawChatSessionTarget?, gateway: GatewayNodeSession) async throws {
        let previous = self.tail
        let task = Task {
            _ = await previous?.result
            self.owners[owner] = target
            guard let route = await gateway.currentRoute() else {
                self.route = nil
                self.subscribed.removeAll()
                if target != nil { throw URLError(.notConnectedToInternet) }
                return
            }
            if self.route != route {
                self.route = route
                self.subscribed.removeAll()
            }
            let desired = Set(self.owners.values)
            // Attach before retiring: the visible chat must receive its events even if release fails.
            for scope in desired.subtracting(self.subscribed) {
                let request = OpenClawChatGatewayRequests.subscribeSessionMessages(
                    sessionKey: scope.sessionKey, agentID: scope.agentID)
                if await Self.mayReceiveApprovals(gateway: gateway, route: route) {
                    let withApprovals = OpenClawChatGatewayRequest(
                        method: request.method,
                        params: request.params.merging(["includeApprovals": AnyCodable(true)]) { _, new in new },
                        timeoutMs: request.timeoutMs)
                    // An older Gateway refuses the option for people who don't review; subscribe without it.
                    if let data = try? await gateway.request(withApprovals, ifCurrentRoute: route) {
                        self.subscribed.insert(scope)
                        await Self.replayOwnTurnApprovals(data, gateway: gateway, route: route)
                        continue
                    }
                }
                _ = try await gateway.request(request, ifCurrentRoute: route)
                self.subscribed.insert(scope)
            }
            for scope in self.subscribed.subtracting(desired) {
                let subscription = OpenClawChatGatewayRequests.subscribeSessionMessages(
                    sessionKey: scope.sessionKey, agentID: scope.agentID)
                _ = try await gateway.request(
                    method: "sessions.messages.unsubscribe",
                    params: subscription.params,
                    timeoutMs: subscription.timeoutMs,
                    ifCurrentRoute: route)
                self.subscribed.remove(scope)
            }
        }
        self.tail = task
        try await task.value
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
