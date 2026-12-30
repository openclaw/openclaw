import OpenClawChatUI
import OpenClawProtocol
import SwiftUI
import UIKit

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

/// The whole request before it is decided: the full command or text, where it came from, and every decision the
/// Gateway offers, the permanent one included. It decides and closes; the card or the Approvals row keeps the outcome.
struct ApprovalReviewSheet: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var submitting = false
    @State private var decided = false
    let prompt: NodeAppModel.ExecApprovalPrompt

    private var isExec: Bool {
        self.prompt.kind == ApprovalKind.exec.rawValue
    }

    private var isSelected: Bool {
        self.appModel.pendingExecApprovalPrompt == self.prompt
    }

    private var isResolving: Bool {
        self.submitting || (self.isSelected && self.appModel.pendingExecApprovalPromptResolving)
    }

    var body: some View {
        NavigationStack {
            Group {
                if self.appModel.currentApprovalSource(for: self.prompt) == nil
                    || (self.prompt.kind == ApprovalKind.systemAgent.rawValue && !self.appModel.hasOperatorAdminScope)
                {
                    self.status(Text("This approval is no longer available."))
                } else if self.isSelected, let outcome = self.appModel.pendingExecApprovalPromptOutcome {
                    // Same request, same profile: keep who asked and what, swap the decision for its result.
                    self.review { self.result(outcome) }
                } else if let item = self.appModel.approvalReviewItem(for: self.prompt) {
                    self.review { self.decisions(item) }
                } else if let end = self.prompt.expiresAtMs, Double(end) <= Date.now.timeIntervalSince1970 * 1000 {
                    self.status(Text("This approval has expired."))
                } else {
                    self.status(Text("This approval is no longer available."))
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                OpenClawSheetCloseItem { self.dismiss() }
                ToolbarItem(placement: .principal) { self.header }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(Color(uiColor: .systemGroupedBackground))
        .openClawSheetHeaderEdge()
        .onChange(of: self.appModel.pendingExecApprovalPromptOutcome) { _, outcome in
            if self.decided, outcome != nil { self.dismiss() }
        }
    }

    private var header: some View {
        VStack(spacing: 1) {
            Text(self.isExec ? "Command approval" : "Approval needed")
                .font(OpenClawType.headline)
                .accessibilityAddTraits(.isHeader)
            if self.appModel.pendingExecApprovalPromptOutcome == nil || !self.isSelected,
               let expiry = self.prompt.expiresAtMs
            {
                let end = Date(timeIntervalSince1970: Double(expiry) / 1000)
                if end > Date.now {
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        let seconds = max(0, Int(end.timeIntervalSince(context.date).rounded(.up)))
                        Text(verbatim: String(
                            format: String(localized: "Expires in %@"),
                            String(format: "%d:%02d", seconds / 60, seconds % 60)))
                            .font(OpenClawType.footnote)
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
        .lineLimit(1)
    }

    private func status(_ text: Text) -> some View {
        text.font(OpenClawType.body).foregroundStyle(.secondary)
            .multilineTextAlignment(.center).padding(24)
            .accessibilityIdentifier("approval-system-status")
    }

    private func review(@ViewBuilder actions: () -> some View) -> some View {
        let actions = actions()
        return Form {
            Section {
                self.request
                ApprovalScopeDetails(prompt: self.prompt)
            } header: {
                HStack {
                    Text(self.isExec ? "Command" : "Request")
                    Spacer()
                    if self.isExec {
                        Button {
                            UIPasteboard.general.string = self.prompt.commandText
                        } label: {
                            Image(systemName: "doc.on.doc")
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(Text("Copy command"))
                    }
                }
                .font(OpenClawType.subhead)
                .foregroundStyle(OpenClawBrand.textTertiary)
                .textCase(nil)
            } footer: {
                if let warning = self.prompt.warningText, !warning.isEmpty {
                    Text(verbatim: warning).font(OpenClawType.footnote)
                }
            }
            let origin = self.origin
            if !origin.isEmpty {
                Section {
                    ForEach(origin, id: \.title) { row in
                        LabeledContent {
                            Text(verbatim: row.value).foregroundStyle(OpenClawBrand.textTertiary)
                        } label: {
                            Text(verbatim: row.title).foregroundStyle(OpenClawBrand.textStrong)
                        }
                        .font(OpenClawType.body)
                    }
                }
            }
        }
        .contentMargins(.top, 4, for: .scrollContent)
        .safeAreaBar(edge: .bottom) {
            actions.padding(.horizontal, 16).padding(.bottom, 8)
        }
    }

    @ViewBuilder private var request: some View {
        if self.isExec {
            Text(verbatim: self.prompt.commandText)
                .font(OpenClawType.mono)
                .foregroundStyle(OpenClawBrand.textStrong)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("approval-review-request")
        } else {
            VStack(alignment: .leading, spacing: 6) {
                Text(verbatim: self.prompt.commandText)
                    .font(OpenClawType.body)
                    .foregroundStyle(OpenClawBrand.textStrong)
                if let description = self.prompt.descriptionText, !description.isEmpty {
                    Text(verbatim: description)
                        .font(OpenClawType.subhead)
                        .foregroundStyle(.secondary)
                }
                if let detail = self.prompt.detailText, !detail.isEmpty {
                    Text(verbatim: detail)
                        .font(OpenClawType.mono)
                        .foregroundStyle(OpenClawBrand.textStrong)
                        .accessibilityIdentifier("approval-review-arguments")
                }
            }
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("approval-review-request")
        }
    }

    /// Where the request came from, in the Gateway's words.
    private var origin: [(title: String, value: String)] {
        [
            (String(localized: "Host"), self.prompt.host),
            (String(localized: "Node"), self.prompt.nodeId),
            (String(localized: "Agent"), self.prompt.agentId),
            (String(localized: "Plugin"), self.prompt.pluginId),
            (String(localized: "Tool"), self.prompt.toolName),
            (String(localized: "Severity"), self.prompt.pluginSeverity),
        ].compactMap { title, value in
            guard let value, !value.isEmpty else { return nil }
            return (title, value)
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
        .frame(maxWidth: .infinity, minHeight: 44)
    }

    /// Deny stays apart on the left; the filled decision is the one-time allow, on the right.
    private func decisions(_ item: NodeAppModel.ExecApprovalInboxItem) -> some View {
        let decisions = self.prompt.reviewDecisions
        return VStack(spacing: 8) {
            if self.isSelected, let error = self.appModel.pendingExecApprovalPromptErrorText {
                Text(verbatim: error).font(OpenClawType.footnote).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            let layout = self.dynamicTypeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(spacing: 12))
                : AnyLayout(HStackLayout(spacing: 8))
            layout {
                if decisions.contains(.deny) {
                    self.action(.deny, for: item)
                }
                if !self.dynamicTypeSize.isAccessibilitySize {
                    Spacer(minLength: 0)
                }
                if self.isResolving {
                    ProgressView().accessibilityLabel(Text("Sending decision…"))
                }
                ForEach(decisions.filter { $0 != .deny }, id: \.self) { decision in
                    self.action(decision, for: item)
                }
            }
            .disabled(self.isResolving)
        }
    }

    @ViewBuilder
    private func action(_ decision: ApprovalDecision, for item: NodeAppModel.ExecApprovalInboxItem) -> some View {
        let button = Button { self.decide(decision, for: item) } label: {
            Text(decision.label).font(OpenClawType.body).fontWeight(.medium)
                .lineLimit(self.dynamicTypeSize.isAccessibilitySize ? nil : 1)
        }
        .fixedSize(horizontal: !self.dynamicTypeSize.isAccessibilitySize, vertical: true)
        .controlSize(.large)
        .buttonBorderShape(.capsule)
        if decision == .allowOnce {
            button.buttonStyle(.glassProminent)
                .tint(OpenClawBrand.prominentFill)
                .foregroundStyle(OpenClawBrand.prominentForeground)
        } else {
            button.buttonStyle(.glass)
        }
    }

    private func decide(_ decision: ApprovalDecision, for item: NodeAppModel.ExecApprovalInboxItem) {
        guard !self.submitting else { return }
        self.submitting = true
        self.decided = true
        Task {
            defer { self.submitting = false }
            await self.appModel.resolveSessionApproval(item, decision: decision)
        }
    }
}
