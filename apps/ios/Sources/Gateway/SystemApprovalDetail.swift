import OpenClawChatUI
import OpenClawProtocol
import SwiftUI

struct SystemApprovalReviewButton: View {
    @Environment(NodeAppModel.self) private var appModel
    let prompt: NodeAppModel.ExecApprovalPrompt
    let open: () -> Void

    var body: some View {
        if let item = self.appModel.systemApprovalReviewItem(for: self.prompt) {
            Button {
                self.appModel.presentPendingExecApprovalFromInbox(item.id)
                self.open()
            } label: {
                Text("Review approval").font(OpenClawType.subheadSemiBold)
            }
            .accessibilityIdentifier("approval-system-review")
        } else {
            Text("Open OpenClaw on an authorized device to review this approval.")
                .font(OpenClawType.footnote)
        }
    }
}

struct SystemApprovalDetail: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @State private var submitting = false
    let prompt: NodeAppModel.ExecApprovalPrompt

    var body: some View {
        NavigationStack {
            Group {
                if self.appModel.currentApprovalSource(for: self.prompt) == nil || !self.appModel
                    .hasOperatorAdminScope
                {
                    self.status(Text("This approval is no longer available."))
                } else if self.isSelected, let outcome = self.appModel.pendingExecApprovalPromptOutcome {
                    // Same request, same profile: keep who asked and what, swap the decision for its result.
                    self.layout(showsDetails: false) { self.result(outcome) }
                } else if let item = self.appModel.systemApprovalReviewItem(for: self.prompt) {
                    self.layout(showsDetails: true) { self.decisions(item) }
                } else if let end = self.prompt.expiresAtMs, Double(end) <= Date.now.timeIntervalSince1970 * 1000 {
                    self.status(Text("This approval has expired."))
                } else {
                    self.status(Text("This approval is no longer available."))
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .navigationTitle("Review approval")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button { self.dismiss() } label: { Text("Done").font(OpenClawType.subheadSemiBold) }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .openClawSheetHeaderEdge()
    }

    private var isSelected: Bool {
        self.appModel.pendingExecApprovalPrompt == self.prompt
    }

    private func status(_ text: Text) -> some View {
        text.font(OpenClawType.body).foregroundStyle(.secondary)
            .multilineTextAlignment(.center).padding(24)
            .accessibilityIdentifier("approval-system-status")
    }

    private func layout<Footer: View>(showsDetails: Bool, @ViewBuilder footer: () -> Footer) -> some View {
        let footer = footer()
        return ScrollView {
            VStack(spacing: 12) {
                if let agentID = self.prompt.agentId {
                    let name = self.appModel.agentIdentityName(for: agentID) ?? self.appModel
                        .agentDisplayName(for: agentID)
                    ChatInfoAvatar(
                        image: self.appModel.agentAvatarImage(for: agentID),
                        badge: AgentIdentityPresentation.initialsBadge(for: name),
                        size: 56)
                    Text(verbatim: name).font(OpenClawType.subheadMedium).foregroundStyle(.secondary)
                }
                Text(verbatim: self.prompt.commandText).font(OpenClawType.title2SemiBold)
                    .accessibilityAddTraits(.isHeader)
                if showsDetails, let description = self.prompt.descriptionText {
                    Text(verbatim: description).font(OpenClawType.body).textSelection(.enabled)
                }
                if showsDetails, let expiry = self.prompt.expiresAtMs {
                    let end = Date(timeIntervalSince1970: Double(expiry) / 1000)
                    HStack(spacing: 4) {
                        Text("Expires").font(OpenClawType.footnote)
                        Text(end, style: .time).font(OpenClawType.footnote)
                    }
                    .foregroundStyle(.secondary)
                    .accessibilityElement(children: .combine)
                }
            }
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
            .padding(24)
        }
        .safeAreaInset(edge: .bottom) {
            footer.padding(.horizontal, 24).padding(.bottom, 8)
        }
    }

    private func result(_ outcome: NodeAppModel.ExecApprovalOutcome) -> some View {
        let (symbol, color): (String, Color) = switch outcome.tone {
        case .success: ("checkmark.circle.fill", OpenClawBrand.ok)
        case .danger: ("xmark.circle.fill", OpenClawBrand.danger)
        case .warning: ("exclamationmark.circle.fill", OpenClawBrand.warn)
        case .neutral: ("info.circle.fill", OpenClawBrand.textSecondary)
        }
        return HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: symbol).foregroundStyle(color).accessibilityHidden(true)
            Text(verbatim: outcome.text).foregroundStyle(.primary)
                .multilineTextAlignment(.center)
                .accessibilityIdentifier("approval-system-status")
        }
        .font(OpenClawType.subheadSemiBold)
        .frame(maxWidth: .infinity, minHeight: 34)
    }

    private func decisions(_ item: NodeAppModel.ExecApprovalInboxItem) -> some View {
        VStack(spacing: 8) {
            if self.isSelected, let error = self.appModel.pendingExecApprovalPromptErrorText {
                Text(verbatim: error).font(OpenClawType.footnote).foregroundStyle(.secondary)
            }
            if self.submitting || (self.isSelected && self.appModel.pendingExecApprovalPromptResolving) {
                ProgressView().accessibilityLabel(Text("Sending decision…"))
            }
            Button { self.decide(.allowOnce, for: item) } label: {
                Text("Allow once").font(OpenClawType.subheadSemiBold).frame(maxWidth: .infinity, minHeight: 34)
            }
            .buttonStyle(.borderedProminent).tint(OpenClawBrand.prominentFill)
            .foregroundStyle(OpenClawBrand.prominentForeground)
            Button(role: .destructive) { self.decide(.deny, for: item) } label: {
                Text("Deny").font(OpenClawType.subheadSemiBold).frame(maxWidth: .infinity, minHeight: 34)
            }
            .buttonStyle(.bordered)
        }
        .disabled(self.submitting || (self.isSelected && self.appModel.pendingExecApprovalPromptResolving))
    }

    private func decide(_ decision: ApprovalDecision, for item: NodeAppModel.ExecApprovalInboxItem) {
        guard !self.submitting else { return }
        self.submitting = true
        Task {
            defer { self.submitting = false }
            await self.appModel.resolveSessionApproval(item, decision: decision)
        }
    }
}
