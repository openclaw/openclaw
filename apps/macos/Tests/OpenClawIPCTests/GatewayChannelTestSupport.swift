import Foundation
import OpenClawKit
import Testing

extension GatewayTestWebSocketSession {
    func identityFreeOperatorChannel(
        pushHandler: (@Sendable (GatewayPush, UInt64) async -> Void)? = nil,
        disconnectHandler: (@Sendable (String, UInt64) async -> Void)? = nil) throws -> GatewayChannelActor
    {
        try GatewayChannelActor(
            url: #require(URL(string: "ws://example.invalid")),
            token: nil,
            session: WebSocketSessionBox(session: self),
            pushHandler: pushHandler,
            connectOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions,
            disconnectHandler: disconnectHandler)
    }
}
