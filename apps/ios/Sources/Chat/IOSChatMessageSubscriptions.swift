import Foundation
import OpenClawChatUI
import OpenClawKit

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
}
