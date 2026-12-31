import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import SwiftUI

struct ChatSessionApproval: View {
    @Environment(NodeAppModel.self) private var appModel
    @State private var reviewedItem: NodeAppModel.ExecApprovalInboxItem?
    @State private var submitting = false
    @State private var review: NodeAppModel.ExecApprovalPrompt?
    let sessionKey: String
    let agentID: String?
    let agentName: String

    var body: some View {
        ZStack { self.card }
            .sheet(item: self.$review) { ApprovalReviewSheet(prompt: $0) }
    }

    @ViewBuilder private var card: some View {
        if let item = self.item {
            let isSelected = NodeAppModel.execApprovalInboxKey(self.appModel.pendingExecApprovalPrompt) == item.id
            let outcome = isSelected ? self.appModel.pendingExecApprovalPromptResolvedText : nil
            SessionApprovalCard(
                prompt: item.prompt,
                agentName: self.agentName,
                isResolving: self.submitting || (isSelected && self.appModel.pendingExecApprovalPromptResolving),
                // A failure for lack of connection is the strip's ("Can’t reach …"); the card only re-enables.
                error: isSelected && !self.appModel.pendingExecApprovalFailedUnreachable
                    ? self.appModel.pendingExecApprovalPromptErrorText : nil,
                outcome: outcome,
                canReview: self.appModel.approvalReviewItem(for: item.prompt) != nil,
                review: {
                    // The review decides for this card: keep it on screen with the outcome once the sheet closes.
                    self.reviewedItem = item
                    self.appModel.presentPendingExecApprovalFromInbox(item.id)
                    self.review = item.prompt
                },
                decide: { decision in
                    guard !self.submitting else { return }
                    self.submitting = true
                    self.reviewedItem = item
                    Task {
                        defer { self.submitting = false }
                        await self.appModel.resolveSessionApproval(item, decision: decision)
                    }
                },
                dismiss: {
                    if NodeAppModel.execApprovalInboxKey(self.appModel.pendingExecApprovalPrompt) == item.id,
                       self.appModel.pendingExecApprovalPromptResolvedText != nil
                    {
                        self.appModel.dismissPendingExecApprovalPrompt()
                    }
                    self.reviewedItem = nil
                })
                .id(item.id)
        }
    }

    private var item: NodeAppModel.ExecApprovalInboxItem? {
        if let reviewedItem,
           self.appModel.currentApprovalSource(for: reviewedItem.prompt) != nil,
           NodeAppModel.execApprovalInboxKey(self.appModel.pendingExecApprovalPrompt) == reviewedItem.id,
           self.appModel.pendingExecApprovalPromptResolvedText != nil
        {
            return reviewedItem
        }
        return self.appModel.pendingApproval(forSession: self.sessionKey, agentID: self.agentID)
    }
}

private struct SessionApprovalCard: View {
    let prompt: NodeAppModel.ExecApprovalPrompt
    let agentName: String
    let isResolving: Bool
    let error: String?
    let outcome: String?
    let canReview: Bool
    let review: () -> Void
    let decide: (ApprovalDecision) -> Void
    let dismiss: () -> Void

    private var isExec: Bool {
        self.prompt.kind == ApprovalKind.exec.rawValue
    }

    var body: some View {
        OpenClawDecisionCard(
            Text(self.isExec
                ? String(format: String(localized: "%@ wants to run a command"), self.agentName)
                : String(localized: "Approval needed")),
            error: self.error)
        {
            if self.outcome == nil, let expiry = self.prompt.expiresAtMs {
                let end = Date(timeIntervalSince1970: Double(expiry) / 1000)
                let now = Date.now
                if end > now {
                    Text(timerInterval: now...end, countsDown: true, showsHours: false)
                        .fixedSize()
                        .accessibilityLabel(String(localized: "Expires"))
                        .accessibilityValue(Text(end, style: .relative))
                }
            }
        } content: {
            VStack(alignment: .leading, spacing: 10) {
                self.request
                if let detail = self.prompt.detailText, !detail.isEmpty {
                    Text(verbatim: detail)
                        .font(OpenClawType.mono)
                        .foregroundStyle(OpenClawBrand.textStrong)
                        .lineLimit(6)
                        .truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 2)
                        .accessibilityIdentifier("chat-approval-arguments")
                }
                ApprovalScopeDetails(prompt: self.prompt, offersAlways: false)
                if let warning = self.prompt.warningText, !warning.isEmpty {
                    Text(ExecLoginReview.attributedWarning(warning, offersAlways: false))
                        .font(OpenClawType.footnote)
                        .foregroundStyle(.primary)
                        .padding(.horizontal, 2)
                }
                if let outcome = self.outcome {
                    Text(verbatim: outcome)
                        .font(OpenClawType.footnote)
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 2)
                } else if self.isResolving, self.error == nil {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.small)
                        Text("Resolving…").font(OpenClawType.footnote)
                    }
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 2)
                    .accessibilityElement(children: .combine)
                } else if self.prompt.kind == ApprovalKind.systemAgent.rawValue, !self.canReview {
                    Text("Open OpenClaw on an authorized device to review this approval.")
                        .font(OpenClawType.footnote)
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 2)
                }
            }
        } footer: {
            if self.outcome != nil {
                Button("Dismiss", action: self.dismiss)
                    .buttonStyle(OpenClawDecisionButtonStyle.quiet)
            } else {
                let system = self.prompt.kind == ApprovalKind.systemAgent.rawValue
                ForEach(system ? [] : self.prompt.cardDecisions, id: \.self) { decision in
                    Button(decision.label) { self.decide(decision) }
                        .buttonStyle(decision == .deny
                            ? OpenClawDecisionButtonStyle.quiet : OpenClawDecisionButtonStyle.prominent)
                        .disabled(self.isResolving)
                }
                if self.canReview, system || self.prompt.requiresLoginReview {
                    Button("Review approval", action: self.review)
                        .buttonStyle(OpenClawDecisionButtonStyle.prominent)
                        .accessibilityIdentifier(system ? "approval-system-review" : "approval-login-review")
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-session-approval")
    }

    /// The command or request in one line; tapping it opens the review with the whole text and its origin.
    private var request: some View {
        Button(action: self.review) {
            HStack(spacing: 10) {
                if self.isExec {
                    Image(systemName: "terminal")
                        .font(.system(size: 15))
                        .foregroundStyle(OpenClawBrand.textTertiary)
                        .accessibilityHidden(true)
                }
                Text(verbatim: self.prompt.commandText)
                    .font(self.isExec ? OpenClawType.mono : OpenClawType.subhead)
                    .foregroundStyle(OpenClawBrand.textStrong)
                    .lineLimit(self.isExec ? 1 : 2)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if self.canReview {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(Color(uiColor: .tertiaryLabel))
                        .accessibilityHidden(true)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 11)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!self.canReview)
        .openClawDecisionWell()
        .accessibilityIdentifier("chat-approval-details")
    }
}

extension ApprovalDecision {
    var label: LocalizedStringKey {
        switch self {
        case .allowOnce: "Allow once"
        case .allowAlways: "Always allow"
        case .deny: "Deny"
        }
    }
}

struct ApprovalScopeDetails: View {
    let prompt: NodeAppModel.ExecApprovalPrompt
    let offersAlways: Bool

    var body: some View {
        if let scope = self.prompt.scope {
            Text(verbatim: scope.summary(offersAlways: !self.prompt.showsLoginNotice || self.offersAlways))
                .font(OpenClawType.footnote)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("chat-approval-scope")
            if self.prompt.kind == ApprovalKind.plugin.rawValue, let command = scope.command {
                Text(verbatim: command)
                    .font(OpenClawType.mono)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}
