import OpenClawProtocol

extension GatewayConnection {
    func agentsList(timeoutMs: Double = AppTimeouts
        .rpc("macos.gateway.agents", default: 15000)) async throws -> AgentsListResult
    {
        try await self.requestDecoded(method: .agentsList, timeoutMs: timeoutMs)
    }
}
