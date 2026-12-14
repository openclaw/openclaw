import OpenClawChatUI
import OpenClawKit
import SwiftUI
import UIKit

extension GatewayConnectionProblem.PresentationText {
    var localizedString: String {
        switch self {
        case let .localized(key):
            String(localized: String.LocalizationValue(key))
        case let .localizedFormat(format, arguments):
            String(
                format: String(localized: String.LocalizationValue(format)),
                locale: .current,
                arguments: arguments.map { $0 as CVarArg })
        case let .verbatim(value):
            value
        }
    }
}

extension GatewayConnectionProblem {
    var localizedTitle: String {
        self.titlePresentation.localizedString
    }

    var localizedMessage: String {
        self.messagePresentation.localizedString
    }

    var localizedActionLabel: String? {
        self.actionLabelPresentation?.localizedString
    }

    var localizedStatusText: String {
        switch self.kind {
        case .pairingRequired, .pairingRoleUpgradeRequired, .pairingScopeUpgradeRequired,
             .pairingMetadataUpgradeRequired, .protocolMismatch:
            guard let requestId else { return self.localizedTitle }
            return String(
                format: String(localized: "%@ (request ID: %@)"),
                self.localizedTitle,
                requestId)
        default:
            return self.localizedTitle
        }
    }
}

struct GatewayProblemBanner: View {
    @Environment(\.openURL) private var openURL

    let problem: GatewayConnectionProblem
    var primaryActionTitle: String?
    var onPrimaryAction: (() -> Void)?
    var onShowDetails: (() -> Void)?

    var body: some View {
        OpenClawNoticeBanner(
            icon: self.iconName,
            title: .verbatim(self.problem.localizedTitle),
            message: .verbatim(self.problem.localizedMessage),
            ownerLabel: .localized(self.ownerLabel),
            tint: self.tint,
            detail: self.problem.requestId.map(OpenClawNoticeDetail.requestID),
            primaryActionTitle: self.primaryActionTitle.map(OpenClawTextValue.verbatim),
            onPrimaryAction: self.onPrimaryAction,
            secondaryActionTitle: self.problem.docsURL == GatewayConnectionIssue.tailscaleSetupURL
                ? "Set up Tailscale" : "Details",
            onSecondaryAction: self.secondaryAction)
    }

    private var secondaryAction: (() -> Void)? {
        if self.problem.docsURL == GatewayConnectionIssue.tailscaleSetupURL {
            return {
                self.openURL(GatewayConnectionIssue.tailscaleSetupURL)
            }
        }
        return self.onShowDetails
    }

    private var iconName: String {
        switch self.problem.kind {
        case .pairingRequired,
             .pairingRoleUpgradeRequired,
             .pairingScopeUpgradeRequired,
             .pairingMetadataUpgradeRequired:
            "person.crop.circle.badge.clock"
        case .timeout, .connectionRefused, .reachabilityFailed, .websocketCancelled:
            "wifi.exclamationmark"
        case .deviceIdentityRequired,
             .deviceSignatureExpired,
             .deviceNonceRequired,
             .deviceNonceMismatch,
             .deviceSignatureInvalid,
             .devicePublicKeyInvalid,
             .deviceIdMismatch:
            "lock.shield"
        default:
            "exclamationmark.triangle.fill"
        }
    }

    private var tint: Color {
        switch self.problem.kind {
        case .pairingRequired,
             .pairingRoleUpgradeRequired,
             .pairingScopeUpgradeRequired,
             .pairingMetadataUpgradeRequired:
            OpenClawBrand.warn
        case .timeout, .connectionRefused, .reachabilityFailed, .websocketCancelled:
            OpenClawBrand.warn
        default:
            OpenClawBrand.danger
        }
    }

    private var ownerLabel: String {
        switch self.problem.owner {
        case .gateway:
            "Fix on gateway"
        case .iphone:
            "Fix on this device"
        case .both:
            "Check both"
        case .network:
            "Check network"
        case .unknown:
            "Needs attention"
        }
    }
}

/// What went wrong, the fix in the Gateway's words, and one action under the thumb: the one that solves the
/// problem. A command that fixes it on the Gateway is copied from there; otherwise it is the app's own action
/// (Open Settings, Retry…), the same one the banner offers, and an alternate command is copied from its label.
struct GatewayProblemDetailsSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openClawToastPresenter) private var toastPresenter

    let problem: GatewayConnectionProblem
    var primaryActionTitle: String?
    var onPrimaryAction: (() -> Void)?

    var body: some View {
        NavigationStack {
            List {
                Section {
                    VStack(alignment: .leading, spacing: 10) {
                        Text(verbatim: self.problem.localizedTitle)
                            .font(OpenClawType.title3)
                        Text(verbatim: self.problem.localizedMessage)
                            .font(OpenClawType.body)
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 4)
                }

                // The approval command already carries the request ID; it shows on its own only otherwise.
                if let requestId = self.problem.requestId,
                   self.problem.actionCommand?.contains(requestId) != true
                {
                    Section {
                        Text(verbatim: requestId)
                            .font(OpenClawType.mono)
                            .textSelection(.enabled)
                    } header: {
                        self.header("Request", copying: requestId, label: "Copy request ID")
                    }
                }

                if let actionCommand = self.problem.actionCommand {
                    Section {
                        Text(verbatim: actionCommand)
                            .font(OpenClawType.mono)
                            .textSelection(.enabled)
                    } header: {
                        self.header(
                            "Gateway command",
                            copying: self.copiesCommandAtBottom ? nil : actionCommand,
                            label: "Copy command")
                    }
                }

                if let docsURL = self.problem.docsURL {
                    Section {
                        Link(destination: docsURL) {
                            HStack(spacing: 8) {
                                Label("Open docs", systemImage: "book")
                                    .font(OpenClawType.body)
                                    .foregroundStyle(OpenClawBrand.textStrong)
                                Spacer(minLength: 8)
                                Image(systemName: "arrow.up.right")
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(OpenClawBrand.textTertiary)
                                    .accessibilityHidden(true)
                            }
                        }
                    }
                }

                if let technicalDetails = self.problem.technicalDetails {
                    Section {
                        Text(verbatim: technicalDetails)
                            .font(OpenClawType.monoFootnote)
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    } header: {
                        self.header("Technical details", copying: technicalDetails, label: "Copy technical details")
                    }
                }
            }
            .openClawSheetHeaderEdge()
            .navigationTitle("Connection problem")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                OpenClawSheetCloseItem { self.dismiss() }
                ToolbarItem(placement: .principal) {
                    Text("Connection problem")
                        .font(OpenClawType.headline)
                }
            }
            .safeAreaBar(edge: .bottom) {
                self.action
                    .padding(.horizontal, 16)
                    .padding(.bottom, 8)
            }
        }
    }

    private var copiesCommandAtBottom: Bool {
        self.problem.actionCommand != nil
            && (self.problem.commandIsTheFix || self.primaryActionTitle == nil || self.onPrimaryAction == nil)
    }

    @ViewBuilder private var action: some View {
        if self.copiesCommandAtBottom, let actionCommand = self.problem.actionCommand {
            Button {
                self.copy(actionCommand, confirmation: String(localized: "Command copied"))
            } label: {
                OpenClawFloatingActionLabel("Copy command", systemImage: "doc.on.doc")
                    .frame(maxWidth: .infinity)
            }
            .openClawFloatingAction(prominent: true)
        } else if let primaryActionTitle, let onPrimaryAction {
            Button {
                self.dismiss()
                onPrimaryAction()
            } label: {
                Text(verbatim: primaryActionTitle)
                    .frame(maxWidth: .infinity)
            }
            .openClawFloatingAction(prominent: true)
        }
    }

    /// A section's label, with the copy button for its text when it has one.
    private func header(
        _ title: LocalizedStringKey,
        copying value: String? = nil,
        label: LocalizedStringKey = "") -> some View
    {
        HStack {
            Text(title)
                .font(OpenClawType.captionSemiBold)
            Spacer()
            if let value {
                Button {
                    self.copy(value, confirmation: String(localized: "Copied"))
                } label: {
                    Image(systemName: "doc.on.doc")
                        .font(.system(size: 15))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(label))
            }
        }
        .foregroundStyle(.secondary)
    }

    private func copy(_ text: String, confirmation: String) {
        UIPasteboard.general.string = text
        self.toastPresenter?.post(.copied(confirmation))
    }
}
