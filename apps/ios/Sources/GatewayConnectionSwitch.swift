import OpenClawChatUI
import OpenClawKit
import OSLog

/// Switches the focused connection the same way from every place that offers it: the sidebar's
/// connection menu and the chat's pull-up shortcut. A draft, a recording or a pending attachment
/// stays on the current connection, and the person is told what to finish first.
@MainActor
struct GatewayConnectionSwitch {
    private static let logger = Logger(subsystem: "ai.openclawfoundation.app", category: "GatewayPicker")

    let appModel: NodeAppModel
    let gatewayController: GatewayConnectionController
    let registry: GatewaySettingsStore.GatewayRegistry
    /// Called once the request settles, so the caller can reread the registry.
    var finished: @MainActor () -> Void = {}

    var isSwitching: Bool {
        self.appModel.isGatewayPickerRequestInFlight || self.gatewayController.hasPendingConnectionHandoff
    }

    var currentID: String? {
        self.appModel.activeGatewayConnectConfig?.effectiveStableID
            ?? self.appModel.connectedGatewayID ?? self.registry.activeStableID
    }

    func callAsFunction(_ stableID: String) {
        guard !self.isSwitching else { return }
        guard !GatewayStableIdentifier.matches(stableID, self.currentID) else { return }
        if self.appModel.chatPresentation.viewModel?.isAttachmentOwnerPinned == true ||
            self.appModel.voiceNoteRecorder.ownsPendingChatAttachment
        {
            self.refuse(String(localized: "Finish recording or remove attachments first."))
            return
        }
        if let draft = self.appModel.chatPresentation.viewModel?.input, !draft.isEmpty {
            self.refuse(String(localized: "Send or clear your draft first."))
            return
        }
        self.appModel.isGatewayPickerRequestInFlight = true
        Task { @MainActor in
            defer {
                self.appModel.isGatewayPickerRequestInFlight = false
                self.finished()
            }
            switch await self.gatewayController.switchToGateway(stableID: stableID) {
            case .accepted:
                // Clear only request admission below. The controller-owned
                // handoff state keeps the picker and composer protected through
                // trust review, reset, and route commitment.
                break
            case let .failed(message):
                self.postFailure(message, stableID: stableID)
            case .superseded:
                // The newer attempt is the one the picker shows; nothing to say about this one.
                break
            }
        }
    }

    /// The picker shows the host it's still on, so the toast only says what to do first.
    private func refuse(_ text: String) {
        self.appModel.toasts.post(OpenClawToast(text, systemImage: "exclamationmark.circle", kind: .warning))
    }

    private func postFailure(_ message: String, stableID: String) {
        Self.logger.error("Host switch failed: \(message, privacy: .public)")
        let entry = self.registry.entries.first { GatewayStableIdentifier.matches($0.stableID, stableID) }
        let toast = GatewaySwitchFailureToast(
            message: message,
            problemKind: self.appModel.gatewayPreconnectProblemKind(for: stableID),
            hostName: entry.map(self.registry.compactName))
        guard toast.offersRetry else {
            self.appModel.toasts.post(.failure(toast.text))
            return
        }
        self.appModel.toasts.post(.failure(toast.text, retry: { self(stableID) }))
    }
}
