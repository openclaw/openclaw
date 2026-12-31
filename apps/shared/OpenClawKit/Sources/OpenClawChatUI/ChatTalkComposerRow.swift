import OpenClawKit
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// What the composer says about a live voice conversation: one phrase, one live mark, one announcement.
/// End Talk reads the same phrase as its value, so the two never disagree. The transcript keeps
/// its own turn status; nothing here describes the agent's work.
struct ChatTalkPresentation: Equatable {
    enum Mark: Equatable {
        case connecting
        /// Moves with the microphone (listening) or the agent's voice (speaking).
        case meter(listening: Bool)
        case muted
        /// The app's working claw, at rest: the transcript row above it is the one that moves.
        case thinking
        case issue
    }

    /// What the row shows: the state, or the person's words while they speak.
    let text: String
    /// The state alone. VoiceOver announces it when it changes and reads it as the End Talk button's value.
    let status: String
    let mark: Mark
    /// The shown text is what the recognizer heard, so a long phrase keeps its end in view.
    let showsHeardWords: Bool
    /// An access issue the person fixes in Settings.
    let offersSettings: Bool

    init(control: OpenClawChatTalkControl) {
        let heard = control.partialTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
        var showsHeardWords = false
        var offersSettings = false
        let status: String
        let mark: Mark
        switch control.resolvedPhase {
        case .connecting:
            status = String(localized: "Connecting…")
            mark = .connecting
        case .listening where control.isMicrophoneMuted:
            status = String(localized: "Muted")
            mark = .muted
        case .listening:
            status = String(localized: "Listening")
            mark = .meter(listening: true)
            showsHeardWords = !heard.isEmpty
        case .thinking:
            status = String(localized: "Waiting for a reply")
            mark = .thinking
        case .speaking:
            status = String(localized: "Speaking")
            mark = .meter(listening: false)
        case let .issue(issue):
            status = Self.text(for: issue)
            mark = .issue
            offersSettings = (issue == .microphoneAccess || issue == .speechRecognitionAccess) &&
                control.openSettings != nil
        }
        self.status = status
        self.text = showsHeardWords ? heard : status
        self.mark = mark
        self.showsHeardWords = showsHeardWords
        self.offersSettings = offersSettings
    }

    static func text(for issue: OpenClawChatTalkIssue) -> String {
        switch issue {
        case .microphoneAccess: String(localized: "No mic access")
        case .speechRecognitionAccess: String(localized: "No speech access")
        case .offline: String(localized: "Offline")
        case .notAllowed: String(localized: "Talk needs approval")
        case .approvalRequested: String(localized: "Waiting for approval")
        case .startFailed: String(localized: "Couldn’t start Talk")
        case .replyFailed: String(localized: "Couldn’t get a reply")
        case .speechFailed: String(localized: "Couldn’t play audio")
        }
    }
}

extension OpenClawChatTalkControl {
    /// The state as the Talk row says it, for any other place that names it (the chat header's VoiceOver label).
    public var statusPhrase: String {
        ChatTalkPresentation(control: self).status
    }
}

#if os(iOS)
@MainActor
struct ChatTalkCallBar: View {
    let control: OpenClawChatTalkControl
    let sessionKey: String

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOverEnabled
    @ScaledMetric(relativeTo: .body) private var markDiameter: CGFloat = 36
    private static let touchSize = CleanChatComposerMetrics.controlTouchSize

    var body: some View {
        let presentation = ChatTalkPresentation(control: self.control)
        HStack(spacing: 10) {
            self.callState(presentation)
            if presentation.offersSettings, let openSettings = self.control.openSettings {
                Button(action: openSettings) {
                    Text("Settings")
                        .font(OpenClawChatTypography.body)
                        .fontWeight(.semibold)
                        .foregroundStyle(.primary)
                        .frame(minHeight: CleanChatComposerMetrics.controlTouchSize)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text("Open Settings"))
                .accessibilityIdentifier("chat-talk-open-settings")
            }
            HStack(spacing: 6) {
                if presentation.mark != .issue, let toggleMicrophone = self.control.toggleMicrophone {
                    self.muteButton(toggleMicrophone)
                }
                self.endButton(presentation)
            }
        }
        .padding(.leading, 6)
        .padding(.trailing, 2)
        .padding(.vertical, 2)
        .modifier(ChatTalkCallBarSurface())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-talk-row")
        .onChange(of: presentation.status) { _, status in
            // Once per change of state; the heard words are never announced over the person's voice.
            guard self.voiceOverEnabled else { return }
            AccessibilityNotification.Announcement(status).post()
        }
    }

    private func endButton(_ presentation: ChatTalkPresentation) -> some View {
        let accessibility = ChatComposerPrimaryAccessibility.talk(
            isActive: true,
            isConnected: self.control.isGatewayConnected,
            liveStatus: presentation.status)
        return Button {
            self.control.toggle(self.sessionKey)
        } label: {
            Image(systemName: "phone.down.fill")
                .font(OpenClawChatTypography.composerGlyph)
                .foregroundStyle(.white)
                .frame(width: self.markDiameter, height: self.markDiameter)
                .background(CleanChatComposerMetrics.sendFill, in: Circle())
                .overlay {
                    Circle().strokeBorder(
                        Color.white.opacity(CleanChatComposerMetrics.sendBorderOpacity(enabled: true)),
                        lineWidth: 1)
                }
                .frame(width: Self.touchSize, height: Self.touchSize)
                .contentShape(Rectangle())
        }
        .buttonStyle(ChatComposerPrimaryButtonStyle())
        .accessibilityLabel(Text(self.control.endAccessibilityLabel ?? accessibility.label))
        .accessibilityValue(Text(accessibility.value))
        .accessibilityIdentifier("chat-end-talk")
        .chatActionContextMenu {
            ChatTalkInputDeviceMenu(control: self.control)
        }
    }

    private func muteButton(_ toggle: @escaping @MainActor () -> Void) -> some View {
        let muted = self.control.isMicrophoneMuted
        return Button(action: toggle) {
            ChatComposerMicSymbol.image(muted: muted)
                .font(OpenClawChatTypography.composerMicGlyph)
                .foregroundStyle(muted ? Color(uiColor: OpenClawIOSBrand.danger) : .primary)
                .contentTransition(.symbolEffect(.replace))
                .frame(width: self.markDiameter, height: self.markDiameter)
                .modifier(ChatTalkGlassDisc())
                .frame(width: Self.touchSize, height: Self.touchSize)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        // As in the Phone app: one Mute button that reads as selected while the microphone is off.
        .accessibilityLabel(Text("Mute"))
        .accessibilityAddTraits(muted ? .isSelected : [])
        .accessibilityIdentifier("chat-talk-microphone")
    }

    @ViewBuilder
    private func callState(_ presentation: ChatTalkPresentation) -> some View {
        if let showCall = self.control.showCall, !presentation.offersSettings {
            Button(action: showCall) {
                HStack(spacing: 8) {
                    self.state(presentation)
                    Image(systemName: "chevron.up")
                        .font(OpenClawChatTypography.caption)
                        .foregroundStyle(CleanChatComposerMetrics.footerInk)
                }
                .frame(maxWidth: .infinity, minHeight: Self.touchSize, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Return to call"))
            .accessibilityValue(Text(presentation.status))
            .accessibilityIdentifier("chat-show-talk")
        } else {
            self.state(presentation)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func state(_ presentation: ChatTalkPresentation) -> some View {
        HStack(spacing: 10) {
            self.mark(presentation.mark)
                .frame(width: 22, height: 16)
                .frame(width: self.markDiameter, height: self.markDiameter)
                .background(Color.primary.opacity(0.08), in: Circle())
                .accessibilityHidden(true)
            Text(presentation.text)
                .font(OpenClawChatTypography.body)
                .foregroundStyle(presentation.showsHeardWords ? .primary : CleanChatComposerMetrics.footerStrongInk)
                .lineLimit(self.dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                .truncationMode(presentation.showsHeardWords ? .head : .tail)
                .accessibilityLabel(Text(presentation.status))
                .accessibilityIdentifier("chat-talk-status")
        }
    }

    @ViewBuilder
    private func mark(_ mark: ChatTalkPresentation.Mark) -> some View {
        switch mark {
        case .connecting:
            ProgressView().controlSize(.small).tint(CleanChatComposerMetrics.footerInk)
        case let .meter(listening):
            TalkWaveformView(
                phase: listening
                    ? .listening(
                        level: self.control.resolvedLevel,
                        speechActive: !self.control.partialTranscript.isEmpty)
                    : .speaking(level: self.control.resolvedLevel),
                palette: chatTalkNeutralPalette)
        case .muted:
            TalkWaveformView(phase: .idle, palette: chatTalkNeutralPalette)
        case .thinking:
            ChatWorkingClawView(parked: true, tint: CleanChatComposerMetrics.footerInk)
                .scaleEffect(0.8)
        case .issue:
            Image(systemName: "exclamationmark.circle")
                .font(OpenClawChatTypography.composerGlyph)
                .foregroundStyle(CleanChatComposerMetrics.footerInk)
        }
    }
}

private struct ChatTalkCallBarSurface: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.glassEffect(.regular, in: .capsule)
        } else {
            content.background(.regularMaterial, in: Capsule())
        }
    }
}

private struct ChatTalkGlassDisc: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.glassEffect(.regular.interactive(), in: Circle())
        } else {
            content.background(.regularMaterial, in: Circle())
        }
    }
}

/// The live mark in the composer's own ink: color stays with the main button.
private let chatTalkNeutralPalette = TalkWaveformPalette(
    active: [.primary.opacity(0.7), .primary.opacity(0.45), .primary.opacity(0.25)],
    inactive: [.primary.opacity(0.3)])

extension OpenClawChatComposer {
    var cleanComposerCardContent: some View {
        VStack(spacing: 0) {
            if self.isTalkLive, self.talkControl?.messageReplyOutput == .chatOnly,
               self.isFocused || self.hasComposerContent
            {
                self.talkChatOnlyNotice
            }
            self.cleanComposerDraft
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    var talkTransition: ChatTalkTransition {
        ChatTalkTransition(isTalkLive: self.isTalkLive, isFocused: self.$isFocused)
    }

    @ViewBuilder
    var talkCallBar: some View {
        if self.isTalkLive, let talkControl {
            ChatTalkCallBar(control: talkControl, sessionKey: self.viewModel.sessionKey)
                .padding(.bottom, 4)
                .transition(.opacity.combined(with: .move(edge: .bottom)))
        }
    }

    private var talkChatOnlyNotice: some View {
        Text("This voice connection can’t read replies to messages aloud. They appear in chat.")
            .font(OpenClawChatTypography.caption)
            .foregroundStyle(CleanChatComposerMetrics.footerStrongInk)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, CleanChatComposerMetrics.editorInlineInset)
            .padding(.top, 10)
            .accessibilityIdentifier("chat-talk-chat-only")
    }

    var isTalkLive: Bool {
        self.composerChrome == .clean && self.talkControl?.isEnabled == true
    }
}

/// Entering and leaving Talk is one cross-fade of the card's content; the card keeps its place.
struct ChatTalkTransition: ViewModifier {
    let isTalkLive: Bool
    @Binding var isFocused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            // Content entering and leaving in place: ease-out, as short as the main button's own cross-fade.
                .animation(self.reduceMotion ? nil : .easeOut(duration: 0.2), value: self.isTalkLive)
                .onChange(of: self.isTalkLive) { _, live in
                    guard live else { return }
                    // A false focus request is not a blur in the text view, so put the keyboard away directly.
                    self.isFocused = false
                    UIApplication.shared.sendAction(
                        #selector(UIResponder.resignFirstResponder),
                        to: nil,
                        from: nil,
                        for: nil)
                }
    }
}
#endif
