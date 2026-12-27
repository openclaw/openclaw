import Foundation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol

/// The Gateway keeps one viewed-chats declaration per socket (`sessions.viewers.set` replaces it), while
/// several chat presentations may share that socket. Their chats are merged into the one declaration.
actor IOSChatSessionViewers {
    static let method = "sessions.viewers.set"
    /// packages/gateway-protocol/src/session-limits.ts: SESSION_VIEWER_PRESENCE_MAX_KEYS.
    static let maxKeys = 32

    private var owners: [UUID: OpenClawChatSessionTarget] = [:]
    private var declared: (route: GatewayNodeSessionRoute, params: [String: AnyCodable])?
    private var tail: Task<Void, Never>?

    func update(owner: UUID, target: OpenClawChatSessionTarget?, gateway: GatewayNodeSession) async {
        let previous = self.tail
        let task = Task {
            _ = await previous?.value
            self.owners[owner] = target
            guard let route = await gateway.currentRoute(),
                  await gateway.supportsServerMethod(Self.method, ifCurrentRoute: route) == true
            else {
                self.declared = nil
                return
            }
            let params = Self.params(for: Array(self.owners.values))
            if let declared, declared.route == route, declared.params == params { return }
            do {
                _ = try await gateway.request(
                    method: Self.method,
                    params: params,
                    timeoutMs: Double(NativeTimeouts.milliseconds("ios.chat.viewerUpdate", default: 10000)),
                    ifCurrentRoute: route)
                self.declared = (route, params)
            } catch {
                // Presence is optional: a later change or the next connection declares again.
                self.declared = nil
            }
        }
        self.tail = task
        await task.value
    }

    /// ui/src/lib/session-viewer-presence.ts: sorted unique keys; the agent only scopes bare keys.
    static func params(for targets: [OpenClawChatSessionTarget]) -> [String: AnyCodable] {
        let keys = Array(Set(targets.map { $0.sessionKey.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty })).sorted().prefix(Self.maxKeys)
        var params: [String: AnyCodable] = ["sessionKeys": AnyCodable(Array(keys))]
        let bareAgent = targets.first { !$0.sessionKey.lowercased().hasPrefix("agent:") }?.agentID
        if let agentID = bareAgent?.trimmingCharacters(in: .whitespacesAndNewlines), !agentID.isEmpty {
            params["agentId"] = AnyCodable(agentID)
        }
        return params
    }
}
