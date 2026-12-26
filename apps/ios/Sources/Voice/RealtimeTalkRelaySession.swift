import AVFAudio
import Foundation
import OpenClawKit

private func makeRealtimeAudioTapBlock(
    inputSampleRate: Double,
    targetSampleRate: Double,
    onAudio: @escaping @Sendable (RealtimeTalkAudioFrame) -> Void) -> AVAudioNodeTapBlock
{
    { buffer, _ in
        // Core Audio invokes this on its realtime queue; the relay owns the hop
        // back to MainActor and never exposes AVAudioBuffer across that boundary.
        let encoded = RealtimeTalkPCM16Encoder.encode(
            buffer: buffer,
            inputSampleRate: inputSampleRate,
            targetSampleRate: targetSampleRate)
        guard !encoded.isEmpty else { return }
        onAudio(RealtimeTalkAudioFrame(
            data: encoded,
            timestampMs: (ProcessInfo.processInfo.systemUptime * 1000).rounded(),
            rms: Float(TalkAudioLevel.rms(buffer: buffer))))
    }
}

@MainActor
final class IOSRealtimeTalkAudioCapture: RealtimeTalkAudioCapturing {
    private static let bufferSize: AVAudioFrameCount = 2048
    /// With voice processing the reply player renders on this engine too: echo cancellation only
    /// removes output from its own I/O unit, so a separate playback engine would leave it uncancelled.
    let audioEngine = AVAudioEngine()
    private let voiceProcessing: Bool
    private var tappedInputNode: AVAudioInputNode?
    private var voiceProcessingActive = false
    private var configurationObserver: NSObjectProtocol?
    private var interruptionObserver: NSObjectProtocol?
    private(set) var isInterrupted = false
    private var onFailure: (@MainActor (String) -> Void)?
    /// Restarting the engine stops attached nodes; the owner of the reply player resumes it.
    var onEngineRestarted: (@MainActor () -> Void)?
    var activateAudioSession: (@MainActor () throws -> Void)?
    var onInterruptionChanged: (@MainActor () -> Void)?

    init(voiceProcessing: Bool) {
        self.voiceProcessing = voiceProcessing
    }

    var suppressesInputDuringOutput: Bool {
        // With echo cancellation the built-in speaker can stay full duplex. Without it, speaker
        // output bleeds into the mic even in voiceChat mode; headsets retain full-duplex barge-in.
        guard !self.voiceProcessingActive else { return false }
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        return outputs.contains { $0.portType == .builtInSpeaker }
    }

    func start(
        targetSampleRate: Double,
        onAudio: @escaping @Sendable (RealtimeTalkAudioFrame) -> Void,
        onFailure: @escaping @MainActor (String) -> Void) throws
    {
        self.stop()
        let input = self.audioEngine.inputNode
        // Must precede engine start; failure keeps the half-duplex speaker behavior.
        self.voiceProcessingActive = false
        if self.voiceProcessing {
            do {
                try input.setVoiceProcessingEnabled(true)
                self.voiceProcessingActive = true
            } catch {
                GatewayDiagnostics.log(
                    "talk realtime audio: voice processing unavailable: \(error.localizedDescription)")
            }
            // The reply player joins this engine after it starts. Create the output chain first; otherwise
            // play() can raise "player did not see an IO cycle" on the built-in speaker.
            _ = self.audioEngine.mainMixerNode
        }
        // Voice processing changes the input node's output format; tap what it delivers.
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw NSError(domain: "RealtimeTalkRelay", code: 5, userInfo: [
                NSLocalizedDescriptionKey: "Invalid realtime audio input format",
            ])
        }
        input.installTap(
            onBus: 0,
            bufferSize: Self.bufferSize,
            format: format,
            block: makeRealtimeAudioTapBlock(
                inputSampleRate: format.sampleRate,
                targetSampleRate: targetSampleRate,
                onAudio: onAudio))
        self.tappedInputNode = input
        self.onFailure = onFailure
        // Enabling voice processing reconfigures the I/O unit shortly after start and leaves the
        // engine stopped until someone starts it again. Engines without it keep their stop.
        if self.voiceProcessingActive {
            self.configurationObserver = NotificationCenter.default.addObserver(
                forName: .AVAudioEngineConfigurationChange,
                object: self.audioEngine,
                queue: .main)
            { [weak self] _ in
                MainActor.assumeIsolated { self?.restartAfterConfigurationChange() }
            }
        }
        // Without voice processing, replies play through a separate engine that this capture cannot resume.
        if self.voiceProcessing {
            self.interruptionObserver = NotificationCenter.default.addObserver(
                forName: AVAudioSession.interruptionNotification,
                object: AVAudioSession.sharedInstance(),
                queue: .main)
            { [weak self] notification in
                guard let rawType = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                      let type = AVAudioSession.InterruptionType(rawValue: rawType)
                else { return }
                MainActor.assumeIsolated { self?.handleInterruption(type) }
            }
        }
        self.audioEngine.prepare()
        try self.audioEngine.start()
    }

    func stop() {
        if let configurationObserver {
            NotificationCenter.default.removeObserver(configurationObserver)
            self.configurationObserver = nil
        }
        if let interruptionObserver {
            NotificationCenter.default.removeObserver(interruptionObserver)
            self.interruptionObserver = nil
        }
        self.isInterrupted = false
        self.onFailure = nil
        // Reading inputNode creates RemoteIO even when capture never started.
        // Cold relay cancellation must only tear down an already installed tap.
        self.tappedInputNode?.removeTap(onBus: 0)
        self.tappedInputNode = nil
        self.audioEngine.stop()
    }

    private func restartAfterConfigurationChange() {
        guard !self.isInterrupted else {
            self.resumeIfInterrupted()
            return
        }
        do {
            try self.restartStoppedEngine()
        } catch {
            // The relay presents this inside its localized "Realtime audio failed" issue.
            self.onFailure?(error.localizedDescription)
        }
    }

    private func handleInterruption(_ type: AVAudioSession.InterruptionType) {
        guard self.tappedInputNode != nil else { return }
        self.isInterrupted = type == .began
        guard type == .ended else {
            self.onInterruptionChanged?()
            return
        }
        do {
            try self.activateAudioSession?()
        } catch {
            self.onFailure?(error.localizedDescription)
            return
        }
        self.resumeCapture()
    }

    /// iOS does not promise to report the end of an interruption. Taking the audio back while a timer still rings
    /// silences the timer.
    func resumeIfInterrupted() {
        guard self.isInterrupted, !AVAudioSession.sharedInstance().isOtherAudioPlaying else { return }
        do {
            try self.activateAudioSession?()
        } catch {
            return
        }
        self.resumeCapture()
    }

    private func resumeCapture() {
        self.isInterrupted = false
        do {
            if !self.audioEngine.isRunning {
                // Otherwise iOS skips the audio that was left when the interruption stopped the engine.
                for case let player as AVAudioPlayerNode in self.audioEngine.attachedNodes {
                    player.pause()
                }
                try self.restartStoppedEngine()
            }
            self.onInterruptionChanged?()
        } catch {
            self.onFailure?(error.localizedDescription)
        }
    }

    private func restartStoppedEngine() throws {
        guard self.tappedInputNode != nil, !self.audioEngine.isRunning else { return }
        self.audioEngine.prepare()
        try self.audioEngine.start()
        self.onEngineRestarted?()
    }
}

extension RealtimeTalkRelayTransport {
    static func ios(gateway: GatewayNodeSession, route: GatewayNodeSessionRoute) -> Self {
        Self(
            subscribeServerEvents: { bufferingNewest in
                await gateway.subscribeServerEvents(bufferingNewest: bufferingNewest)
            },
            request: { method, params, timeoutMs in
                let response = try await gateway.request(
                    method: method,
                    params: params,
                    timeoutMs: timeoutMs,
                    ifCurrentRoute: route)
                guard await gateway.currentRoute() == route else { throw CancellationError() }
                return response
            },
            isCurrent: { await gateway.currentRoute() == route },
            supportsCloseDisposition: {
                await gateway.supportsServerCapability(.talkSessionCloseDisposition, ifCurrentRoute: route) == true
            },
            makeConsultCompletionSubscription: {
                await gateway.makeServerEventSubscription(matching: {
                    GatewayPush.event($0).isTerminalChatEvent
                })
            })
    }
}
