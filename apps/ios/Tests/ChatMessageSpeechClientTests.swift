import Foundation
import OpenClawChatUI
import OpenClawProtocol
import Testing
@testable import OpenClaw

@Suite("Chat message speech client")
struct ChatMessageSpeechClientTests {
    @Test(arguments: [nil, -1, 57, 120_001] as [Int?])
    func `requests tts speak and preserves playback metadata`(_ configured: Int?) async throws {
        let suite = "ChatMessageSpeechClientTests-\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        if let configured { defaults.set(["ios.chat.speech": configured], forKey: "timeouts") }
        let expectedAudio = Data([1, 2, 3])
        var requestedMethod: String?
        var requestedParams: TtsSpeakParams?
        var requestedTimeout: Int?

        let clip = try await ChatMessageSpeechClient.synthesize(text: "Read this", defaults: defaults) {
            method,
            paramsJSON,
            timeoutMs in
            requestedMethod = method
            requestedTimeout = timeoutMs
            requestedParams = try JSONDecoder().decode(
                TtsSpeakParams.self,
                from: Data((paramsJSON ?? "").utf8))
            return try JSONEncoder().encode(TtsSpeakResult(
                audiobase64: expectedAudio.base64EncodedString(),
                provider: "openai",
                outputformat: "mp3",
                mimetype: "audio/mpeg",
                fileextension: ".mp3"))
        }

        #expect(requestedMethod == "tts.speak")
        #expect(requestedParams?.text == "Read this")
        #expect(requestedTimeout == (configured.flatMap { $0 > 0 ? $0 : nil } ?? 60000))
        #expect(clip == OpenClawChatSpeechClip(
            data: expectedAudio,
            outputFormat: "mp3",
            mimeType: "audio/mpeg",
            fileExtension: ".mp3"))
    }
}
