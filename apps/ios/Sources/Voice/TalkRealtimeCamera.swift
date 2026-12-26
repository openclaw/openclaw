import AVFoundation
import Foundation
import UIKit
@preconcurrency import WebRTC

@MainActor
final class TalkRealtimeCamera {
    let track: RTCVideoTrack
    private let source: RTCVideoSource
    private let sender: RTCRtpSender
    private let transceiver: RTCRtpTransceiver
    private var capturer: RTCCameraVideoCapturer?
    private var generation = 0

    init(factory: RTCPeerConnectionFactory, peer: RTCPeerConnection) throws {
        self.source = factory.videoSource()
        self.source.adaptOutputFormat(toWidth: 1280, height: 720, fps: 15)
        self.track = factory.videoTrack(with: self.source, trackId: "openclaw-ios-camera")
        self.track.isEnabled = false
        let configuration = RTCRtpTransceiverInit()
        configuration.direction = .sendOnly
        guard let transceiver = peer.addTransceiver(of: .video, init: configuration) else {
            throw Self.failure(String(localized: "Couldn’t prepare live camera video."))
        }
        let codecs = factory.rtpSenderCapabilities(forKind: kRTCMediaStreamTrackKindVideo).codecs
            .filter { $0.name.caseInsensitiveCompare("H264") == .orderedSame }
        guard !codecs.isEmpty else {
            throw Self.failure(String(localized: "H.264 video is unavailable on this device."))
        }
        try transceiver.setCodecPreferences(codecs, error: ())
        self.sender = transceiver.sender
        self.transceiver = transceiver
    }

    func validateNegotiation() throws {
        var direction = RTCRtpTransceiverDirection.inactive
        guard self.transceiver.currentDirection(&direction), direction == .sendOnly || direction == .sendRecv else {
            throw Self.failure(String(localized: "Live camera video was not accepted. You can keep talking."))
        }
    }

    static func requestPermission(isCurrent: @escaping @MainActor @Sendable () -> Bool) async -> Bool {
        guard isCurrent(), UIApplication.shared.applicationState == .active else { return false }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            return true
        case .notDetermined:
            return await PermissionRequestBridge.awaitRequest(isCurrent: isCurrent) { completion in
                AVCaptureDevice.requestAccess(for: .video, completionHandler: completion)
            }
        default:
            return false
        }
    }

    func start(
        front: Bool,
        isCurrent: @escaping @MainActor () -> Bool) async throws
    {
        self.generation += 1
        let generation = self.generation
        if let previous = self.capturer {
            self.track.isEnabled = false
            self.sender.track = nil
            self.capturer = nil
            await withCheckedContinuation { continuation in
                previous.stopCapture { @Sendable in continuation.resume() }
            }
        }
        guard self.generation == generation, isCurrent(), UIApplication.shared.applicationState == .active,
              AVCaptureDevice.authorizationStatus(for: .video) == .authorized
        else { throw CancellationError() }
        let position: AVCaptureDevice.Position = front ? .front : .back
        guard let device = RTCCameraVideoCapturer.captureDevices().first(where: { $0.position == position }),
              let format = Self.captureFormat(for: device)
        else { throw Self.failure(String(localized: "This camera is unavailable. You can keep talking.")) }
        let capture = RTCCameraVideoCapturer(delegate: self.source)
        self.capturer = capture
        do {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                capture.startCapture(with: device, format: format, fps: 15) { @Sendable error in
                    if let error {
                        continuation.resume(throwing: error)
                    } else {
                        continuation.resume()
                    }
                }
            }
            guard self.generation == generation, isCurrent(), UIApplication.shared.applicationState == .active,
                  AVCaptureDevice.authorizationStatus(for: .video) == .authorized
            else {
                await capture.stopCapture()
                throw CancellationError()
            }
            self.sender.track = self.track
            self.track.isEnabled = true
        } catch {
            if self.generation == generation { self.stop() }
            throw error
        }
    }

    func stop() {
        self.generation += 1
        self.track.isEnabled = false
        self.sender.track = nil
        let capture = self.capturer
        self.capturer = nil
        capture?.stopCapture { @Sendable [capture] in _ = capture }
    }

    private static func captureFormat(for device: AVCaptureDevice) -> AVCaptureDevice.Format? {
        RTCCameraVideoCapturer.supportedFormats(for: device)
            .filter { $0.videoSupportedFrameRateRanges.contains { $0.minFrameRate <= 15 && $0.maxFrameRate >= 15 } }
            .min { lhs, rhs in
                func distance(_ format: AVCaptureDevice.Format) -> Int32 {
                    let size = CMVideoFormatDescriptionGetDimensions(format.formatDescription)
                    return abs(size.width - 1280) + abs(size.height - 720)
                }
                return distance(lhs) < distance(rhs)
            }
    }

    private static func failure(_ message: String) -> NSError {
        NSError(domain: "TalkRealtimeCamera", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
}
