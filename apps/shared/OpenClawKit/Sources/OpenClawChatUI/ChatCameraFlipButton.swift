import Foundation
import SwiftUI

@MainActor
struct ChatCameraFlipButton: View {
    let control: OpenClawChatTalkControl
    let controlHeight: CGFloat
    let visualSize: CGFloat

    static func isAvailable(for control: OpenClawChatTalkControl) -> Bool {
        control.isEnabled && control.cameraFacing != nil && control.flipCamera != nil
    }

    var body: some View {
        Button {
            self.control.flipCamera?()
        } label: {
            // A plain glyph like the composer's other secondary controls: no disc, no tint.
            Image(systemName: "arrow.triangle.2.circlepath.camera")
                #if os(iOS)
                    .font(OpenClawChatTypography.composerGlyph)
                    .foregroundStyle(CleanChatComposerMetrics.footerInk)
                #else
                    .font(OpenClawChatTypography.body(size: 14, weight: .semibold, relativeTo: .subheadline))
                    .foregroundStyle(.secondary)
                #endif
                .frame(width: self.visualSize, height: self.visualSize)
                .frame(width: self.controlHeight, height: self.controlHeight)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(self.accessibilityLabel)
        .accessibilityIdentifier("chat-camera-flip")
        .help(self.accessibilityLabel)
    }

    private var accessibilityLabel: String {
        switch self.control.cameraFacing {
        case .front:
            String(localized: "Switch to back camera")
        case .back:
            String(localized: "Switch to front camera")
        case nil:
            String(localized: "Flip camera")
        }
    }
}

@MainActor
struct ChatTalkButton: View {
    enum Style {
        case full
        case compact(controlHeight: CGFloat, iconControlSize: CGFloat)
    }

    let control: OpenClawChatTalkControl
    let sessionKey: String
    let helpText: String
    let style: Style

    var body: some View {
        Button {
            self.control.toggle(self.sessionKey)
        } label: {
            switch self.style {
            case .full:
                self.fullLabel
            case let .compact(controlHeight, iconControlSize):
                self.compactLabel(controlHeight: controlHeight, iconControlSize: iconControlSize)
            }
        }
        .buttonStyle(.plain)
        .disabled(!self.control.isGatewayConnected && !self.control.isEnabled)
        .accessibilityLabel(self.accessibilityLabel)
        .accessibilityValue(self.control.accessibilityStatus)
        .accessibilityIdentifier("chat-realtime-control")
        #if os(iOS)
        .accessibilityHint(ChatComposerPrimaryAccessibility.talk(
            isActive: self.control.isEnabled,
            isConnected: self.control.isGatewayConnected,
            liveStatus: "").hint)
        #else
        .help(self.helpText)
        #endif
        .chatActionContextMenu {
            ChatTalkInputDeviceMenu(control: self.control)
        }
    }

    /// iPhone and iPad name the action like the composer's primary button; macOS keeps its wording.
    private var accessibilityLabel: Text {
        #if os(iOS)
        if self.control.isEnabled {
            return Text("End voice conversation")
        }
        return Text("Start voice conversation")
        #else
        if self.control.isEnabled {
            return Text("Stop realtime chat")
        }
        return Text("Start realtime chat")
        #endif
    }

    private var fullLabel: some View {
        HStack(spacing: 6) {
            ChatTalkButtonGlyph(control: self.control)
                .font(OpenClawChatTypography.captionSemiBold)
            Text(self.control.isEnabled ? "Stop" : "Talk")
                .font(OpenClawChatTypography.captionSemiBold)
                .lineLimit(1)
        }
        .foregroundStyle(self.control.isEnabled ? .white : .primary)
        .padding(.horizontal, 10)
        .frame(height: 32)
        .background {
            Capsule()
                .fill(self.fill)
        }
        .overlay {
            Capsule()
                .strokeBorder(self.stroke, lineWidth: 1)
        }
    }

    private func compactLabel(controlHeight: CGFloat, iconControlSize: CGFloat) -> some View {
        ChatTalkButtonGlyph(control: self.control)
            #if os(iOS)
                .font(OpenClawChatTypography.composerPrimaryGlyph)
                .scaleEffect(0.88)
            #else
                .font(.system(size: OpenClawChatTypography.scaled(14), weight: .semibold))
            #endif
            .foregroundStyle(.white)
            .frame(width: iconControlSize, height: iconControlSize)
            // Prominent filled circle so the mic reads as the primary action,
            // mirroring the send button it swaps with once a draft exists.
            .background {
                Circle()
                    .fill(self.control.isEnabled ? self.fill : AnyShapeStyle(OpenClawChatTheme.accent))
                    .opacity(self.control.isGatewayConnected || self.control.isEnabled ? 1 : 0.4)
            }
            .frame(width: controlHeight, height: controlHeight)
            .contentShape(Rectangle())
    }

    private var fill: AnyShapeStyle {
        if self.control.isEnabled {
            return AnyShapeStyle(OpenClawChatTheme.userBubble)
        }
        if !self.control.isGatewayConnected {
            return AnyShapeStyle(Color.secondary.opacity(0.12))
        }
        return OpenClawChatTheme.subtleCard
    }

    private var stroke: Color {
        if self.control.isEnabled {
            return Color.white.opacity(0.18)
        }
        return OpenClawChatTheme.composerBorder
    }
}

extension OpenClawChatTalkControl {
    /// Read after the Talk control's label: its status and the voice provider.
    var accessibilityStatus: String {
        let status = self.statusText.trimmingCharacters(in: .whitespacesAndNewlines)
        let provider = self.providerLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        return [status, provider].filter { !$0.isEmpty }.joined(separator: ", ")
    }
}

/// The microphone choices behind a touch and hold on the Talk control.
struct ChatTalkInputDeviceMenu: View {
    let control: OpenClawChatTalkControl

    var body: some View {
        if let selectInputDevice = self.control.selectInputDevice {
            Button {
                selectInputDevice(nil)
            } label: {
                self.menuLabel(
                    String(localized: "System Default"),
                    selected: self.control.selectedInputDeviceID == nil)
            }
            if !self.control.inputDevices.isEmpty {
                Divider()
                ForEach(self.control.inputDevices) { device in
                    Button {
                        selectInputDevice(device.id)
                    } label: {
                        self.menuLabel(
                            device.name,
                            selected: self.control.selectedInputDeviceID == device.id)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func menuLabel(_ text: String, selected: Bool) -> some View {
        if selected {
            Label(text, systemImage: "checkmark")
                .font(OpenClawChatTypography.body)
        } else {
            Text(text)
                .font(OpenClawChatTypography.body)
        }
    }
}

extension OpenClawChatComposer {
    /// Local capture and realtime Talk share one microphone, so the Talk affordance
    /// must yield until dictation or voice-note capture releases audio ownership.
    nonisolated static func showsCompactTalkControl(
        hasDraftToSend: Bool,
        hasBlockingRunActivity: Bool,
        isLocalVoiceCaptureActive: Bool) -> Bool
    {
        !hasDraftToSend && !hasBlockingRunActivity && !isLocalVoiceCaptureActive
    }

    /// On desktop, keep the Talk control reachable beside Stop or Send. While Talk is live it ends the call
    /// without canceling an accepted run or clearing a draft. While a run continues after End
    /// Talk it starts Talk again in the same chat; Stop alone owns the run. Local capture
    /// still wins the microphone, and a typed draft keeps Send as the only neighbour.
    nonisolated static func showsSeparateActiveTalkControl(
        isTalkEnabled: Bool,
        hasDraftToSend: Bool,
        hasBlockingRunActivity: Bool,
        isLocalVoiceCaptureActive: Bool) -> Bool
    {
        if self.showsCompactTalkControl(
            hasDraftToSend: hasDraftToSend,
            hasBlockingRunActivity: hasBlockingRunActivity,
            isLocalVoiceCaptureActive: isLocalVoiceCaptureActive)
        {
            return false
        }
        if isTalkEnabled { return true }
        return hasBlockingRunActivity && !hasDraftToSend && !isLocalVoiceCaptureActive
    }
}

@MainActor
enum ChatDictationActions {
    static func start(
        _ control: OpenClawChatDictationControl,
        task: Binding<Task<Void, Never>?>,
        delivery: Binding<ChatDictationDelivery>,
        viewModel: OpenClawChatViewModel)
    {
        guard task.wrappedValue == nil else { return }
        delivery.wrappedValue = ChatDictationDelivery()
        let session = viewModel.currentSessionSnapshot()
        task.wrappedValue = Task { @MainActor in
            defer { task.wrappedValue = nil }
            do {
                guard let transcript = try await control.start(), !transcript.isEmpty else { return }
                try Task.checkCancellation()
                delivery.wrappedValue.complete(transcript, for: session, in: viewModel)
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled else { return }
                viewModel.setDictationError(error, for: session)
            }
        }
    }

    static func cancel(
        task: Binding<Task<Void, Never>?>,
        control: OpenClawChatDictationControl?)
    {
        guard task.wrappedValue != nil else { return }
        task.wrappedValue?.cancel()
        control?.cancel()
    }
}

struct ChatConnectionPill: View {
    let isConnected: Bool

    var body: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(self.isConnected ? .green : .orange)
                .frame(width: 7, height: 7)
            Text(self.isConnected ? "Gateway connected" : "Connecting...")
                .font(OpenClawChatTypography.caption2)
                .foregroundStyle(.secondary)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background {
            Capsule()
                .fill(OpenClawChatTheme.subtleCard)
        }
    }
}
