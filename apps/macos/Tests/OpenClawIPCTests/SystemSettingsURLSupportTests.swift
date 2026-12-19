import OpenClawIPC
import Testing
@testable import OpenClaw

struct SystemSettingsURLSupportTests {
    @Test(arguments: [
        (Capability.microphone, "Microphone"),
        (.speechRecognition, "SpeechRecognition"),
        (.camera, "Camera"),
        (.location, "LocationServices"),
        (.accessibility, "Accessibility"),
        (.eventPosting, "Accessibility"),
        (.computerControl, "Accessibility"),
        (.canvas, "Accessibility"),
        (.screenRecording, "ScreenCapture"),
    ])
    func `explicit security links try the capability pane first`(capability: Capability, pane: String) {
        let security = "x-apple.systempreferences:com.apple.preference.security"
        let expected = ["\(security)?Privacy_\(pane)", security]
        #expect(SystemSettingsURLSupport.settingsCandidates(for: capability) == expected)
    }

    @Test func `notifications use their settings pane and the camera toggle stays in the app`() {
        #expect(SystemSettingsURLSupport.settingsCandidates(for: .notifications) == [
            "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
            "x-apple.systempreferences:com.apple.preference.notifications",
        ])
        #expect(SystemSettingsURLSupport.settingsCandidates(for: .cameraEnabled).isEmpty)
    }

    @Test(arguments: Capability.allCases)
    func `privacy recovery is limited to microphone, speech, camera, and location`(capability: Capability) {
        let privacy = SystemSettingsURLSupport.privacySettingsCandidates(for: capability)
        switch capability {
        case .microphone, .speechRecognition, .camera, .location:
            #expect(privacy == SystemSettingsURLSupport.settingsCandidates(for: capability))
        default:
            #expect(privacy.isEmpty)
        }
    }
}
