import AudioToolbox
import AVFoundation
import Foundation
import Speech

/// Only the test executable sees these stand-ins for the Apple audio and Speech
/// classes. The production capture owner still configures the request, checks
/// the Core Audio input, installs a tap, and starts a recognition task.
final class SFSpeechRecognizer {
    let locale: Locale
    let isAvailable = true
    let supportsOnDeviceRecognition = true

    init?(locale: Locale = .current) {
        self.locale = locale
    }

    static func authorizationStatus() -> SFSpeechRecognizerAuthorizationStatus {
        .authorized
    }

    static func requestAuthorization(_ callback: @escaping (SFSpeechRecognizerAuthorizationStatus) -> Void) {
        callback(.authorized)
    }

    func recognitionTask(
        with request: SFSpeechAudioBufferRecognitionRequest,
        resultHandler: @escaping (SFSpeechRecognitionResult?, Error?) -> Void) -> SFSpeechRecognitionTask
    {
        precondition(request.requiresOnDeviceRecognition && request.shouldReportPartialResults)
        return SFSpeechRecognitionTask()
    }
}

final class SFSpeechAudioBufferRecognitionRequest {
    var requiresOnDeviceRecognition = false
    var shouldReportPartialResults = false
    var taskHint = SFSpeechRecognitionTaskHint.unspecified

    func append(_ buffer: AVAudioPCMBuffer) {}
    func endAudio() {}
}

final class SFSpeechRecognitionTask {
    func cancel() {}
}

final class AVAudioEngine {
    let inputNode = AVAudioInputNode()
    private(set) var isRunning = false

    func prepare() {}
    func start() throws {
        self.isRunning = true
        CoreAudioInputFixture.shared.captureAttempt()
    }

    func stop() {
        self.isRunning = false
    }

    func reset() {}
}

final class AVAudioInputNode {
    let audioUnit: AudioUnit? = nil

    func outputFormat(forBus bus: AVAudioNodeBus) -> AVAudioFormat {
        AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 1)!
    }

    func installTap(
        onBus bus: AVAudioNodeBus,
        bufferSize: AVAudioFrameCount,
        format: AVAudioFormat?,
        block: @escaping AVAudioNodeTapBlock) {}
    func removeTap(onBus bus: AVAudioNodeBus) {}
}
