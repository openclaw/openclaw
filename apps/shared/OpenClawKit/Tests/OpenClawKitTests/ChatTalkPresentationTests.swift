import XCTest
@testable import OpenClawChatUI

@MainActor
final class ChatTalkPresentationTests: XCTestCase {
    private func control(
        _ phase: OpenClawChatTalkPhase?,
        muted: Bool = false,
        heard: String = "",
        listening: Bool = false,
        speaking: Bool = false,
        settings: Bool = true) -> OpenClawChatTalkControl
    {
        var openSettings: (@MainActor () -> Void)?
        if settings { openSettings = {} }
        return OpenClawChatTalkControl(
            isEnabled: true,
            isListening: listening,
            isSpeaking: speaking,
            isGatewayConnected: true,
            statusText: "Speaking (System)…",
            phase: phase,
            providerLabel: "OpenAI",
            isMicrophoneMuted: muted,
            partialTranscript: heard,
            openSettings: openSettings,
            toggle: { _ in })
    }

    private func presentation(_ control: OpenClawChatTalkControl) -> ChatTalkPresentation {
        ChatTalkPresentation(control: control)
    }

    func testEachStateSaysOnePhraseAndNeverTheOwnersRawStatus() {
        XCTAssertEqual(self.presentation(self.control(.connecting)).text, String(localized: "Connecting…"))
        XCTAssertEqual(self.presentation(self.control(.listening)).text, String(localized: "Listening"))
        XCTAssertEqual(self.presentation(self.control(.thinking)).text, String(localized: "Waiting for a reply"))
        XCTAssertEqual(self.presentation(self.control(.speaking)).text, String(localized: "Speaking"))
        XCTAssertEqual(self.presentation(self.control(.listening, muted: true)).text, String(localized: "Muted"))
        XCTAssertEqual(self.presentation(self.control(.issue(.offline))).text, String(localized: "Offline"))
        XCTAssertEqual(
            self.presentation(self.control(.issue(.replyFailed))).text,
            String(localized: "Couldn’t get a reply"))
    }

    func testMarksFollowTheState() {
        XCTAssertEqual(self.presentation(self.control(.connecting)).mark, .connecting)
        XCTAssertEqual(self.presentation(self.control(.listening)).mark, .meter(listening: true))
        XCTAssertEqual(self.presentation(self.control(.speaking)).mark, .meter(listening: false))
        XCTAssertEqual(self.presentation(self.control(.thinking)).mark, .thinking)
        XCTAssertEqual(self.presentation(self.control(.listening, muted: true)).mark, .muted)
        XCTAssertEqual(self.presentation(self.control(.issue(.startFailed))).mark, .issue)
    }

    func testHeardWordsShowWhileListeningButTheStatusStaysListening() {
        let hearing = self.presentation(self.control(.listening, heard: "  What’s on my calendar "))
        XCTAssertEqual(hearing.text, "What’s on my calendar")
        XCTAssertEqual(hearing.status, String(localized: "Listening"))
        XCTAssertTrue(hearing.showsHeardWords)
        // Muted: nothing more is heard, so the row says Muted.
        XCTAssertEqual(
            self.presentation(self.control(.listening, muted: true, heard: "What’s")).text,
            String(localized: "Muted"))
        // Heard words never stand in for another state.
        XCTAssertEqual(
            self.presentation(self.control(.thinking, heard: "What’s")).text,
            String(localized: "Waiting for a reply"))
    }

    func testMuteDoesNotHideWhatTheAgentIsDoing() {
        XCTAssertEqual(self.presentation(self.control(.speaking, muted: true)).text, String(localized: "Speaking"))
        XCTAssertEqual(
            self.presentation(self.control(.thinking, muted: true)).text,
            String(localized: "Waiting for a reply"))
    }

    func testModeStaysVisibleWithPartialWordsAndFollowsTheCallThroughPlayback() {
        var control = self.control(.listening, heard: "Hello")
        control.audioMode = .speechFallback
        let fallback = self.presentation(control)
        let speech = String(localized: "Using iOS Speech")
        let live = String(localized: "Live audio")
        XCTAssertEqual(fallback.modeLabel, speech)
        XCTAssertEqual(fallback.text, "Hello")
        XCTAssertEqual(control.statusPhrase, "\(speech). \(String(localized: "Listening"))")
        control.phase = .thinking
        XCTAssertEqual(control.statusPhrase, "\(speech). \(String(localized: "Waiting for a reply"))")
        control.phase = .speaking
        XCTAssertEqual(control.statusPhrase, "\(speech). \(String(localized: "Speaking"))")
        control.audioMode = .live
        XCTAssertEqual(self.presentation(control).modeLabel, live)
        XCTAssertEqual(control.statusPhrase, "\(live). \(String(localized: "Speaking"))")
    }

    func testRetryableLiveStartFailureIsDistinctFromOtherTalkFailures() {
        var control = self.control(.issue(.startFailed))
        XCTAssertEqual(control.statusPhrase, String(localized: "Couldn’t start Talk"))
        control.retryLive = {}
        XCTAssertEqual(control.statusPhrase, String(localized: "Live audio unavailable"))
        control.phase = .issue(.microphoneAccess)
        XCTAssertTrue(self.presentation(control).offersSettings)
        XCTAssertEqual(control.statusPhrase, String(localized: "No mic access"))
    }

    func testOnlyAccessIssuesOfferSettings() {
        XCTAssertTrue(self.presentation(self.control(.issue(.microphoneAccess))).offersSettings)
        XCTAssertTrue(self.presentation(self.control(.issue(.speechRecognitionAccess))).offersSettings)
        XCTAssertFalse(self.presentation(self.control(.issue(.offline))).offersSettings)
        XCTAssertFalse(self.presentation(self.control(.issue(.microphoneAccess), settings: false)).offersSettings)
    }

    func testHostsWithoutAPhaseDeriveItFromListeningAndSpeaking() {
        XCTAssertEqual(self.presentation(self.control(nil, listening: true)).text, String(localized: "Listening"))
        XCTAssertEqual(self.presentation(self.control(nil, speaking: true)).text, String(localized: "Speaking"))
        XCTAssertEqual(self.presentation(self.control(nil)).text, String(localized: "Waiting for a reply"))
    }
}
