import OpenClawProtocol
import SwiftUI

struct WatchVoiceAvatar: Equatable {
    let imageSource: String?
    let text: String?

    init?(identity: AgentIdentityResult, agentID: String) {
        guard identity.agentid.utf8.elementsEqual(agentID.utf8) else { return nil }
        let source = identity.avatar?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let emoji = identity.emoji?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.imageSource = source.hasPrefix("data:image/") || source.hasPrefix("https://") ? source : nil
        self.text = !emoji.isEmpty ? emoji : (self.imageSource == nil && source.count == 1 ? source : nil)
        guard self.imageSource != nil || self.text != nil else { return nil }
    }
}

struct WatchRealtimeCallView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.isLuminanceReduced) private var isLuminanceReduced

    @State private var settingFailed = false
    @State private var avatar: WatchVoiceAvatar?

    let directNode: WatchDirectNode

    private var controller: WatchRealtimeCallController {
        self.directNode.voiceCall
    }

    private var statusText: String {
        switch self.controller.state {
        case .idle:
            if self.directNode.voiceConnection == nil {
                String(localized: "Connect your watch")
            } else {
                String(localized: "Ready to talk")
            }
        case .preparingAudio: String(localized: "Preparing microphone…")
        case .connectingGateway: String(localized: "Connecting to Gateway…")
        case .choosingAgent:
            if let favorite = self.directNode.preferredVoiceAgentID,
               !self.controller.agents.contains(where: { $0.id.utf8.elementsEqual(favorite.utf8) })
            {
                String(localized: "Favorite unavailable")
            } else {
                String(localized: "Choose an agent")
            }
        case .connectingVoice: String(localized: "Connecting voice…")
        case .active:
            if self.controller.outputLevel > 0.01 {
                String(localized: "Speaking")
            } else if self.controller.taskCompleted {
                String(localized: "Task complete")
            } else if self.controller.isWorking {
                String(localized: "Working…")
            } else if self.controller.isMuted {
                String(localized: "Microphone muted")
            } else {
                String(localized: "Listening")
            }
        case .reconnecting: String(localized: "Reconnecting…")
        case .stopping: String(localized: "Ending call…")
        case .failed: String(localized: "Call unavailable")
        }
    }

    private var mood: OpenClawMascotMood {
        if self.controller.errorText != nil { return .sad }
        switch self.controller.state {
        case .idle, .stopping: return .idle
        case .choosingAgent, .preparingAudio, .connectingGateway, .connectingVoice: return .curious
        case .reconnecting: return .thinking
        case .failed: return .sad
        case .active:
            if self.controller.taskCompleted { return .celebrating }
            if self.controller.outputLevel > 0.01 { return .attentive }
            if self.controller.isWorking { return .thinking }
            return self.controller.isMuted ? .idle : .attentive
        }
    }

    private var voice: WatchMascot.Voice {
        guard self.controller.state == .active else { return .idle }
        if self.controller.outputLevel > 0.01 { return .speaking(self.controller.outputLevel) }
        if self.controller.isMuted || self.controller.isWorking { return .idle }
        return .listening(self.controller.inputLevel)
    }

    private var waveformPhase: TalkWaveformPhase {
        switch self.voice {
        case let .speaking(level): .speaking(level: Double(level))
        case let .listening(level):
            .listening(level: Double(level), speechActive: level > 0.05)
        case .idle: self.controller.isWorking ? .thinking : .idle
        }
    }

    private var selectedAgentName: String? {
        guard let selectedID = self.controller.selectedAgentID else { return nil }
        let agent = self.controller.agents.first { $0.id.utf8.elementsEqual(selectedID.utf8) }
        return agent?.name ?? selectedID
    }

    private var avatarAgentID: String? {
        guard self.directNode.useVoiceAvatar, self.controller.state == .active else { return nil }
        return self.controller.selectedAgentID
    }

    var body: some View {
        VStack(spacing: 2) {
            GeometryReader { space in
                self.details(availableHeight: space.size.height)
            }

            if self.controller.state != .choosingAgent,
               self.controller.hasCall || self.directNode.voiceConnection != nil
            {
                self.controls
                    .padding(.horizontal, 14)
                    .padding(.bottom, 18)
            }
        }
        .ignoresSafeArea(.container, edges: .bottom)
        .background(WatchClawStyle.background.ignoresSafeArea())
        .navigationTitle(Text(verbatim: self.selectedAgentName ?? String(localized: "Talk on Watch")))
        .toolbar(.visible, for: .navigationBar)
        .task(id: self.avatarAgentID) {
            self.avatar = nil
            guard let agentID = self.avatarAgentID else { return }
            let avatar = await self.controller.voiceAvatar(for: agentID)
            guard !Task.isCancelled else { return }
            self.avatar = avatar
        }
        .alert("Could not save Watch setting", isPresented: self.$settingFailed) {
            Button("OK") {}
        } message: {
            Text("Check your Watch connection and try again. The previous setting is still in use.")
        }
    }

    private func details(availableHeight: CGFloat) -> some View {
        let room = availableHeight - (self.controller.errorText == nil ? 33 : 68)
        let compactError = self.controller.errorText != nil && room < 34
        let size = max(34, min(self.controller.hasCall ? 87 : 54, room))
        return ScrollView {
            VStack(alignment: .leading, spacing: 5) {
                if !compactError, self.directNode.voiceConnection != nil, self.controller.state != .choosingAgent {
                    Group {
                        if let avatar = self.avatar, self.avatarAgentID != nil {
                            WatchClawAvatar(size: size, imageSource: avatar.imageSource, text: avatar.text)
                                .accessibilityHidden(true)
                        } else {
                            WatchMascot(mood: self.mood, size: size, voice: self.voice)
                        }
                    }
                    .frame(maxWidth: .infinity)
                }

                HStack(spacing: 6) {
                    if self.directNode.voiceConnection == nil {
                        WatchMascot(mood: .curious, size: 37)
                    }
                    Text(self.statusText)
                        .font(WatchClawType.body(size: 13, weight: .semibold))
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("watch-voice-status")
                }
                .frame(maxWidth: .infinity)

                if let errorText = self.controller.errorText {
                    Text(verbatim: errorText)
                        .font(WatchClawType.body(size: 12))
                        .foregroundStyle(WatchClawStyle.accent)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if self.directNode.voiceConnection == nil {
                    self.setupGuidance
                } else if !self.controller.hasCall, let connection = self.directNode.voiceConnection {
                    self.audioSetting(for: connection)
                    Text("Send call audio through your paired Gateway instead of directly to the voice provider.")
                        .font(WatchClawType.body(size: 12))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    self.presentationSettings(for: connection)
                    Text("Keep OpenClaw on screen until connected. Tap the red phone to end the call.")
                        .font(WatchClawType.body(size: 12))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if self.controller.state == .choosingAgent, let connection = self.directNode.voiceConnection {
                    self.agentChoices(for: connection)
                } else if self.controller.hasCall, self.directNode.voiceConnection?.useGatewayAudio == true {
                    Text("Audio via Gateway")
                        .font(WatchClawType.captionSemiBold)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity)
                }

                if !self.controller.latestUserTranscript.isEmpty {
                    self.transcript(title: "You", text: self.controller.latestUserTranscript)
                }
                if !self.controller.latestAssistantTranscript.isEmpty {
                    self.transcript(title: "Claw", text: self.controller.latestAssistantTranscript)
                }

                if self.scenePhase == .active, self.controller.state == .idle,
                   self.directNode.voiceConnection != nil, let endpoint = self.directNode.endpointText
                {
                    WatchGatewayAddress(endpoint: endpoint)
                        .id(endpoint)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollIndicators(.hidden)
    }

    private func audioSetting(for connection: WatchVoiceConnection) -> some View {
        Toggle(isOn: Binding(
            get: { connection.useGatewayAudio },
            set: { enabled in
                self.settingFailed = !self.directNode.setGatewayAudio(enabled, for: connection)
            })) {
                Text("Gateway audio")
                    .font(WatchClawType.body(size: 13, weight: .semibold))
            }
            .accessibilityIdentifier("watch-voice-gateway-audio")
                .accessibilityHint(
                    "Send call audio through your paired Gateway instead of directly to the voice provider.")
    }

    private var setupGuidance: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("On iPhone, open OpenClaw → Settings → Accessories → Apple Watch → Connect Apple Watch.")
                .font(WatchClawType.body(size: 12))
                .fixedSize(horizontal: false, vertical: true)
            if self.directNode.isConfigured {
                Text(verbatim: self.directNode.statusText)
                    .font(WatchClawType.caption2)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    @ViewBuilder private func presentationSettings(for connection: WatchVoiceConnection) -> some View {
        Toggle(isOn: Binding(
            get: { self.directNode.useVoiceAvatar },
            set: { enabled in
                self.settingFailed = !self.directNode.setVoiceAvatar(enabled, for: connection)
            })) {
                Text("Agent avatar")
                    .font(WatchClawType.body(size: 13, weight: .semibold))
            }
            .accessibilityIdentifier("watch-voice-avatar")
        if let favorite = self.directNode.preferredVoiceAgentID {
            HStack {
                Text("Favorite")
                Spacer()
                Text(verbatim: favorite)
                    .lineLimit(2)
            }
            .font(WatchClawType.captionSemiBold)
            Button("Clear favorite") {
                self.settingFailed = !self.directNode.setVoiceFavorite(nil, for: connection)
            }
            .font(WatchClawType.body(size: 13, weight: .semibold))
        }
    }

    private func agentChoices(for connection: WatchVoiceConnection) -> some View {
        VStack(spacing: 6) {
            ForEach(self.controller.agents, id: \.id) { agent in
                let favorite = self.directNode.preferredVoiceAgentID?.utf8.elementsEqual(agent.id.utf8) == true
                HStack(spacing: 4) {
                    Button {
                        self.controller.selectAgent(agent.id)
                    } label: {
                        HStack(spacing: 6) {
                            Text(verbatim: agent.name ?? agent.id)
                                .font(WatchClawType.body(size: 13, weight: .semibold))
                                .lineLimit(2)
                            Spacer(minLength: 0)
                            Image(systemName: "chevron.right")
                                .font(WatchClawType.symbol(size: 10, weight: .semibold))
                        }
                        .padding(.horizontal, 10)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .background(WatchClawStyle.raised, in: RoundedRectangle(cornerRadius: 14))
                    }
                    .buttonStyle(.plain)
                    Button {
                        self.settingFailed = !self.directNode.setVoiceFavorite(
                            favorite ? nil : agent.id,
                            for: connection)
                    } label: {
                        Image(systemName: favorite ? "star.fill" : "star")
                            .font(WatchClawType.symbol(size: 18, weight: .semibold))
                            .foregroundStyle(favorite ? WatchClawStyle.accent : .primary)
                            .frame(width: 44, height: 44)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(favorite ? Text("Remove favorite") : Text("Set as favorite"))
                    .accessibilityValue(Text(verbatim: agent.name ?? agent.id))
                }
            }
            Text("Star for one-tap Talk")
                .font(WatchClawType.body(size: 12))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.bottom, 18)
        }
    }

    @ViewBuilder private var controls: some View {
        if self.controller.hasCall {
            HStack(spacing: 6) {
                Button {
                    self.controller.setMuted(!self.controller.isMuted)
                } label: {
                    Image(systemName: self.controller.isMuted ? "mic.fill" : "mic.slash.fill")
                        .font(WatchClawType.symbol(size: 18, weight: .semibold))
                        .frame(width: 44, height: 44)
                        .background(
                            self.controller.isMuted ? WatchClawStyle.accent : WatchClawStyle.raised,
                            in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(self.controller.state != .active)
                .accessibilityLabel(self.controller.isMuted ? "Unmute" : "Mute")
                .accessibilityIdentifier("watch-voice-mute")

                TalkWaveformView(phase: self.isLuminanceReduced ? .idle : self.waveformPhase)
                    .frame(maxWidth: .infinity, maxHeight: 28)
                    .accessibilityHidden(true)

                Button {
                    self.controller.end()
                } label: {
                    Image(systemName: "phone.down.fill")
                        .font(WatchClawType.symbol(size: 20, weight: .semibold))
                        .frame(width: 44, height: 44)
                        .background(WatchClawStyle.hotGradient, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(self.controller.state == .stopping)
                .accessibilityLabel("End")
                .accessibilityIdentifier("watch-voice-end")
            }
        } else {
            Button(action: self.startCall) {
                Text(self.controller.state == .failed ? "Try Again" : "Start")
                    .font(WatchClawType.captionBold)
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .background(WatchClawStyle.hotGradient, in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(self.directNode.voiceConnection == nil || self.scenePhase != .active)
            .accessibilityHint("Starts the microphone and connects directly to your Gateway")
            .accessibilityIdentifier("watch-voice-start")
        }
    }

    private func transcript(title: LocalizedStringKey, text: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(WatchClawType.label())
                .foregroundStyle(WatchClawStyle.accent)
            Text(verbatim: text)
                .font(WatchClawType.body(size: 13))
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(WatchClawStyle.surface, in: RoundedRectangle(cornerRadius: 14))
    }

    private func startCall() {
        guard self.scenePhase == .active else { return }
        self.directNode.startVoiceCall()
    }
}

private struct WatchGatewayAddress: View {
    let endpoint: String
    @State private var isRevealed = false

    var body: some View {
        Button {
            self.isRevealed.toggle()
        } label: {
            if self.isRevealed {
                Text(verbatim: self.endpoint)
                    .font(WatchClawType.caption2)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityHint("Hide Gateway address")
            } else {
                Text("Show Gateway address")
                    .font(WatchClawType.captionSemiBold)
            }
        }
        .accessibilityIdentifier("watch-voice-gateway-address")
    }
}
