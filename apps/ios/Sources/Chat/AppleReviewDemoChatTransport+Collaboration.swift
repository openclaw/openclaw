import Foundation
import OpenClawChatUI

/// Answers for the shared chat fixture's multiplayer requests. Screenshots and UI tests only.
extension LocalFixtureChatStore {
    static var collaborationMethods: Set<String> {
        Set(self.collaborationAnswers.keys)
    }

    /// One entry per Gateway method the fixture answers.
    private static var collaborationAnswers: [String: @Sendable (OpenClawChatGatewayRequest) throws -> Data] {
        [:]
    }

    func collaborationResponse(_ request: OpenClawChatGatewayRequest) throws -> Data {
        guard let answer = Self.collaborationAnswers[request.method] else { throw URLError(.unsupportedURL) }
        return try answer(request)
    }
}
