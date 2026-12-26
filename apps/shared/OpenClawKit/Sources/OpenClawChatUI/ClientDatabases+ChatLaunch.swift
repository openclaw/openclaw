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
        target: (OpenClawChatSessionRoutingIdentity) -> OpenClawChatLaunchSnapshot
            .Target) -> OpenClawChatLaunchSnapshot?
    {
        guard !self.hasPendingGatewayRemoval(gatewayID: gatewayID),
              let routing = self.loadSessionRoutingIdentity(gatewayID: gatewayID) else { return nil }
        let target = target(routing)
        return OpenClawChatLaunchSnapshot(
            gatewayID: gatewayID,
            routing: routing,
            agents: OpenClawChatSQLiteTranscriptCache.agentIdentities(in: self, gatewayID: gatewayID),
            target: target,
            transcript: OpenClawChatSQLiteTranscriptCache.transcript(in: self, gatewayID: gatewayID, target: target))
    }
}
