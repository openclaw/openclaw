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

        TalkWaveformView(phase: .listening(level: self.recorder.level, speechActive: false))
            .frame(maxWidth: .infinity, minHeight: 26, maxHeight: 26)
            .accessibilityLabel("Recording")

        Text(openClawVoiceNoteDurationLabel(self.recorder.elapsedSeconds))
            .font(OpenClawChatTypography.mono(size: 13, relativeTo: .footnote))
            .foregroundStyle(.secondary)
    }
}

#if os(iOS)
struct PhoneVoiceNoteRecordingRow: View {
    let recorder: OpenClawVoiceNoteRecorder
    let canSend: Bool
    let send: () -> Void

    var body: some View {
        HStack(spacing: 6) {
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
            .disabled(!self.recorder.isRecording && self.recorder.completedRecording == nil)

            if self.recorder.isRecording {
                HStack(spacing: 10) { VoiceNoteMeter(recorder: self.recorder) }
            } else {
                Text("Voice note")
                    .font(OpenClawChatTypography.body)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(openClawVoiceNoteDurationLabel(self.recorder.elapsedSeconds))
                    .font(OpenClawChatTypography.mono(size: 13, relativeTo: .footnote))
                    .foregroundStyle(.secondary)
            }

            Button(action: self.send) {
                Image(systemName: "arrow.up")
                    .font(.system(size: OpenClawChatTypography.scaled(18), weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(
                        width: CleanChatComposerMetrics.primaryVisualSize,
                        height: CleanChatComposerMetrics.primaryVisualSize)
                    .background(OpenClawChatTheme.accent, in: Circle())
                    .frame(
                        width: CleanChatComposerMetrics.controlTouchSize,
                        height: CleanChatComposerMetrics.controlTouchSize)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Send voice note")
            .disabled(!self.canSend || (!self.recorder.isRecording && self.recorder.completedRecording == nil))
        }
        .buttonStyle(.plain)
    }
}
#else
struct OpenClawVoiceNoteRecordingRow: View {
    let recorder: OpenClawVoiceNoteRecorder
    var embedded = false

    var body: some View {
        HStack(spacing: 10) {
            VoiceNoteMeter(recorder: self.recorder)

            Spacer(minLength: 8)

            Button {
                self.recorder.cancel()
            } label: {
                Image(systemName: "xmark")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .accessibilityLabel("Cancel voice note")

            Button {
                self.recorder.finish()
            } label: {
                Image(systemName: "checkmark")
            }
            .buttonStyle(.borderedProminent)
            .tint(OpenClawChatTheme.accent)
            .controlSize(.small)
            .accessibilityLabel("Finish voice note")
        }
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
