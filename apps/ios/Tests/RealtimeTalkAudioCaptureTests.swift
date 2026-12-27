import AVFAudio
import Observation
import OpenClawChatUI
import OpenClawKit
import XCTest
@testable import OpenClaw

@MainActor
final class RealtimeTalkAudioCaptureTests: XCTestCase {
    /// The reply player joins the shared engine after capture starts. On a physical iPhone, playing
    /// through an output chain created that late raises "player did not see an IO cycle" (#210866).
    func testStartingVoiceProcessingCaptureCreatesOutputChain() {
        let capture = IOSRealtimeTalkAudioCapture(voiceProcessing: true)
        defer { capture.stop() }

        // Starting needs a microphone, which a test host may not have; the chain must exist either way.
        try? capture.start(targetSampleRate: 24000, onAudio: { _ in }, onFailure: { _ in })

        XCTAssertTrue(capture.audioEngine.attachedNodes.contains { $0 is AVAudioMixerNode })
    }

    func testEndedInterruptionRestartsCaptureUntilItIsStopped() throws {
        let capture = try self.startCaptureWithoutHardware()
        defer { capture.stop() }
        var restarts = 0
        capture.onEngineRestarted = { restarts += 1 }

        for _ in 0..<2 {
            self.postInterruption(.began)
            capture.audioEngine.pause()
            self.postInterruption(.ended)
            XCTAssertTrue(capture.audioEngine.isRunning)
        }
        XCTAssertEqual(restarts, 2)

        self.postInterruption(.began)
        capture.stop()
        self.postInterruption(.ended)
        XCTAssertFalse(capture.audioEngine.isRunning)
    }

    func testReplyPlayerIsPausedOnlyBeforeTheEngineRestartsAfterAnInterruption() throws {
        let capture = try self.startCaptureWithoutHardware()
        defer { capture.stop() }
        let player = AVAudioPlayerNode()
        capture.audioEngine.attach(player)
        capture.audioEngine.connect(player, to: capture.audioEngine.mainMixerNode, format: nil)
        player.play()
        XCTAssertTrue(player.isPlaying)
        var wasPlaying: Bool?
        capture.onEngineRestarted = { wasPlaying = player.isPlaying }

        self.postInterruption(.began)
        capture.audioEngine.pause()
        self.postInterruption(.ended)

        XCTAssertEqual(wasPlaying, false)

        player.play()
        self.postInterruption(.ended)
        XCTAssertTrue(player.isPlaying)
    }

    func testCaptureThatCannotRestartAfterAnInterruptionReportsFailure() throws {
        var failures = 0
        let capture = try self.startCaptureWithoutHardware { _ in failures += 1 }
        defer { capture.stop() }

        self.postInterruption(.began)
        try self.makeEngineUnableToStart(capture.audioEngine)
        XCTAssertEqual(failures, 0)
        self.postInterruption(.ended)

        XCTAssertFalse(capture.audioEngine.isRunning)
        XCTAssertEqual(failures, 1)
    }

    func testConfigurationChangeRestartsCaptureAndPausesTheReplyPlayerOnlyDuringAnInterruption() throws {
        for isInterrupted in [false, true] {
            let capture = try self.startCaptureWithoutHardware()
            defer { capture.stop() }
            let player = AVAudioPlayerNode()
            capture.audioEngine.attach(player)
            capture.audioEngine.connect(player, to: capture.audioEngine.mainMixerNode, format: nil)
            player.play()
            var wasPlaying: Bool?
            capture.onEngineRestarted = { wasPlaying = player.isPlaying }

            if isInterrupted { self.postInterruption(.began) }
            capture.audioEngine.pause()
            capture.restartAfterConfigurationChange()

            XCTAssertTrue(capture.audioEngine.isRunning)
            XCTAssertFalse(capture.isInterrupted)
            XCTAssertEqual(wasPlaying, !isInterrupted)
        }
    }

    func testCaptureWithoutVoiceProcessingIgnoresInterruptions() throws {
        let capture = try self.startCaptureWithoutHardware(voiceProcessing: false)
        defer { capture.stop() }

        self.postInterruption(.began)
        XCTAssertFalse(capture.isInterrupted)
        capture.audioEngine.pause()
        self.postInterruption(.ended)

        XCTAssertFalse(capture.audioEngine.isRunning)
    }

    func testTalkSaysThatAudioIsInterruptedUntilItResumes() throws {
        let (capture, manager) = try self.startTalkWithoutHardware()
        defer { capture.stop() }
        manager._test_handleRealtimeRelayStatus("Listening (Realtime)")
        let changed = self.expectation(description: "the shown phase changes")
        withObservationTracking { _ = manager.chatPhase } onChange: { changed.fulfill() }

        self.postInterruption(.began)
        self.wait(for: [changed], timeout: 0)
        XCTAssertEqual(manager.chatPhase, .issue(.audioInterrupted))

        capture.audioEngine.pause()
        self.postInterruption(.ended)
        XCTAssertEqual(manager.chatPhase, .listening)
    }

    func testRelayThatGetsReadyDuringAnInterruptionDoesNotShowListening() throws {
        let (capture, manager) = try self.startTalkWithoutHardware()
        defer { capture.stop() }
        manager._test_handleRealtimeRelayStatus("Waiting for realtime…")
        self.postInterruption(.began)
        capture.audioEngine.pause()

        manager._test_handleRealtimeRelayStatus("Listening (Realtime)")
        XCTAssertEqual(manager.chatPhase, .issue(.audioInterrupted))

        self.postInterruption(.ended)
        XCTAssertEqual(manager.chatPhase, .listening)
    }

    func testOnlyAReplyThatWasNotClearedDuringAnInterruptionShowsSpeakingAfterwards() throws {
        for (isCleared, isEndReported) in [(false, true), (true, true), (true, false)] {
            let (capture, manager) = try self.startTalkWithoutHardware()
            defer { capture.stop() }
            manager._test_handleRealtimeRelayStatus("Speaking")
            manager.isSpeaking = true
            self.postInterruption(.began)
            capture.audioEngine.pause()
            if isCleared { manager.isSpeaking = false }

            if isEndReported { self.postInterruption(.ended) } else { capture.restartAfterConfigurationChange() }
            XCTAssertEqual(manager.chatPhase, isCleared ? .listening : .speaking)
            XCTAssertEqual(manager.isListening, isCleared)
        }
    }

    func testRestartWithoutAnInterruptionKeepsTheStateOfAReplyThatWasSpokenOver() throws {
        let (capture, manager) = try self.startTalkWithoutHardware()
        defer { capture.stop() }
        manager._test_handleRealtimeRelayStatus("Speaking")
        manager.isSpeaking = false

        capture.audioEngine.pause()
        capture.restartAfterConfigurationChange()

        XCTAssertTrue(capture.audioEngine.isRunning)
        XCTAssertEqual(manager.phase, .speaking)
        XCTAssertFalse(manager.isListening)
    }

    func testWatchAndLiveActivityStayTheSameDuringAnInterruption() async throws {
        let (capture, manager) = try self.startTalkWithoutHardware()
        defer { capture.stop() }
        manager.isEnabled = true
        let watch = MockWatchMessagingService()
        let model = NodeAppModel(
            watchMessagingService: watch,
            talkMode: manager,
            audioAdmissionInitiallyAllowed: false)

        for status in ["Listening (Realtime)", "Thinking…", "Speaking"] {
            manager._test_handleRealtimeRelayStatus(status)
            manager.isSpeaking = status == "Speaking"
            let voice = LiveActivityCoordinator.voiceInput(appModel: model)
            let snapshot = try await self.requestWatchSnapshot(from: watch)

            self.postInterruption(.began)
            XCTAssertEqual(manager.chatPhase, .issue(.audioInterrupted))
            XCTAssertEqual(LiveActivityCoordinator.voiceInput(appModel: model), voice)
            let interrupted = try await self.requestWatchSnapshot(from: watch)
            XCTAssertEqual(interrupted.talkStatus, snapshot.talkStatus)
            XCTAssertEqual(interrupted.talkStatusText, snapshot.talkStatusText)
            XCTAssertEqual(interrupted.talkListening, snapshot.talkListening)
            XCTAssertEqual(interrupted.talkSpeaking, snapshot.talkSpeaking)
            self.postInterruption(.ended)
        }
    }

    private func requestWatchSnapshot(
        from watch: MockWatchMessagingService) async throws -> OpenClawWatchAppSnapshotMessage
    {
        watch.lastSentAppSnapshot = nil
        watch.emitAppSnapshotRequest(
            WatchAppSnapshotRequestEvent(requestId: "talk", sentAtMs: 123, transport: "sendMessage"))
        for _ in 0..<100 where watch.lastSentAppSnapshot == nil {
            try await Task.sleep(for: .milliseconds(20))
        }
        return try XCTUnwrap(watch.lastSentAppSnapshot)
    }

    private func startTalkWithoutHardware() throws -> (IOSRealtimeTalkAudioCapture, TalkModeManager) {
        let capture = try self.startCaptureWithoutHardware()
        let manager = TalkModeManager(allowSimulatorCapture: true)
        manager.realtimeRelayCapture = capture
        capture.onInterruptionResume = { manager.handleRealtimeRelayInterruptionResume() }
        return (capture, manager)
    }

    private func startCaptureWithoutHardware(
        voiceProcessing: Bool = true,
        onFailure: @escaping @MainActor (String) -> Void = { _ in }) throws -> IOSRealtimeTalkAudioCapture
    {
        let capture = IOSRealtimeTalkAudioCapture(voiceProcessing: voiceProcessing)
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 44100, channels: 2))
        try capture.audioEngine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 4096)
        let input = capture.audioEngine.inputNode
        XCTAssertTrue(input.setManualRenderingInputPCMFormat(input.outputFormat(forBus: 0)) { _ in nil })
        try capture.start(targetSampleRate: 24000, onAudio: { _ in }, onFailure: onFailure)
        XCTAssertTrue(capture.audioEngine.isRunning)
        return capture
    }

    private func makeEngineUnableToStart(_ engine: AVAudioEngine) throws {
        engine.stop()
        let unusable = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 1))
        XCTAssertTrue(engine.inputNode.setManualRenderingInputPCMFormat(unusable) { _ in nil })
    }

    private func postInterruption(_ type: AVAudioSession.InterruptionType) {
        NotificationCenter.default.post(
            name: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            userInfo: [AVAudioSessionInterruptionTypeKey: type.rawValue])
    }
}
