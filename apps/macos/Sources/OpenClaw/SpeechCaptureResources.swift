import AVFoundation
import Foundation
import OpenClawKit
import OSLog
import Speech
import SwabbleKit

/// Confined to its caller's actor or serial queue; callbacks stay off that executor.
final class SpeechCaptureResources {
    enum Mode: String, Sendable {
        case pushToTalk = "VoicePushToTalk"
        case dictation = "QuickChatDictation"
        case voiceWake = "VoiceWakeRuntime"
    }

    struct Update: Sendable {
        let transcript: String?
        let segments: [WakeWordSegment]
        let isFinal: Bool
        let error: Error?
    }

    private static let logger = Logger(subsystem: "ai.openclaw", category: "speech.capture")
    private let mode: Mode
    private var recognizerCache = SpeechRecognizerCache()
    private var engine: AVAudioEngine?
    private var engineInputUID: String?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var tapInstalled = false

    init(mode: Mode) {
        self.mode = mode
    }

    var isRunning: Bool {
        self.task != nil
    }

    func validatePassiveVoiceWake(localeID: String) throws {
        guard try self.availableRecognizer(localeID: localeID).supportsOnDeviceRecognition else {
            throw SpeechRecognitionRequestPolicy.PolicyError.onDeviceRecognitionUnavailable
        }
    }

    private func availableRecognizer(localeID: String) throws -> SFSpeechRecognizer {
        let recognizer = self.recognizerCache.recognizer(localeID: localeID)
        guard let recognizer, recognizer.isAvailable else {
            throw NSError(domain: self.mode.rawValue, code: 1, userInfo: [
                NSLocalizedDescriptionKey: self
                    .mode == .voiceWake ? "Speech recognition unavailable" : "Recognizer unavailable",
            ])
        }
        return recognizer
    }

    /// `inputUID` is the microphone chosen in Settings; nil or an unavailable device uses the system default.
    func start(
        localeID: String,
        inputUID: String? = nil,
        onAudioLevel: (@Sendable (Double) -> Void)? = nil,
        onUpdate: @escaping @Sendable (Update) -> Void) throws
    {
        let recognizer = try self.availableRecognizer(localeID: localeID)
        let request = SFSpeechAudioBufferRecognitionRequest()
        self.request = request
        if self.mode == .voiceWake {
            try SpeechRecognitionRequestPolicy.configurePassiveVoiceWake(
                request, supportsOnDeviceRecognition: recognizer.supportsOnDeviceRecognition)
        } else {
            SpeechRecognitionRequestPolicy.configureInteractiveTranscription(request)
        }

        let selection = AudioInputDeviceObserver.resolveSelection(inputUID)
        // AVAudioEngine materializes inputNode from the system default before CurrentDevice can bind.
        // Without a usable default, accessing inputNode can SIGABRT even when another UID is alive.
        guard selection.resolvedUID != nil, AudioInputDeviceObserver.hasUsableDefaultInputDevice() else {
            self.engine = nil
            self.engineInputUID = nil
            throw NSError(domain: self.mode.rawValue, code: self.mode == .dictation ? 2 : 1, userInfo: [
                NSLocalizedDescriptionKey: "No usable audio input device available",
            ])
        }
        if let engine = self.engine, Self.needsNewEngine(boundInputUID: self.engineInputUID, for: selection) {
            self.removeTap()
            engine.stop()
            engine.reset()
            self.engine = nil
        }
        let engine = self.engine ?? AVAudioEngine()
        self.engine = engine
        let input = engine.inputNode
        // Bind before reading the format so the tap matches the selected device.
        self.engineInputUID = AudioInputDeviceObserver.bindSelectedInputIfNeeded(
            selection, to: input, logger: Self.logger, context: self.mode.rawValue).resolvedUID
        let format = input.outputFormat(forBus: 0)
        if self.mode == .voiceWake, !(format.channelCount > 0 && format.sampleRate > 0) {
            throw NSError(domain: self.mode.rawValue, code: 1, userInfo: [
                NSLocalizedDescriptionKey: "No audio input available",
            ])
        }
        input
            .installTap(onBus: 0, bufferSize: 2048, format: format) { [weak request] buffer, _ in
                request?.append(SpeechAudioBufferNormalizer.speechCompatibleBuffer(from: buffer))
                if let onAudioLevel { onAudioLevel(TalkAudioLevel.rms(buffer: buffer)) }
            }
        self.tapInstalled = true
        engine.prepare()
        try engine.start()

        let mode = self.mode
        self.task = recognizer.recognitionTask(with: request) { result, error in
            let transcription = result?.bestTranscription
            onUpdate(Update(
                transcript: transcription?.formattedString,
                segments: mode == .voiceWake ? transcription.map {
                    WakeWordSpeechSegments.from(transcription: $0, transcript: $0.formattedString)
                } ?? [] : [],
                isFinal: result?.isFinal ?? false,
                error: error))
        }
    }

    func finishAudio() {
        if self.mode == .voiceWake {
            // Passive diagnostics end Speech input before stopping their engine for the final-result drain.
            self.request?.endAudio()
            self.removeTap()
            self.engine?.stop()
            return
        }
        self.removeTap()
        self.request?.endAudio()
    }

    func stop() {
        if self.mode == .voiceWake {
            // Preserve the wake listener's cancel-first teardown; interactive captures keep their drain below.
            self.task?.cancel()
            self.task = nil
            self.request?.endAudio()
            self.request = nil
            self.removeTap()
            self.engine?.stop()
            self.engine = nil
            self.engineInputUID = nil
            return
        }
        self.finishAudio()
        self.task?.cancel()
        self.task = nil
        self.request = nil
        if self.engine?.isRunning == true {
            self.engine?.stop()
            self.engine?.reset()
        }
        self.engine = nil
        self.engineInputUID = nil
    }

    /// A reused engine keeps the device its input node was built for, so a different input needs a new engine.
    static func needsNewEngine(boundInputUID: String?, for selection: AudioInputDeviceResolution) -> Bool {
        boundInputUID != selection.resolvedUID
    }

    private func removeTap() {
        if self.tapInstalled {
            self.engine?.inputNode.removeTap(onBus: 0)
            self.tapInstalled = false
        }
    }
}
