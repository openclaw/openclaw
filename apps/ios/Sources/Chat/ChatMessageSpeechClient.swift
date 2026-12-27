import Foundation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol

/// Backs the chat "Listen" action with the gateway `tts.speak` method, which
/// renders text with the operator's configured TTS provider chain.
enum ChatMessageSpeechClient {
    typealias Request = (_ method: String, _ paramsJSON: String?, _ timeoutMs: Int) async throws -> Data

    static func synthesize(
        text: String,
        gateway: GatewayNodeSession) async throws -> OpenClawChatSpeechClip
    {
        try await self.synthesize(text: text) { method, paramsJSON, timeoutMs in
            #if DEBUG
            if let response = try await ResourceTileFixture.speechResponse() { return response }
            #endif
            return try await gateway.request(
                method: method,
                paramsJSON: paramsJSON,
                timeoutMilliseconds: timeoutMs)
        }
    }

    static func synthesize(
        text: String,
        defaults: UserDefaults = .standard,
        request: Request) async throws -> OpenClawChatSpeechClip
    {
        let params = TtsSpeakParams(text: text)
        let paramsData = try JSONEncoder().encode(params)
        let paramsJSON = String(bytes: paramsData, encoding: .utf8)!
        let timeoutMs = NativeTimeouts.milliseconds("ios.chat.speech", default: 60000, defaults: defaults)
        let responseData = try await request("tts.speak", paramsJSON, timeoutMs)
        return try OpenClawChatGatewayPayloadCodec.decodeSpeechClip(responseData)
    }
}
