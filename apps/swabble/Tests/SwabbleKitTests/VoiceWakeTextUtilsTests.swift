import SwabbleKit
import Testing

struct VoiceWakeTextUtilsTests {
    @Test func `trims after trigger keeps post speech`() {
        let triggers = ["claude", "openclaw"]
        let text = "hey Claude how are you"
        #expect(VoiceWakeTextUtils.trimmedAfterTrigger(text, triggers: triggers) == "how are you")
    }

    @Test func `trims after trigger returns original when no trigger`() {
        let triggers = ["claude"]
        let text = "good morning friend"
        #expect(VoiceWakeTextUtils.trimmedAfterTrigger(text, triggers: triggers) == text)
    }

    @Test func `trims after first matching trigger`() {
        let triggers = ["buddy", "claude"]
        let text = "hello buddy this is after trigger claude also here"
        #expect(VoiceWakeTextUtils
            .trimmedAfterTrigger(text, triggers: triggers) == "this is after trigger claude also here")
    }

    @Test func `has content after trigger false when only trigger`() {
        let triggers = ["openclaw"]
        let text = "hey openclaw"
        #expect(VoiceWakeTextUtils.trimmedAfterTrigger(text, triggers: triggers).isEmpty)
    }

    @Test func `has content after trigger true when speech continues`() {
        let triggers = ["claude"]
        let text = "claude write a note"
        #expect(!VoiceWakeTextUtils.trimmedAfterTrigger(text, triggers: triggers).isEmpty)
    }

    @Test func `trigger only allows filler before trigger`() {
        let triggers = ["openclaw"]
        let text = "uh openclaw"
        #expect(VoiceWakeTextUtils.isTriggerOnly(
            transcript: text,
            triggers: triggers,
            trimWake: VoiceWakeTextUtils.trimmedAfterTrigger))
    }

    @Test func `trigger only rejects trailing wake word mentions in ordinary speech`() {
        let triggers = ["openclaw"]
        let text = "tell me about openclaw"
        #expect(!VoiceWakeTextUtils.isTriggerOnly(
            transcript: text,
            triggers: triggers,
            trimWake: VoiceWakeTextUtils.trimmedAfterTrigger))
    }

    @Test func `matched trigger finds trigger not at transcript start`() {
        let triggers = ["openclaw"]
        let text = "uh openclaw"
        #expect(VoiceWakeTextUtils.matchedTriggerWord(transcript: text, triggers: triggers) == "openclaw")
    }

    @Test func `matched trigger rejects larger word suffix matches`() {
        let triggers = ["computer"]
        let text = "uh computers"
        #expect(VoiceWakeTextUtils.matchedTriggerWord(transcript: text, triggers: triggers) == nil)
    }

    @Test func `matched trigger prefers most specific overlapping phrase`() {
        let triggers = ["openclaw", "hey openclaw"]
        let text = "hey openclaw"
        #expect(VoiceWakeTextUtils.matchedTriggerWord(transcript: text, triggers: triggers) == "hey openclaw")
    }

    @Test func `matched trigger handles width insensitive forms without whitespace tokens`() {
        let triggers = ["openclaw"]
        let text = "ＯｐｅｎＣｌａｗ"
        #expect(VoiceWakeTextUtils.matchedTriggerWord(transcript: text, triggers: triggers) == "openclaw")
    }

    @Test func `matched trigger handles chinese forms without whitespace tokens`() {
        let triggers = ["小爪"]
        let text = "嘿小爪"
        #expect(VoiceWakeTextUtils.matchedTriggerWord(transcript: text, triggers: triggers) == "小爪")
    }

    @Test func `trims after chinese trigger keeps post speech`() {
        let triggers = ["小爪", "openclaw"]
        let text = "嘿 小爪 帮我打开设置"
        #expect(VoiceWakeTextUtils.trimmedAfterTrigger(text, triggers: triggers) == "帮我打开设置")
    }

    @Test func `trims after trigger handles width insensitive forms`() {
        let triggers = ["openclaw"]
        let text = "ＯｐｅｎＣｌａｗ 请帮我"
        #expect(VoiceWakeTextUtils.trimmedAfterTrigger(text, triggers: triggers) == "请帮我")
    }

    @Test func `matched trigger trim slices at the accepted wake word and skips its punctuation`() {
        let trim = VoiceWakeTextUtils.trimmedAfterMatchedTrigger
        func command(_ text: String, _ triggers: [String]) -> String? {
            VoiceWakeTextUtils.textOnlyCommand(transcript: text, triggers: triggers, minCommandLength: 1, trimWake: trim)
        }
        #expect(command("Hey he turn on the lights", ["he"]) == "turn on the lights")
        #expect(command("Claude. What time is it?", ["claude"]) == "What time is it?")
        #expect(command("Claude.", ["claude"]) == nil)
        #expect(VoiceWakeTextUtils.isTriggerOnly(transcript: "Claude.", triggers: ["claude"], trimWake: trim))
    }
}
