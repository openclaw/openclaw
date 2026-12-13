import Foundation
import OpenClawProtocol

public enum GatewayPayloadDecoding {
    private struct Response<Value: Decodable & Sendable>: Decodable, Sendable {
        let payload: Value
    }

    static func decodeResponse<Value: Decodable & Sendable>(_ type: Value.Type, from data: Data) async throws -> Value {
        try await self.decode(Response<Value>.self, from: data).payload
    }

    /// Keep potentially large RPC responses off the caller's actor without detaching its task.
    @concurrent
    public static func decode<T: Decodable & Sendable>(_ type: T.Type, from data: Data) async throws -> T {
        try Task.checkCancellation()
        let value = try JSONDecoder().decode(type, from: data)
        try Task.checkCancellation()
        return value
    }

    public static func decode<T: Decodable>(
        _ payload: AnyCodable,
        as _: T.Type = T.self) throws -> T
    {
        let encoder = JSONEncoder()
        // This JSON goes straight to the decoder. Keep slashes in large inline images unescaped.
        encoder.outputFormatting = .withoutEscapingSlashes
        let data = try encoder.encode(payload)
        return try JSONDecoder().decode(T.self, from: data)
    }
}
