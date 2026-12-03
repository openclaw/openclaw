import OpenClawChatUI

/// Memoizes only display matches. Approving or rejecting a request still goes through the inbox owner.
@MainActor
final class SessionListApprovalIndex {
    struct Target: Hashable {
        let key: String
        let agentID: String?

        init(_ session: OpenClawChatSessionEntry) {
            self.key = session.key
            self.agentID = session.agentId
        }
    }

    struct Snapshot {
        var requests: [OpenClawChatAttentionRequest] = []
        var matches: [Target: Int] = [:]

        subscript(_ session: OpenClawChatSessionEntry) -> OpenClawChatAttentionRequest? {
            guard !self.matches.isEmpty, let i = self.matches[Target(session)] else { return nil }
            return self.requests[i]
        }
    }

    private struct Inputs: Equatable {
        let requests: [OpenClawChatAttentionRequest]
        let targets: [Target]
        let mainSessionKey: String
        let defaultAgentID: String?
        let routingContract: String?
    }

    private var previous: Inputs?
    private var matches: [Target: Int] = [:]

    func resolve(
        _ requests: [OpenClawChatAttentionRequest],
        sessions: [OpenClawChatSessionEntry],
        mainSessionKey: String,
        defaultAgentID: String?,
        routingContract: String?) -> Snapshot
    {
        guard !requests.isEmpty else {
            self.previous = nil
            if !self.matches.isEmpty { self.matches = [:] }
            return Snapshot()
        }
        let inputs = Inputs(
            requests: requests,
            targets: sessions.map(Target.init),
            mainSessionKey: mainSessionKey,
            defaultAgentID: defaultAgentID,
            routingContract: routingContract)
        if inputs != self.previous {
            self.matches = [:]
            for target in inputs.targets {
                self.matches[target] = requests.firstIndex { request in
                    guard let source = request.sessionKey else { return false }
                    return ChatSessionSidebarModel.attentionSourceMatchesSession(
                        source: source,
                        sourceAgentID: request.agentID,
                        sessionKey: target.key,
                        mainSessionKey: mainSessionKey,
                        agentID: target.agentID ?? defaultAgentID,
                        sessionRoutingContract: routingContract)
                }
            }
            self.previous = inputs
        }
        return Snapshot(requests: requests, matches: self.matches)
    }
}
