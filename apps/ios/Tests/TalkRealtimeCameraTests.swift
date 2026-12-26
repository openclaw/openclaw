import Foundation
import OpenClawKit
import Testing
@preconcurrency import WebRTC
@testable import OpenClaw

@MainActor
struct TalkRealtimeCameraTests {
    @Test func `stopping a failed lens switch clears previously reported sharing without a live track`() {
        let manager = TalkModeManager(allowSimulatorCapture: true)
        let session = TalkRealtimeWebRTCSession(
            gateway: GatewayNodeSession(),
            sessionKey: "main",
            transcriptStore: TalkRealtimeTranscriptStore(),
            delegate: manager)
        session.stopCamera()
        #expect(!session.cameraSharingReported)
        session._test_reportCameraSharing(true)
        #expect(session.cameraSharingReported)
        #expect(session.cameraVideoTrack == nil)
        session.stopCamera()
        #expect(!session.cameraSharingReported)
        session.stopCamera()
        #expect(!session.cameraSharingReported)
        session.stop()
        manager.stop()
    }

    @Test func `stopping capture detaches audio before closing the peer`() throws {
        RTCInitializeSSL()
        let factory = RTCPeerConnectionFactory()
        let configuration = RTCConfiguration()
        configuration.sdpSemantics = .unifiedPlan
        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        let peer = try #require(factory.peerConnection(with: configuration, constraints: constraints, delegate: nil))
        let microphone = factory.audioTrack(with: factory.audioSource(with: constraints), trackId: "mic")
        let sender = try #require(peer.add(microphone, streamIds: ["test"]))
        let manager = TalkModeManager(allowSimulatorCapture: true)
        let session = TalkRealtimeWebRTCSession(
            gateway: GatewayNodeSession(),
            sessionKey: "main",
            transcriptStore: TalkRealtimeTranscriptStore(),
            delegate: manager)
        session._test_attachPeer(peer, microphone: microphone)
        session.stopMedia()
        #expect(!microphone.isEnabled)
        #expect(sender.track == nil)
        #expect(peer.signalingState != .closed)
        session.closeTransport()
        #expect(peer.signalingState == .closed)
    }

    @Test func `video offer negotiates H264 before camera capture starts`() async throws {
        RTCInitializeSSL()
        let factory = RTCPeerConnectionFactory(
            encoderFactory: RTCDefaultVideoEncoderFactory(),
            decoderFactory: RTCDefaultVideoDecoderFactory())
        let configuration = RTCConfiguration()
        configuration.sdpSemantics = .unifiedPlan
        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        let peer = try #require(factory.peerConnection(with: configuration, constraints: constraints, delegate: nil))
        defer { peer.close() }
        let camera = try TalkRealtimeCamera(factory: factory, peer: peer)
        #expect(!camera.track.isEnabled)
        let offer: RTCSessionDescription = try await withCheckedThrowingContinuation { continuation in
            peer.offer(for: constraints) { @Sendable offer, error in
                if let error {
                    continuation.resume(throwing: error)
                } else if let offer {
                    continuation.resume(returning: offer)
                } else {
                    continuation.resume(throwing: CancellationError())
                }
            }
        }
        #expect(offer.sdp.contains("m=video"))
        #expect(offer.sdp.contains("a=sendonly"))
        #expect(offer.sdp.contains("H264/90000"))
        #expect(!offer.sdp.contains("VP8/90000"))
        #expect(throws: (any Error).self) { try camera.validateNegotiation() }
        camera.stop()
        #expect(!camera.track.isEnabled)
    }
}
