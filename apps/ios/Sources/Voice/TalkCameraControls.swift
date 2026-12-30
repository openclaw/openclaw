import OpenClawKit
import SwiftUI
@preconcurrency import WebRTC

struct TalkCameraControls<Avatar: View>: View {
    let manager: TalkModeManager
    let agentName: String
    let status: String
    let endCall: () -> Void
    let showChat: () -> Void
    let setSpeakerphone: (Bool) -> Void
    @AppStorage(TalkDefaults.speakerphoneEnabledKey)
    private var speakerphoneEnabled = TalkDefaults.speakerphoneEnabledByDefault
    private let avatar: Avatar

    init(
        manager: TalkModeManager,
        agentName: String,
        status: String,
        endCall: @escaping () -> Void,
        showChat: @escaping () -> Void,
        setSpeakerphone: @escaping (Bool) -> Void,
        @ViewBuilder avatar: () -> Avatar)
    {
        self.manager = manager
        self.agentName = agentName
        self.status = status
        self.endCall = endCall
        self.showChat = showChat
        self.setSpeakerphone = setSpeakerphone
        self.avatar = avatar()
    }

    var body: some View {
        GeometryReader { geometry in
            let tileHeight = min(240, geometry.size.height * 0.4)
            ZStack(alignment: .bottomTrailing) {
                RadialGradient(
                    colors: [OpenClawBrand.surfaceRaised, OpenClawBrand.canvas],
                    center: .center,
                    startRadius: 24,
                    endRadius: max(geometry.size.width, geometry.size.height))
                    .ignoresSafeArea()
                VStack(spacing: 22) {
                    self.avatar
                    Text(verbatim: self.status)
                        .font(OpenClawType.title3)
                        .foregroundStyle(OpenClawBrand.textSecondary)
                        .multilineTextAlignment(.center)
                        .accessibilityIdentifier("talk-video-call-status")
                }
                .padding(.horizontal, 32)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(.bottom, tileHeight + 24)
                self.cameraTile
                    .frame(width: tileHeight * 2 / 3, height: tileHeight)
                    .padding(.trailing, 20)
                    .padding(.bottom, 24)
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            self.callHeader
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 16)
        }
        .background(OpenClawBrand.canvas)
        .preferredColorScheme(.dark)
        .interactiveDismissDisabled()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("talk-video-call")
    }

    private var callHeader: some View {
        VStack(spacing: 18) {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: self.agentName)
                        .font(OpenClawType.headline)
                        .foregroundStyle(OpenClawBrand.textStrong)
                        .lineLimit(1)
                    Label {
                        Text(self.manager.isCameraSharing
                            ? String(localized: "Video conversation") : String(localized: "Voice conversation"))
                            .font(OpenClawType.subhead)
                    } icon: {
                        Image(systemName: self.manager.isCameraSharing ? "video.fill" : "phone.fill")
                    }
                    .foregroundStyle(OpenClawBrand.textSecondary)
                }
                Spacer(minLength: 12)
                Button(action: self.endCall) {
                    Text("End")
                        .font(OpenClawType.subheadSemiBold)
                        .foregroundStyle(.white)
                        .padding(.horizontal, 24)
                        .frame(minHeight: 44)
                        .background(OpenClawBrand.danger, in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(String(localized: "End voice conversation"))
                .accessibilityIdentifier("chat-end-talk")
            }
            HStack {
                self.callButton(
                    symbol: "bubble.left.fill",
                    label: String(localized: "Show chat"),
                    identifier: "talk-video-show-chat",
                    active: false,
                    action: self.showChat)
                Spacer(minLength: 12)
                self.callButton(
                    symbol: self.speakerphoneEnabled ? "speaker.wave.2.fill" : "speaker.fill",
                    label: self.speakerphoneEnabled
                        ? String(localized: "Turn speaker off") : String(localized: "Turn speaker on"),
                    identifier: "talk-video-speaker",
                    active: self.speakerphoneEnabled)
                { self.setSpeakerphone(!self.speakerphoneEnabled) }
                Spacer(minLength: 12)
                self.callButton(
                    symbol: self.manager.isMicrophoneMuted ? "mic.slash.fill" : "mic.fill",
                    label: self.manager.isMicrophoneMuted
                        ? String(localized: "Unmute microphone") : String(localized: "Mute microphone"),
                    identifier: "chat-talk-microphone",
                    active: !self.manager.isMicrophoneMuted)
                {
                    Task { await self.manager.setMicrophoneMuted(!self.manager.isMicrophoneMuted) }
                }
                Spacer(minLength: 12)
                self.callButton(
                    symbol: self.manager.isCameraSharing ? "video.fill" : "video.slash.fill",
                    label: self.manager.isCameraSharing
                        ? String(localized: "Stop sharing camera") : String(localized: "Share camera"),
                    identifier: "talk-camera-toggle",
                    active: self.manager.isCameraSharing)
                { Task { await self.manager.toggleCameraSharing() } }
                    .disabled(!self.manager
                        .isCameraSharing && (self.manager.isCameraChanging || !self.manager.canShareCamera))
            }
            if let error = self.manager.cameraError {
                Text(verbatim: error)
                    .font(OpenClawType.footnote)
                    .foregroundStyle(OpenClawBrand.textSecondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("talk-camera-error")
            }
        }
        .padding(20)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 28))
    }

    private func callButton(
        symbol: String,
        label: String,
        identifier: String,
        active: Bool,
        action: @escaping () -> Void) -> some View
    {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 22, weight: .medium))
                .foregroundStyle(active ? OpenClawBrand.canvas : OpenClawBrand.textStrong)
                .frame(width: 52, height: 52)
                .background(active ? OpenClawBrand.textStrong : OpenClawBrand.surfaceRaised, in: Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityIdentifier(identifier)
    }

    private var cameraTile: some View {
        ZStack {
            if let track = self.manager.cameraVideoTrack, self.manager.isCameraSharing {
                TalkCameraPreview(track: track, mirrored: self.manager.isFrontCamera)
                    .accessibilityLabel(String(localized: "Live camera preview"))
            } else {
                VStack(spacing: 10) {
                    if self.manager.isCameraChanging {
                        ProgressView()
                    } else {
                        Image(systemName: "video.slash.fill")
                            .font(.system(size: 26, weight: .regular))
                    }
                    Text(self.manager.isCameraChanging
                        ? String(localized: "Connecting…") : String(localized: "Camera off"))
                        .font(OpenClawType.caption)
                        .multilineTextAlignment(.center)
                }
                .foregroundStyle(OpenClawBrand.textSecondary)
                .padding(12)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(OpenClawBrand.surfaceMuted)
        .clipShape(RoundedRectangle(cornerRadius: 20))
        .overlay {
            RoundedRectangle(cornerRadius: 20)
                .strokeBorder(OpenClawBrand.border, lineWidth: 0.5)
        }
        .overlay(alignment: .bottomTrailing) {
            if self.manager.isCameraSharing {
                Button {
                    Task { await self.manager.switchCamera() }
                } label: {
                    Image(systemName: "arrow.triangle.2.circlepath.camera.fill")
                        .font(.system(size: 18, weight: .medium))
                        .foregroundStyle(OpenClawBrand.textStrong)
                        .frame(width: 44, height: 44)
                        .background(.regularMaterial, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(String(localized: "Switch camera"))
                .accessibilityIdentifier("talk-camera-switch")
                .disabled(self.manager.isCameraChanging || !self.manager.canShareCamera)
                .padding(8)
            }
        }
        .shadow(color: .black.opacity(0.25), radius: 20, y: 8)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("talk-camera-tile")
    }
}

private struct TalkCameraPreview: UIViewRepresentable {
    let track: RTCVideoTrack
    let mirrored: Bool

    func makeUIView(context: Context) -> RTCMTLVideoView {
        let view = RTCMTLVideoView(frame: .zero)
        view.videoContentMode = .scaleAspectFill
        self.track.add(view)
        context.coordinator.track = self.track
        return view
    }

    func updateUIView(_ view: RTCMTLVideoView, context: Context) {
        if context.coordinator.track !== self.track {
            context.coordinator.track?.remove(view)
            self.track.add(view)
            context.coordinator.track = self.track
        }
        view.transform = self.mirrored ? CGAffineTransform(scaleX: -1, y: 1) : .identity
    }

    static func dismantleUIView(_ view: RTCMTLVideoView, coordinator: Coordinator) {
        coordinator.track?.remove(view)
        coordinator.track = nil
    }

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    final class Coordinator {
        var track: RTCVideoTrack?
    }
}
