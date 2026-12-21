import SwiftUI

/// Host-provided voice-note recording state for the shared chat composer.
public struct OpenClawChatVoiceNoteControl {
    public var recorder: OpenClawVoiceNoteRecorder
    public var isTalkActive: Bool

    public init(recorder: OpenClawVoiceNoteRecorder, isTalkActive: Bool) {
        self.recorder = recorder
        self.isTalkActive = isTalkActive
    }
}

struct OpenClawVoiceNoteButton: View {
    let control: OpenClawChatVoiceNoteControl
    let isComposerEnabled: Bool
    let isAttachmentInputEnabled: Bool

    var isRecordingEnabled: Bool {
        self.isComposerEnabled
            && self.isAttachmentInputEnabled
            && !self.control.isTalkActive
            && !self.control.recorder.isRequestingPermission
    }

    var body: some View {
        Button {
            Task { await self.control.recorder.start() }
        } label: {
            if self.control.recorder.isRequestingPermission {
                ProgressView()
                    .controlSize(.mini)
            } else {
                Image(systemName: "mic")
                    .font(OpenClawChatTypography.display(size: 15, weight: .semibold, relativeTo: .subheadline))
            }
        }
        .help("Record Voice Note")
        .accessibilityLabel("Record voice note")
        .accessibilityIdentifier("chat-voice-note-record")
        .buttonStyle(.bordered)
        .controlSize(.small)
        .foregroundStyle(.secondary)
        .contentShape(Rectangle())
        .disabled(!self.isRecordingEnabled)
    }
}

private struct VoiceNoteMeter: View {
    let recorder: OpenClawVoiceNoteRecorder

    var body: some View {
        Circle()
            .fill(OpenClawChatTheme.danger)
            .frame(width: 9, height: 9)

        #if os(iOS)
        ChatDictationWaveform(phase: .listening) { self.recorder.level }
            .frame(maxWidth: .infinity)
        #else
        TalkWaveformView(phase: .listening(level: self.recorder.level, speechActive: false))
            .frame(maxWidth: .infinity, minHeight: 26, maxHeight: 26)
            .accessibilityLabel("Recording")
        #endif

        let duration = openClawVoiceNoteDurationLabel(self.recorder.elapsedSeconds)
        Text(duration)
            .font(OpenClawChatTypography.mono(size: 13, relativeTo: .footnote))
            .foregroundStyle(.secondary)
            #if os(iOS)
            .fixedSize()
            .accessibilityLabel("Recording")
            .accessibilityValue(Text(duration))
            #endif
    }
}

#if os(iOS)
struct PhoneVoiceNoteRecordingRow: View {
    let recorder: OpenClawVoiceNoteRecorder
    let canSend: Bool
    let sessionKey: String
    var isHeld = false
    var isNearingCancel = false
    let send: () -> Void

    private var canAct: Bool {
        self.recorder.isRecording || self.recorder.completedRecording != nil
    }

    var body: some View {
        HStack(spacing: 6) {
            if !self.isHeld {
                Button { self.recorder.cancel() } label: {
                    Image(systemName: "xmark")
                        .font(OpenClawChatTypography.composerGlyph)
                        .foregroundStyle(CleanChatComposerMetrics.footerInk)
                        .frame(
                            width: CleanChatComposerMetrics.controlTouchSize,
                            height: CleanChatComposerMetrics.controlTouchSize)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Cancel voice note")
                .disabled(!self.canAct)
                .opacity(self.canAct ? 1 : 0.4)
            }

            if self.recorder.isRecording {
                HStack(spacing: 10) { VoiceNoteMeter(recorder: self.recorder) }
                    .padding(.horizontal, self.isHeld ? 8 : 0)
            } else {
                Text("Voice note")
                    .font(OpenClawChatTypography.body)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(openClawVoiceNoteDurationLabel(self.recorder.elapsedSeconds))
                    .font(OpenClawChatTypography.mono(size: 13, relativeTo: .footnote))
                    .foregroundStyle(.secondary)
            }

            if self.isHeld {
                ZStack {
                    Circle()
                        .fill(OpenClawChatTheme.danger.opacity(self.isNearingCancel ? 0.10 : 0.22))
                        .frame(width: 40, height: 40)
                    Image(systemName: "mic.fill")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(Color.white)
                        .frame(width: 30, height: 30)
                        .background(
                            Circle()
                                .fill(self.isNearingCancel ? OpenClawChatTheme.danger : OpenClawChatTheme.accent))
                }
                .frame(
                    width: CleanChatComposerMetrics.controlTouchSize,
                    height: CleanChatComposerMetrics.controlTouchSize)
                .scaleEffect(self.isNearingCancel ? 0.92 : 1.05)
                .animation(.easeInOut(duration: 0.15), value: self.isNearingCancel)
                .accessibilityHidden(true)
            } else {
                let enabled = self.canSend && self.canAct
                ChatComposerPrimaryButton(
                    role: .send,
                    send: .init(
                        isEnabled: enabled,
                        isReplyRunning: false,
                        keepsReply: true,
                        fill: CleanChatComposerMetrics.sendFill,
                        disabledFill: CleanChatComposerMetrics.disabledSendFill,
                        ink: CleanChatComposerMetrics.sendInk(enabled: enabled),
                        borderOpacity: CleanChatComposerMetrics.sendBorderOpacity(enabled: enabled),
                        queueModes: [],
                        action: { _ in self.send() }),
                    stop: .init(canStop: false, isAborting: false, ink: .clear, action: {}),
                    talkControl: nil,
                    sessionKey: self.sessionKey,
                    controlSize: CleanChatComposerMetrics.controlTouchSize,
                    visualSize: CleanChatComposerMetrics.primaryVisualSize)
                    .fixedSize()
                    .accessibilityLabel("Send voice note")
                    .accessibilityIdentifier("chat-voice-note-send")
            }
        }
        .buttonStyle(.plain)
    }
}
#else
struct OpenClawVoiceNoteRecordingRow: View {
    let recorder: OpenClawVoiceNoteRecorder
    var embedded = false
    let finish: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            if self.recorder.isRecording {
                VoiceNoteMeter(recorder: self.recorder)
            } else {
                Text("Voice note")
                Text(openClawVoiceNoteDurationLabel(self.recorder.elapsedSeconds))
            }

            Spacer(minLength: 8)

            Button {
                self.recorder.cancel()
            } label: {
                Image(systemName: "xmark")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .accessibilityLabel("Cancel voice note")

            Button(action: self.finish) {
                Image(systemName: "checkmark")
            }
            .buttonStyle(.borderedProminent)
            .tint(OpenClawChatTheme.accent)
            .controlSize(.small)
            .accessibilityLabel("Finish voice note")
        }
        .disabled(!self.recorder.isRecording && self.recorder.completedRecording == nil)
        .padding(.horizontal, self.embedded ? 2 : 14)
        .padding(.vertical, self.embedded ? 2 : 10)
        .background {
            if !self.embedded {
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(OpenClawChatTheme.composerField)
                    .overlay(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .strokeBorder(OpenClawChatTheme.composerBorder))
            }
        }
    }
}
#endif
