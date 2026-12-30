import Foundation

public struct OpenClawChatLaunchSnapshot: Sendable {
    public struct Target: Equatable, Sendable {
        public let sessionKey: String
        public let agentID: String?

        public init(sessionKey: String, agentID: String?) {
            self.sessionKey = sessionKey
            self.agentID = agentID
        }
    }

    public let gatewayID: String
    public let routing: OpenClawChatSessionRoutingIdentity
    public let agents: [OpenClawChatCachedAgentIdentity]
    public let target: Target
    public let transcript: [OpenClawChatMessage]
}

extension OpenClawClientDatabases {
    public func chatLaunchSnapshot(
        gatewayID: String,
        target: (OpenClawChatSessionRoutingIdentity) -> OpenClawChatLaunchSnapshot.Target) async
        -> OpenClawChatLaunchSnapshot?
    {
        let store = self.store(gatewayID: gatewayID)
        guard !Task.isCancelled, !self.hasPendingGatewayRemoval(gatewayID: gatewayID),
              let routing = self.loadSessionRoutingIdentity(gatewayID: gatewayID) else { return nil }
        let target = target(routing)
        let transcript = await store.loadTranscript(
            sessionKey: target.sessionKey,
            agentID: OpenClawChatViewModel.transcriptCacheAgentID(
                sessionKey: target.sessionKey,
                agentID: target.agentID))
        guard !Task.isCancelled else { return nil }
        let agents = await store.loadCancellableAgentIdentities()
        guard !Task.isCancelled else { return nil }
        return OpenClawChatLaunchSnapshot(
            gatewayID: gatewayID,
            routing: routing,
            agents: agents,
            target: target,
            transcript: transcript)
    }
}
