import Foundation

/// The current Gateway route for the chat's multiplayer requests (people, typing, suggestions,
/// sharing, mentions): the methods it advertises, who is signed in, and requests bound to it. A
/// lease from a replaced route fails instead of reaching the next Gateway.
public struct OpenClawChatCollaborationRouteLease: Sendable {
    public let routeID: UUID
    public let methods: Set<String>?
    public let canWrite: Bool
    /// The signed-in person's profile ID, when the Gateway names one.
    public let userID: String?
    /// This connection's presence row: the roster leaves it out of the people viewing a chat.
    public let connectionID: String?
    /// More than one person can sign in to this Gateway. Nil when it doesn't say.
    public let hasMultiplePeople: Bool?
    public let hasOperatorWriteAccess: Bool
    public let isCurrent: @Sendable () async -> Bool
    private let send: @Sendable (OpenClawChatGatewayRequest) async throws -> Data

    public init(
        routeID: UUID,
        methods: Set<String>?,
        userID: String?,
        canWrite: Bool = false,
        connectionID: String? = nil,
        hasMultiplePeople: Bool? = nil,
        hasOperatorWriteAccess: Bool = false,
        isCurrent: @escaping @Sendable () async -> Bool,
        send: @escaping @Sendable (OpenClawChatGatewayRequest) async throws -> Data)
    {
        self.routeID = routeID
        self.methods = methods
        self.canWrite = canWrite
        self.userID = userID
        self.connectionID = connectionID
        self.hasMultiplePeople = hasMultiplePeople
        self.hasOperatorWriteAccess = hasOperatorWriteAccess
        self.isCurrent = isCurrent
        self.send = send
    }

    public func supports(_ method: String) -> Bool {
        self.methods?.contains(method) == true
    }

    /// The raw answer, for payloads another owner decodes.
    public func data(_ request: OpenClawChatGatewayRequest) async throws -> Data {
        guard await self.isCurrent() else { throw CancellationError() }
        let data = try await self.send(request)
        guard await self.isCurrent() else { throw CancellationError() }
        return data
    }

    public func request<T: Decodable>(_ request: OpenClawChatGatewayRequest, as type: T.Type) async throws -> T {
        guard await self.isCurrent() else { throw CancellationError() }
        let data = try await self.send(request)
        guard await self.isCurrent() else { throw CancellationError() }
        return try JSONDecoder().decode(type, from: data)
    }
}
