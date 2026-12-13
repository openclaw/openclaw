import SwabbleKit
import Testing
@testable import OpenClaw

struct VoiceWakeRuntimeTests {
    @Test(arguments: ["hey openclaw", "tell me about openclaw"])
    func `diagnostic trigger only fallback rejects trailing mentions`(transcript: String) {
        let match = VoiceWakeRecognitionDebugSupport.triggerOnlyFallbackMatch(
            transcript: transcript,
            triggers: ["openclaw"],
            trimWake: WakeWordGate.stripWake)
        if transcript == "hey openclaw" {
            #expect(match?.command == "")
            #expect(match?.trigger == "openclaw")
        } else {
            #expect(match == nil)
        }
    }

    @Test func `text only fallback populates matched trigger`() {
        let transcript = "hey openclaw do thing"
        let config = WakeWordGateConfig(triggers: ["openclaw"], minCommandLength: 1)
        let match = VoiceWakeRecognitionDebugSupport.textOnlyFallbackMatch(
            transcript: transcript,
            triggers: ["openclaw"],
            config: config,
            trimWake: VoiceWakeTextUtils.trimmedAfterTrigger)
        #expect(match?.trigger == "openclaw")
    }

    @Test func `text only fallback keeps the first trigger phrase when later words match another trigger`() {
        let transcript = "openclaw tell me about computer vision"
        let config = WakeWordGateConfig(triggers: ["openclaw", "computer"], minCommandLength: 1)
        let match = VoiceWakeRecognitionDebugSupport.textOnlyFallbackMatch(
            transcript: transcript,
            triggers: ["openclaw", "computer"],
            config: config,
            trimWake: VoiceWakeTextUtils.trimmedAfterTrigger)
        #expect(match?.trigger == "openclaw")
    }

    @Test func `text only fallback rejects filler prefixed larger word suffix matches`() {
        let transcript = "uh computers"
        let config = WakeWordGateConfig(triggers: ["computer"], minCommandLength: 1)
        let match = VoiceWakeRecognitionDebugSupport.textOnlyFallbackMatch(
            transcript: transcript,
            triggers: ["computer"],
            config: config,
            trimWake: VoiceWakeTextUtils.trimmedAfterTrigger)
        #expect(match == nil)
    }
}
