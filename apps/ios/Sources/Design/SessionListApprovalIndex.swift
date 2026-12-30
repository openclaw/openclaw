import OpenClawChatUI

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

    @MainActor
    final class Snapshot {
        let requests: [OpenClawChatAttentionRequest]
        let matches: [Target: Int]
        private let mainSessionKey: String
        private let defaultAgentID: String?
        private let routingContract: String?
        private var previousTargets: Set<Target>?
        private var hasUncoveredApproval = false

        init(
            requests: [OpenClawChatAttentionRequest] = [],
            matches: [Target: Int] = [:],
            mainSessionKey: String = "",
            defaultAgentID: String? = nil,
            routingContract: String? = nil)
        {
            self.requests = requests
            self.matches = matches
            self.mainSessionKey = mainSessionKey
            self.defaultAgentID = defaultAgentID
            self.routingContract = routingContract
        }

        subscript(_ session: OpenClawChatSessionEntry) -> OpenClawChatAttentionRequest? {
            guard let i = self.matches[Target(session)] else { return nil }
            return self.requests[i]
        }

        func hasApprovalOutsideNeedsYou(in section: SessionListSection?) -> Bool {
            let targets = Set(section?.sessions.map(Target.init) ?? [])
            if targets == self.previousTargets { return self.hasUncoveredApproval }
            let firstMatches = targets.compactMap { target -> (Target, Int)? in
                guard let i = self.matches[target] else { return nil }
                return (target, i)
            }
            let covered = Set(firstMatches.map(\.1))
            let uncovered = self.requests.enumerated().contains { i, request in
                guard let source = request.sessionKey, !covered.contains(i) else { return false }
                return !firstMatches.contains { target, first in
                    first < i && ChatSessionSidebarModel.attentionSourceMatchesSession(
                        source: source,
                        sourceAgentID: request.agentID,
                        sessionKey: target.key,
                        mainSessionKey: self.mainSessionKey,
                        agentID: target.agentID ?? self.defaultAgentID,
                        sessionRoutingContract: self.routingContract)
                }
            }
            self.previousTargets = targets
            self.hasUncoveredApproval = uncovered
            return uncovered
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
    private var snapshot = Snapshot()

    func resolve(
        _ requests: [OpenClawChatAttentionRequest],
        sessions: [OpenClawChatSessionEntry],
        mainSessionKey: String,
        defaultAgentID: String?,
        routingContract: String?) -> Snapshot
    {
        guard !requests.isEmpty else {
            self.previous = nil
            if !self.snapshot.requests.isEmpty { self.snapshot = Snapshot() }
            return self.snapshot
        }
        let inputs = Inputs(
            requests: requests,
            targets: sessions.map(Target.init),
            mainSessionKey: mainSessionKey,
            defaultAgentID: defaultAgentID,
            routingContract: routingContract)
        if inputs != self.previous {
            var matches: [Target: Int] = [:]
            for target in inputs.targets {
                matches[target] = requests.firstIndex { request in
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
            self.snapshot = Snapshot(
                requests: requests,
                matches: matches,
                mainSessionKey: mainSessionKey,
                defaultAgentID: defaultAgentID,
                routingContract: routingContract)
            self.previous = inputs
        }
        return self.snapshot
    }
}
