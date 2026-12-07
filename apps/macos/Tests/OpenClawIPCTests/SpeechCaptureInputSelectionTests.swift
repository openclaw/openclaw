import Testing
@testable import OpenClaw

struct SpeechCaptureInputSelectionTests {
    private let available: Set<String> = ["built-in", "desk-mic"]

    private func resolve(_ selectedUID: String?, available: Set<String>? = nil) -> AudioInputDeviceResolution {
        AudioInputDeviceSelectionResolver.resolve(
            selectedUID: selectedUID,
            availableUIDs: available ?? self.available,
            defaultUID: "built-in")
    }

    @Test func `selected input is bound instead of the system default`() {
        let selection = self.resolve("desk-mic")
        #expect(selection.shouldBindSelectedDevice)
        #expect(selection.resolvedUID == "desk-mic")
    }

    @Test func `engine built for the system default is replaced when another input is selected`() {
        #expect(SpeechCaptureResources.needsNewEngine(boundInputUID: "built-in", for: self.resolve("desk-mic")))
    }

    @Test func `engine bound to the selected input is reused`() {
        #expect(!SpeechCaptureResources.needsNewEngine(boundInputUID: "desk-mic", for: self.resolve("desk-mic")))
        #expect(!SpeechCaptureResources.needsNewEngine(boundInputUID: "built-in", for: self.resolve(nil)))
    }

    @Test func `missing selected input falls back to the default and replaces its engine`() {
        let selection = self.resolve("desk-mic", available: ["built-in"])
        #expect(!selection.shouldBindSelectedDevice)
        #expect(selection.resolvedUID == "built-in")
        #expect(SpeechCaptureResources.needsNewEngine(boundInputUID: "desk-mic", for: selection))
    }
}
