import Foundation
import XCTest
@testable import OpenClawChatUI

@MainActor
private final class FakeVoiceNoteAudioCapture: VoiceNoteAudioCapture {
    var permissionGranted = true
    var permissionRequest: (() async -> Bool)?
    var duration: TimeInterval = 12.5
    var startError: Error?
    var startCount = 0
    var cancelCount = 0
    var activeURL: URL?
    var onStart: (() -> Void)?
    var failureHandler: (@MainActor () -> Void)?

    func requestPermission() async -> Bool {
        if let permissionRequest { return await permissionRequest() }
        return self.permissionGranted
    }

    func start(url: URL) throws {
        self.onStart?()
        if let startError { throw startError }
        self.startCount += 1
        self.activeURL = url
        try Data("voice-note".utf8).write(to: url)
    }

    func stop() -> TimeInterval {
        self.duration
    }

    func cancel() {
        self.cancelCount += 1
    }

    func setFailureHandler(_ handler: @escaping @MainActor () -> Void) {
        self.failureHandler = handler
    }

    var meterLevel: Double?

    func currentLevel() -> Double? {
        self.meterLevel
    }

    func failCapture() {
        self.failureHandler?()
    }
}

final class VoiceNoteRecorderTests: XCTestCase {
    func testVoiceNoteHoldCancelsOnlyAfterSlidingLeftPastThreshold() {
        XCTAssertFalse(OpenClawChatMicButton.shouldCancelVoiceNoteHold(startX: 200, currentX: 220))
        XCTAssertFalse(OpenClawChatMicButton.shouldCancelVoiceNoteHold(startX: 200, currentX: 111))
        XCTAssertTrue(OpenClawChatMicButton.shouldCancelVoiceNoteHold(startX: 200, currentX: 110))
        XCTAssertFalse(OpenClawChatMicButton.shouldImmediatelyCancelVoiceNoteHold(startX: 200, currentX: 61))
        XCTAssertTrue(OpenClawChatMicButton.shouldImmediatelyCancelVoiceNoteHold(startX: 200, currentX: 60))
    }

    func testVoiceNoteHoldCompletionSendsOnlyForEmptyOnlineDraft() {
        let base = OpenClawChatComposer.VoiceNoteHoldCompletionContext(
            isRecording: true,
            isRequestingPermission: false,
            hasDraftToSend: false,
            hasPreparingAttachments: false,
            hasReplyTarget: false,
            isOnline: true,
            canSendSeparateAttachment: true)
        XCTAssertEqual(OpenClawChatComposer.voiceNoteHoldCompletionAction(reason: .released, context: base), .send)

        var withDraft = base
        withDraft.hasDraftToSend = true
        XCTAssertEqual(
            OpenClawChatComposer.voiceNoteHoldCompletionAction(reason: .released, context: withDraft),
            .keepForReview)

        var withPreparing = base
        withPreparing.hasPreparingAttachments = true
        XCTAssertEqual(
            OpenClawChatComposer.voiceNoteHoldCompletionAction(reason: .released, context: withPreparing),
            .keepForReview)

        var withReply = base
        withReply.hasReplyTarget = true
        XCTAssertEqual(
            OpenClawChatComposer.voiceNoteHoldCompletionAction(reason: .released, context: withReply),
            .keepForReview)

        var offline = base
        offline.isOnline = false
        XCTAssertEqual(
            OpenClawChatComposer.voiceNoteHoldCompletionAction(reason: .released, context: offline),
            .keepForReview)

        var cannotSend = base
        cannotSend.canSendSeparateAttachment = false
        XCTAssertEqual(
            OpenClawChatComposer.voiceNoteHoldCompletionAction(reason: .released, context: cannotSend),
            .keepForReview)

        var requestingPermission = base
        requestingPermission.isRecording = false
        requestingPermission.isRequestingPermission = true
        XCTAssertEqual(
            OpenClawChatComposer.voiceNoteHoldCompletionAction(reason: .released, context: requestingPermission),
            .cancel)
    }

    func testVoiceNoteHoldInterruptionKeepsAudioWhileSlideCancels() {
        let recording = OpenClawChatComposer.VoiceNoteHoldCompletionContext(
            isRecording: true,
            isRequestingPermission: false,
            hasDraftToSend: false,
            hasPreparingAttachments: false,
            hasReplyTarget: false,
            isOnline: true,
            canSendSeparateAttachment: true)
        var requestingPermission = recording
        requestingPermission.isRecording = false
        requestingPermission.isRequestingPermission = true
        var idle = recording
        idle.isRecording = false

        XCTAssertEqual(
            OpenClawChatComposer.voiceNoteHoldCompletionAction(reason: .interrupted, context: recording),
            .keepForReview)
        XCTAssertEqual(
            OpenClawChatComposer.voiceNoteHoldCompletionAction(reason: .interrupted, context: requestingPermission),
            .cancel)
        XCTAssertEqual(
            OpenClawChatComposer.voiceNoteHoldCompletionAction(reason: .slidToCancel, context: recording),
            .cancel)
        XCTAssertEqual(
            OpenClawChatComposer.voiceNoteHoldCompletionAction(reason: .slidToCancel, context: requestingPermission),
            .cancel)
        XCTAssertEqual(
            OpenClawChatComposer.voiceNoteHoldCompletionAction(reason: .interrupted, context: idle),
            .none)
        XCTAssertEqual(
            OpenClawChatComposer.voiceNoteHoldCompletionAction(reason: .slidToCancel, context: idle),
            .none)
    }

    @MainActor
    func testStartAndFinishProduceRecordingWithDuration() async throws {
        let capture = FakeVoiceNoteAudioCapture()
        let recorder = OpenClawVoiceNoteRecorder(capture: capture)
        var activeChanges: [Bool] = []
        recorder.onRecordingActiveChanged = { activeChanges.append($0) }
        capture.onStart = { XCTAssertEqual(activeChanges, [true]) }

        let started = await recorder.start()
        XCTAssertTrue(started)
        guard case .recording = recorder.state else {
            return XCTFail("Expected recording state")
        }

        let result = try XCTUnwrap(recorder.finish())
        XCTAssertEqual(result.durationSeconds, 12.5)
        XCTAssertEqual(recorder.state, .finished(recording: result))
        XCTAssertEqual(recorder.completedRecording, result)
        XCTAssertEqual(activeChanges, [true, false])
        XCTAssertTrue(FileManager.default.fileExists(atPath: result.fileURL.path))
        try FileManager.default.removeItem(at: result.fileURL)
    }

    @MainActor
    func testCompletedRecordingHasOneStagingOwner() async throws {
        let capture = FakeVoiceNoteAudioCapture()
        let recorder = OpenClawVoiceNoteRecorder(capture: capture)

        let started = await recorder.start()
        XCTAssertTrue(started)
        let recording = try XCTUnwrap(recorder.finish())

        XCTAssertEqual(recorder.claimCompletedRecording(), recording)
        XCTAssertNil(recorder.claimCompletedRecording())
        XCTAssertTrue(recorder.ownsPendingChatAttachment)

        recorder.completeStaging(recording)

        XCTAssertEqual(recorder.state, .idle)
        XCTAssertFalse(recorder.ownsPendingChatAttachment)
        try FileManager.default.removeItem(at: recording.fileURL)
    }

    @MainActor
    func testANoteDiscardedWhileSendingIsNotGivenBackWhenTheSendFails() async throws {
        let recorder = OpenClawVoiceNoteRecorder(capture: FakeVoiceNoteAudioCapture())
        let started = await recorder.start()
        XCTAssertTrue(started)
        let recording = try XCTUnwrap(recorder.finish())
        XCTAssertEqual(recorder.claimCompletedRecording(), recording)

        recorder.discardWhenSettled()
        XCTAssertEqual(recorder.state, .staging(recording: recording))
        XCTAssertTrue(recorder.discardsWhenSettled)
        recorder.restoreUnsentRecording(recording)

        XCTAssertEqual(recorder.state, .idle)
        XCTAssertFalse(recorder.discardsWhenSettled)
        XCTAssertFalse(recorder.ownsPendingChatAttachment)
        XCTAssertFalse(FileManager.default.fileExists(atPath: recording.fileURL.path))

        let next = await recorder.start()
        XCTAssertTrue(next)
        let kept = try XCTUnwrap(recorder.finish())
        XCTAssertEqual(recorder.claimCompletedRecording(), kept)
        recorder.restoreUnsentRecording(kept)
        XCTAssertEqual(recorder.state, .finished(recording: kept))
        recorder.cancel()
    }

    @MainActor
    func testCancelReturnsToIdleAndDeletesTemporaryFile() async throws {
        let capture = FakeVoiceNoteAudioCapture()
        let recorder = OpenClawVoiceNoteRecorder(capture: capture)

        let started = await recorder.start()
        XCTAssertTrue(started)
        let fileURL = try XCTUnwrap(capture.activeURL)
        XCTAssertTrue(FileManager.default.fileExists(atPath: fileURL.path))

        recorder.cancel()

        XCTAssertEqual(recorder.state, .idle)
        XCTAssertFalse(FileManager.default.fileExists(atPath: fileURL.path))
        XCTAssertEqual(capture.cancelCount, 1)
    }

    @MainActor
    func testSuccessiveRecordingsUseUniqueTemporaryFiles() async throws {
        let capture = FakeVoiceNoteAudioCapture()
        let recorder = OpenClawVoiceNoteRecorder(
            capture: capture,
            now: { Date(timeIntervalSince1970: 0) })

        let firstStarted = await recorder.start()
        XCTAssertTrue(firstStarted)
        let firstURL = try XCTUnwrap(capture.activeURL)
        recorder.cancel()

        let secondStarted = await recorder.start()
        XCTAssertTrue(secondStarted)
        let secondURL = try XCTUnwrap(capture.activeURL)
        XCTAssertNotEqual(firstURL, secondURL)
        recorder.cancel()
    }

    @MainActor
    func testRecordingContinuesPastAnHourUntilExplicitFinish() async {
        let capture = FakeVoiceNoteAudioCapture()
        capture.duration = 3661.5
        let start = Date()
        var now = start
        let recorder = OpenClawVoiceNoteRecorder(capture: capture, timerIntervalNanoseconds: 1_000_000, now: { now })
        let started = await recorder.start()
        XCTAssertTrue(started)
        defer { recorder.cancel() }
        now = start.addingTimeInterval(3661.5)
        await waitForObservedState { recorder.elapsedSeconds >= 3661 }
        XCTAssertTrue(recorder.isRecording)
        XCTAssertNil(recorder.completedRecording)
        XCTAssertEqual(openClawVoiceNoteDurationLabel(recorder.elapsedSeconds), "1:01:01")
        XCTAssertEqual(recorder.finish()?.durationSeconds, 3661.5)
    }

    @MainActor
    func testPermissionDeniedBecomesUserVisibleFailure() async {
        let capture = FakeVoiceNoteAudioCapture()
        capture.permissionGranted = false
        let recorder = OpenClawVoiceNoteRecorder(capture: capture)

        let started = await recorder.start()
        XCTAssertFalse(started)
        guard case let .failed(message) = recorder.state else {
            return XCTFail("Expected failure state")
        }
        XCTAssertTrue(message.contains("Microphone access"))
        XCTAssertEqual(capture.startCount, 0)
    }

    @MainActor
    func testPermissionResultsCannotReviveCancelledRecordingAttempts() async throws {
        for restart in [false, true] {
            for granted in [false, true] {
                let capture = FakeVoiceNoteAudioCapture()
                let recorder = OpenClawVoiceNoteRecorder(capture: capture)
                defer { recorder.cancel() }
                var activeChanges: [Bool] = []
                recorder.onRecordingActiveChanged = { activeChanges.append($0) }
                let (requests, arrivals) = AsyncStream<CheckedContinuation<Bool, Never>>.makeStream()
                capture.permissionRequest = {
                    await withCheckedContinuation { arrivals.yield($0) }
                }
                var iterator = requests.makeAsyncIterator()
                let firstStart = Task { await recorder.start() }
                let firstRequest = await iterator.next()
                let firstPermission = try XCTUnwrap(firstRequest)
                recorder.cancel()

                var secondStart: Task<Bool, Never>?
                var secondPermission: CheckedContinuation<Bool, Never>?
                if restart {
                    secondStart = Task { await recorder.start() }
                    secondPermission = await iterator.next()
                }

                firstPermission.resume(returning: granted)
                let firstStarted = await firstStart.value
                XCTAssertFalse(firstStarted, "restart=\(restart), granted=\(granted)")
                XCTAssertEqual(recorder.state, restart ? .requestingPermission : .idle)
                XCTAssertEqual(capture.startCount, 0)
                XCTAssertTrue(activeChanges.isEmpty)

                if let secondStart {
                    secondPermission?.resume(returning: true)
                    let secondStarted = await secondStart.value
                    XCTAssertTrue(secondStarted)
                    XCTAssertTrue(recorder.isRecording)
                    XCTAssertEqual(capture.startCount, 1)
                    XCTAssertEqual(activeChanges, [true])
                }
            }
        }
    }

    @MainActor
    func testCaptureStartFailureReleasesRecordingActivity() async {
        let capture = FakeVoiceNoteAudioCapture()
        capture.startError = NSError(domain: "VoiceNoteRecorderTests", code: 1)
        let recorder = OpenClawVoiceNoteRecorder(capture: capture)
        var activeChanges: [Bool] = []
        recorder.onRecordingActiveChanged = { activeChanges.append($0) }

        let started = await recorder.start()

        XCTAssertFalse(started)
        XCTAssertEqual(activeChanges, [true, false])
        guard case .failed = recorder.state else {
            return XCTFail("Expected failure state")
        }
    }

    @MainActor
    func testCaptureInterruptionKeepsRecordingUntilDiscard() async throws {
        let capture = FakeVoiceNoteAudioCapture()
        let recorder = OpenClawVoiceNoteRecorder(capture: capture)
        var activeChanges: [Bool] = []
        recorder.onRecordingActiveChanged = { activeChanges.append($0) }

        let started = await recorder.start()
        XCTAssertTrue(started)
        let fileURL = try XCTUnwrap(capture.activeURL)

        capture.failCapture()

        XCTAssertEqual(activeChanges, [true, false])
        XCTAssertFalse(recorder.isRecording)
        XCTAssertTrue(recorder.ownsPendingChatAttachment)
        XCTAssertEqual(recorder.completedRecording?.durationSeconds, capture.duration)
        XCTAssertEqual(recorder.completedRecording?.fileURL, fileURL)
        XCTAssertEqual(try Data(contentsOf: fileURL), Data("voice-note".utf8))
        recorder.cancel()
        XCTAssertFalse(FileManager.default.fileExists(atPath: fileURL.path))
    }

    @MainActor
    func testStartIsRefusedWhileAlreadyRecording() async {
        let capture = FakeVoiceNoteAudioCapture()
        let recorder = OpenClawVoiceNoteRecorder(capture: capture)

        let firstStart = await recorder.start()
        let secondStart = await recorder.start()
        XCTAssertTrue(firstStart)
        XCTAssertFalse(secondStart)
        XCTAssertEqual(capture.startCount, 1)
        recorder.cancel()
    }

    func testDurationLabelBoundsMalformedHistoryValues() {
        XCTAssertEqual(openClawVoiceNoteDurationLabel(.infinity), "0:00")
        XCTAssertEqual(openClawVoiceNoteDurationLabel(.nan), "0:00")
        XCTAssertEqual(openClawVoiceNoteDurationLabel(1e100), "0:00")
        XCTAssertEqual(openClawVoiceNoteDurationLabel(3599.9), "59:59")
        XCTAssertEqual(openClawVoiceNoteDurationLabel(3600), "1:00:00")
        XCTAssertEqual(openClawVoiceNoteDurationLabel(-1), "0:00")
    }

    func testUnifiedMicKeepsVoiceNoteAvailableWithoutDictation() {
        XCTAssertFalse(OpenClawChatMicButton.dictationActionEnabled(
            isComposerEnabled: true,
            isAvailable: false,
            isPending: false,
            isActive: false,
            isTalkActive: false,
            isVoiceNoteCaptureActive: false))
        XCTAssertTrue(OpenClawChatMicButton.voiceNoteRecordingEnabled(
            isComposerEnabled: true,
            isAttachmentInputEnabled: true,
            isDictationActive: false,
            isDictationPending: false,
            isTalkActive: false,
            isRecording: false,
            isRequestingPermission: false))
    }

    func testUnifiedMicPreventsCompetingVoiceCapture() {
        XCTAssertFalse(OpenClawChatMicButton.voiceNoteRecordingEnabled(
            isComposerEnabled: true,
            isAttachmentInputEnabled: true,
            isDictationActive: true,
            isDictationPending: false,
            isTalkActive: false,
            isRecording: false,
            isRequestingPermission: false))
        XCTAssertFalse(OpenClawChatMicButton.voiceNoteRecordingEnabled(
            isComposerEnabled: true,
            isAttachmentInputEnabled: true,
            isDictationActive: false,
            isDictationPending: true,
            isTalkActive: false,
            isRecording: false,
            isRequestingPermission: false))
        XCTAssertFalse(OpenClawChatMicButton.voiceNoteRecordingEnabled(
            isComposerEnabled: true,
            isAttachmentInputEnabled: true,
            isDictationActive: false,
            isDictationPending: false,
            isTalkActive: true,
            isRecording: false,
            isRequestingPermission: false))
        XCTAssertFalse(OpenClawChatMicButton.voiceNoteRecordingEnabled(
            isComposerEnabled: true,
            isAttachmentInputEnabled: true,
            isDictationActive: false,
            isDictationPending: false,
            isTalkActive: false,
            isRecording: true,
            isRequestingPermission: false))
        XCTAssertFalse(OpenClawChatMicButton.dictationActionEnabled(
            isComposerEnabled: true,
            isAvailable: true,
            isPending: false,
            isActive: false,
            isTalkActive: true,
            isVoiceNoteCaptureActive: false))
        XCTAssertFalse(OpenClawChatMicButton.dictationActionEnabled(
            isComposerEnabled: true,
            isAvailable: true,
            isPending: false,
            isActive: false,
            isTalkActive: false,
            isVoiceNoteCaptureActive: true))
        XCTAssertTrue(OpenClawChatMicButton.dictationActionEnabled(
            isComposerEnabled: false,
            isAvailable: false,
            isPending: false,
            isActive: true,
            isTalkActive: true,
            isVoiceNoteCaptureActive: true))
        XCTAssertFalse(OpenClawChatMicButton.dictationActionEnabled(
            isComposerEnabled: false,
            isAvailable: true,
            isPending: false,
            isActive: false,
            isTalkActive: false,
            isVoiceNoteCaptureActive: false))
    }

    func testUnifiedMicCancelsPendingDictationStart() {
        XCTAssertEqual(OpenClawChatMicButton.dictationPrimaryAction(
            isPending: true,
            isActive: false), .cancel)
        XCTAssertEqual(OpenClawChatMicButton.dictationPrimaryAction(
            isPending: true,
            isActive: true), .finish)
        XCTAssertEqual(OpenClawChatMicButton.dictationPrimaryAction(
            isPending: false,
            isActive: false), .start)
        XCTAssertTrue(OpenClawChatMicButton.dictationActionEnabled(
            isComposerEnabled: false,
            isAvailable: false,
            isPending: true,
            isActive: false,
            isTalkActive: true,
            isVoiceNoteCaptureActive: true))
    }

    func testCompactTalkControlYieldsToLocalVoiceCapture() {
        XCTAssertTrue(OpenClawChatComposer.showsCompactTalkControl(
            hasDraftToSend: false,
            hasBlockingRunActivity: false,
            isLocalVoiceCaptureActive: false))
        XCTAssertFalse(OpenClawChatComposer.showsCompactTalkControl(
            hasDraftToSend: false,
            hasBlockingRunActivity: false,
            isLocalVoiceCaptureActive: true))
        XCTAssertFalse(OpenClawChatComposer.showsCompactTalkControl(
            hasDraftToSend: true,
            hasBlockingRunActivity: false,
            isLocalVoiceCaptureActive: false))
        XCTAssertFalse(OpenClawChatComposer.showsCompactTalkControl(
            hasDraftToSend: false,
            hasBlockingRunActivity: true,
            isLocalVoiceCaptureActive: false))

        // A run that continues after End Talk leaves Talk startable again beside Stop.
        XCTAssertTrue(OpenClawChatComposer.showsSeparateActiveTalkControl(
            isTalkEnabled: false,
            hasDraftToSend: false,
            hasBlockingRunActivity: true,
            isLocalVoiceCaptureActive: false))
        // Local capture owns the microphone, and a draft keeps Send as the only neighbour.
        XCTAssertFalse(OpenClawChatComposer.showsSeparateActiveTalkControl(
            isTalkEnabled: false,
            hasDraftToSend: false,
            hasBlockingRunActivity: true,
            isLocalVoiceCaptureActive: true))
        XCTAssertFalse(OpenClawChatComposer.showsSeparateActiveTalkControl(
            isTalkEnabled: false,
            hasDraftToSend: true,
            hasBlockingRunActivity: true,
            isLocalVoiceCaptureActive: false))
        XCTAssertFalse(OpenClawChatComposer.showsSeparateActiveTalkControl(
            isTalkEnabled: true,
            hasDraftToSend: false,
            hasBlockingRunActivity: false,
            isLocalVoiceCaptureActive: false))
        XCTAssertTrue(OpenClawChatComposer.showsSeparateActiveTalkControl(
            isTalkEnabled: true,
            hasDraftToSend: false,
            hasBlockingRunActivity: true,
            isLocalVoiceCaptureActive: false))
        XCTAssertTrue(OpenClawChatComposer.showsSeparateActiveTalkControl(
            isTalkEnabled: true,
            hasDraftToSend: true,
            hasBlockingRunActivity: false,
            isLocalVoiceCaptureActive: false))
    }

    @MainActor
    func testRecordingPublishesCaptureLevelsAndResetsOnFinish() async throws {
        let capture = FakeVoiceNoteAudioCapture()
        capture.meterLevel = 0.8
        let recorder = OpenClawVoiceNoteRecorder(
            capture: capture,
            timerIntervalNanoseconds: 2_000_000)
        defer { recorder.cancel() }

        let started = await recorder.start()
        XCTAssertTrue(started)
        XCTAssertEqual(recorder.level, 0)

        for _ in 0..<200 where recorder.level == 0 {
            try await Task.sleep(nanoseconds: 3_000_000)
        }
        XCTAssertGreaterThan(recorder.level, 0)

        _ = try XCTUnwrap(recorder.finish())
        XCTAssertEqual(recorder.level, 0)
    }

    @MainActor
    func testRecordButtonRequiresAttachmentInput() {
        let recorder = OpenClawVoiceNoteRecorder(capture: FakeVoiceNoteAudioCapture())
        let control = OpenClawChatVoiceNoteControl(recorder: recorder, isTalkActive: false)
        let button = OpenClawVoiceNoteButton(
            control: control,
            isComposerEnabled: true,
            isAttachmentInputEnabled: false)

        XCTAssertFalse(button.isRecordingEnabled)
    }
}
