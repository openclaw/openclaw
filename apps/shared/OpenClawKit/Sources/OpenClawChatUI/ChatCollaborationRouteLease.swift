import Foundation

/// The current Gateway route for the chat's multiplayer requests (people, typing, suggestions,
/// sharing, mentions): the methods it advertises, who is signed in, and requests bound to it. A
/// lease from a replaced route fails instead of reaching the next Gateway.
public struct OpenClawChatCollaborationRouteLease: Sendable {
    public let routeID: UUID
    public let methods: Set<String>?
    /// The signed-in person's profile ID, when the Gateway names one.
    public let userID: String?
    public let isCurrent: @Sendable () async -> Bool
    private let send: @Sendable (OpenClawChatGatewayRequest) async throws -> Data

    public init(
        routeID: UUID,
        methods: Set<String>?,
        userID: String?,
        isCurrent: @escaping @Sendable () async -> Bool,
        send: @escaping @Sendable (OpenClawChatGatewayRequest) async throws -> Data)
    {
        self.routeID = routeID
        self.methods = methods
        self.userID = userID
        self.isCurrent = isCurrent
        self.send = send
    }

    public func supports(_ method: String) -> Bool {
        self.methods?.contains(method) == true
    }

    public func request<T: Decodable>(_ request: OpenClawChatGatewayRequest, as type: T.Type) async throws -> T {
        guard await self.isCurrent() else { throw CancellationError() }
        let data = try await self.send(request)
        guard await self.isCurrent() else { throw CancellationError() }
        return try JSONDecoder().decode(type, from: data)
    }
}
