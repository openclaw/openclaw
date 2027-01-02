import SwiftUI

#if os(iOS)

/// The strip directly above the phone composer. It sits in the composer's dock, so it pushes the
/// transcript up instead of covering it. A status that only informs is a centered pill; one with an
/// action spans the composer's width. Both are the same height at a given text size.
struct ChatStatusStripView: View {
    let viewModel: OpenClawChatViewModel
    private var strip: OpenClawChatStatusStrip {
        self.viewModel.statusStrip
    }

    @State private var showsDetails = false
    @State private var signInRunID: String?
    /// Room between the strip and what sits under it: the pills, an approval card or the composer.
    let spaceBelow: CGFloat
    @Environment(\.openClawChatComposerPanels) private var panels
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var showsCompactStatus = true
    /// The last status shown, kept in place while a cleared strip fades out.
    @State private var lastShown: OpenClawChatStatus?

    var body: some View {
        let (current, draftPill) = self.viewModel.composerStatuses
        let restoredDraft = current?.id == OpenClawChatStatus.restoredDraftID ? current : draftPill
        let visible = current ?? self.lastShown
        let status = self.showsCompactStatus || visible?.isWide == true ? visible : nil
        let failure = self.viewModel.replyFailure
        let authRun = self.viewModel.healthOK && failure?.needsSignIn == true ? failure?.latest.runID : nil
        let recovery = self.recovery(for: failure)
        ZStack {
            if let status {
                ChatStatusStripFace(
                    status: status,
                    hasDetails: failure != nil &&
                        [ChatRunFailure.receiptStripID, ChatModelSignInStrip.id, ChatRunBlockingFailure.stripID]
                        .contains(status.id),
                    showsDetails: self.$showsDetails)
                    .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: {
                        self.panels?.statusStripFrame = $0
                    }
                    .onDisappear { self.panels?.statusStripFrame = nil }
                    // Reduce Motion swaps the two widths without resizing: the old row leaves, then the new one
                    // fades in, so no frame shows two sentences.
                    .id(self.reduceMotion ? Optional(status.isWide) : nil)
                    .transition(self.reduceMotion ? ChatStatusStripFace.swap : .opacity)
            }
        }
        .opacity(current == nil ? 0 : 1)
        .frame(maxWidth: .infinity)
        // The effort bar floats between the strip and the composer while it is open.
        .offset(y: self.panels?.panel == .effort && status != nil
            ? -((self.panels?.effortBarHeight ?? 0) + ChatComposerPanelMetrics.gap)
            : 0)
        .padding(.bottom, status == nil ? 0 : self.spaceBelow)
        .task(id: authRun) {
            self.signInRunID = nil
            guard let authRun, await self.viewModel.modelSignInContext()?.canStartSignIn == true,
                  !Task.isCancelled else { return }
            self.signInRunID = authRun
        }
        .onChange(of: failure, initial: true) { previous, current in
            if let current {
                self.strip.clear(ChatRunFailure.stripID)
                self.post(current, recovery: recovery)
            } else if previous != nil {
                self.showsDetails = false
                self.strip.clear(ChatRunFailure.receiptStripID)
            }
        }
        .onChange(of: recovery) { _, action in
            if let failure, self.strip.entries[ChatRunFailure.receiptStripID] != nil {
                self.post(failure, recovery: action)
            }
        }
        .sheet(isPresented: self.$showsDetails) {
            if let failure { ChatRunFailureDetails(failure: failure) }
        }
        .onChange(of: self.strip.current.map(Announcement.init)) { _, announcement in
            announcement?.post()
        }
        .onChange(of: restoredDraft.map(Announcement.init), initial: true) { _, announcement in
            announcement?.post()
        }
        .onChange(of: current, initial: true) { _, current in
            guard current == nil else {
                self.lastShown = current
                return
            }
            guard self.lastShown != nil else { return }
            // A cleared strip fades in its place, then gives its row back in one step. Collapsing the row
            // inside the fade made the transcript above jump up and settle back.
            Task {
                try? await Task.sleep(for: ChatStatusStripMetrics.fadeOut)
                guard self.viewModel.composerStatuses.strip == nil else { return }
                withTransaction(Transaction(animation: nil)) { self.lastShown = nil }
            }
        }
    }

    private enum Recovery { case signIn, changeModel, retry, details }

    private func recovery(for failure: ChatRunFailure?) -> Recovery {
        guard let failure, self.panels != nil, self.viewModel.healthOK,
              !self.viewModel.hasBlockingRunActivity, !self.viewModel.isSending,
              !self.viewModel.isSubmittingDraft else { return .details }
        if failure.needsSignIn, failure.latest.runID == self.signInRunID { return .signIn }
        if self.viewModel.canRetry(failure) { return .retry }
        if failure.latest.recoveries.contains("choose_model"),
           !self.viewModel.composerModelChoicesLocked,
           self.viewModel.modelChoices.contains(where: {
               !self.viewModel.isCurrentPickerModel($0) && self.viewModel.canSelectModel($0.selectionID)
           }) { return .changeModel }
        return .details
    }

    private func post(_ failure: ChatRunFailure, recovery: Recovery) {
        let panels = self.panels
        let details = self.$showsDetails
        let action: OpenClawChatStatus.Action = switch recovery {
        case .signIn:
            .init(title: String(localized: "Sign in")) { panels?.openAccounts() }
        case .changeModel:
            .init(title: String(localized: "Change model")) { panels?.toggle(.model, composerFocused: false) }
        case .retry:
            .init(title: String(localized: "Try again")) { [weak viewModel] in
                await viewModel?.retryFailedReply(runID: failure.latest.runID)
            }
        case .details:
            .init(title: String(localized: "Details")) { details.wrappedValue = true }
        }
        self.strip.post(OpenClawChatStatus(
            id: ChatRunFailure.receiptStripID,
            priority: OpenClawChatStatusPriority.runBlocked - 1,
            text: failure.title,
            tone: .error,
            systemImage: failure.needsSignIn ? "key" : nil,
            action: action,
            clearing: .onSend))
    }

    /// A new strip is spoken once, without moving focus; one the person can act on interrupts.
    private struct Announcement: Equatable {
        let id: String
        let text: String
        let isUrgent: Bool

        init(_ status: OpenClawChatStatus) {
            self.id = status.id
            self.text = status.text
            self.isUrgent = status.action != nil
        }

        @MainActor
        func post() {
            var message = AttributedString(self.text)
            message.accessibilitySpeechAnnouncementPriority = self.isUrgent ? .high : .default
            AccessibilityNotification.Announcement(message).post()
        }
    }
}

struct ChatStatusStripFace: View {
    let status: OpenClawChatStatus
    var hasActivityRow = false
    var hasDetails = false
    var showsDetails: Binding<Bool> = .constant(false)
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.openClawChatComposerPanels) private var panels
    @State private var isPerforming = false

    var body: some View {
        if self.status.id == OpenClawChatStatus.restoredDraftID, let panels {
            Button(action: panels.focusRestoredDraft) {
                self.face.contentShape(Capsule()).accessibilityHidden(true)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(verbatim: self.status.text))
            .accessibilityHint(Text(String(localized: "Places the cursor at the end of the draft.")))
            .accessibilityIdentifier(self.status.id)
        } else {
            self.face
        }
    }

    private var face: some View {
        let status = self.status
        return HStack(spacing: 10) {
            if !self.dynamicTypeSize.isAccessibilitySize || status.tone == .progress {
                ZStack {
                    self.mark(status)
                        .id(Self.markID(status))
                        .transition(Self.swap)
                }
            }
            if let action = status.action, self.dynamicTypeSize.isAccessibilitySize {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 10) {
                        self.message(status)
                        self.actionButton(action)
                    }
                    .fixedSize()
                    VStack(alignment: .leading, spacing: 0) {
                        self.message(status)
                        self.actionButton(action)
                            .padding(.leading, -8)
                            .padding(.bottom, 8)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                self.message(status)
                if let action = status.action {
                    self.actionButton(action)
                        .transition(Self.swap)
                }
            }
        }
        .padding(.leading, ChatStatusStripMetrics.inset)
        // The action's own padding finishes the edge, so its target reaches the strip's corner.
        .padding(.trailing, status.isWide ? ChatStatusStripMetrics.inset - 8 : ChatStatusStripMetrics.inset)
        .frame(minHeight: ChatStatusStripMetrics.height)
        .frame(maxWidth: status.isWide ? .infinity : nil)
        .fixedSize(
            horizontal: false,
            vertical: self.dynamicTypeSize > .large || status.id == OpenClawChatStatus.restoredDraftID)
        // While the capsule widens, the arriving action already sits at its final place; the capsule's own
        // edge hides it until it gets there.
        .clipShape(RoundedRectangle(cornerRadius: ChatStatusStripMetrics.radius, style: .continuous))
        .modifier(CleanChatComposerSurface(cornerRadius: ChatStatusStripMetrics.radius))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-status-strip")
    }

    private var compactDraft: Bool {
        self.status.id == OpenClawChatStatus.restoredDraftID && !self.hasActivityRow && self.dynamicTypeSize <= .large
    }

    private func message(_ status: OpenClawChatStatus) -> some View {
        // One sentence at a time: the old one is gone before the new one is readable, while the
        // capsule's width changes underneath.
        ZStack(alignment: .leading) {
            self.sentence(status)
                .id(status.text)
                .transition(Self.swap)
        }
        .font(OpenClawChatTypography.body(size: 15, weight: .medium, relativeTo: .subheadline))
        .foregroundStyle(OpenClawChatTheme.assistantText)
        // Room above and below wrapped lines; one line still fits the 44 pt the action sets.
        .padding(.vertical, self.compactDraft ? 3 : 10)
        // Full width: the sentence takes the row up to the action, which keeps its own width.
        .frame(maxWidth: status.isWide ? .infinity : nil, alignment: .leading)
        .layoutPriority(1)
        .modifier(StripSentence(status: status, hasDetails: self.hasDetails, showsDetails: self.showsDetails))
    }

    /// The sentence on one line when it fits. When it does not, a name inside it (a host) shortens at its
    /// tail before anything else gives way, as long as a few letters of it still show; otherwise, and at
    /// accessibility sizes, the whole sentence wraps.
    @ViewBuilder
    private func sentence(_ status: OpenClawChatStatus) -> some View {
        if let name = status.truncatable, !self.dynamicTypeSize.isAccessibilitySize,
           let range = status.text.range(of: name)
        {
            ViewThatFits(in: .horizontal) {
                Text(verbatim: status.text)
                    .lineLimit(1)
                    .fixedSize()
                HStack(spacing: 0) {
                    Text(verbatim: String(status.text[..<range.lowerBound])).fixedSize()
                    Text(verbatim: name)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        // Counts as this wide when choosing a layout, then takes the room there is.
                        .frame(idealWidth: ChatStatusStripMetrics.shortestName)
                    // The shortened name's own ellipsis ends "Reconnecting to Stud…", without a second one.
                    let rest = String(status.text[range.upperBound...])
                    if rest != "…" { Text(verbatim: rest).fixedSize() }
                }
                Text(verbatim: status.text)
                    .fixedSize(horizontal: false, vertical: true)
            }
        } else if let compact = status.compactText, !self.dynamicTypeSize.isAccessibilitySize {
            ViewThatFits(in: .horizontal) {
                Text(verbatim: status.text)
                    .lineLimit(1)
                    .fixedSize()
                Text(verbatim: compact)
                    .fixedSize(horizontal: false, vertical: true)
            }
        } else if status.id == OpenClawChatStatus.restoredDraftID {
            let reason = Text(verbatim: status.text).fixedSize(horizontal: false, vertical: true)
            ViewThatFits(in: .vertical) {
                reason
                ScrollView { reason }
            }
            .frame(maxHeight: ChatStatusStripMetrics.height * 5)
        } else {
            Text(verbatim: status.text)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    /// Out, then in: the leaving view fades in 80 ms and the arriving one starts 100 ms in, so no frame holds
    /// two legible strings.
    static let swap: AnyTransition = .asymmetric(
        insertion: .opacity.animation(.easeOut(duration: 0.16).delay(0.1)),
        removal: .opacity.animation(.easeIn(duration: 0.08)))

    private static func markID(_ status: OpenClawChatStatus) -> String {
        if status.tone == .progress { return status.progress == nil ? "progress" : "progress-ring" }
        if let provider = status.providerMark { return "provider-\(provider)" }
        return self.symbol(status)
    }

    private static func symbol(_ status: OpenClawChatStatus) -> String {
        if let systemImage = status.systemImage { return systemImage }
        return status.tone == .info ? "info.circle" : "exclamationmark.circle"
    }

    private func mark(_ status: OpenClawChatStatus) -> some View {
        ZStack {
            if status.tone == .progress, let progress = status.progress {
                ChatStatusStripProgressRing(progress: progress)
            } else if status.tone == .progress {
                // The app's spinner in neutral ink: waiting is not an error.
                ProgressView()
                    .controlSize(.small)
                    .tint(OpenClawChatTheme.muted)
            } else if let provider = status.providerMark {
                ChatProviderMark(providerID: provider)
            } else if status.tone == .critical {
                Image(systemName: Self.symbol(status))
                    .foregroundStyle(OpenClawChatTheme.danger)
            } else {
                Image(systemName: Self.symbol(status))
            }
        }
        // The symbol takes the sentence's own size, so it scales with it.
        .font(OpenClawChatTypography.body(size: 15, weight: .medium, relativeTo: .subheadline))
        .foregroundStyle(OpenClawChatTheme.assistantText)
        .frame(minWidth: 20)
        .accessibilityHidden(true)
    }

    private struct StripSentence: ViewModifier {
        let status: OpenClawChatStatus
        let hasDetails: Bool
        @Binding var showsDetails: Bool

        func body(content: Content) -> some View {
            Group {
                if self.hasDetails {
                    Button { self.showsDetails = true } label: {
                        content.frame(minHeight: ChatStatusStripMetrics.height).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Show error details")
                } else {
                    content.accessibilityElement(children: .ignore).accessibilityAddTraits(.isStaticText)
                }
            }
            .accessibilityLabel(Text(verbatim: self.status.text))
            .accessibilityIdentifier("chat-status-strip-text")
        }
    }

    private func actionButton(_ action: OpenClawChatStatus.Action) -> some View {
        Button {
            guard !self.isPerforming else { return }
            self.isPerforming = true
            Task {
                await action.perform()
                self.isPerforming = false
            }
        } label: {
            // Busy keeps the label's box: the spinner takes its place, the strip does not resize.
            Text(verbatim: action.title)
                .font(OpenClawChatTypography.body(size: 15, weight: .bold, relativeTo: .subheadline))
                .fixedSize(horizontal: !self.dynamicTypeSize.isAccessibilitySize, vertical: true)
                .foregroundStyle(.primary)
                .opacity(self.isPerforming ? 0 : 1)
                .overlay {
                    if self.isPerforming {
                        ProgressView()
                            .controlSize(.small)
                            .tint(OpenClawChatTheme.muted)
                    }
                }
                .padding(.horizontal, 8)
                .frame(minWidth: ChatStatusStripMetrics.height, minHeight: ChatStatusStripMetrics.height)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: !self.dynamicTypeSize.isAccessibilitySize, vertical: true)
        .disabled(self.isPerforming)
        .accessibilityIdentifier("chat-status-strip-action")
    }
}

/// A determinate circular progress mark the size of the small spinner it replaces, in the same neutral ink.
private struct ChatStatusStripProgressRing: View {
    let progress: Double
    @ScaledMetric(relativeTo: .subheadline) private var size: CGFloat = 16

    var body: some View {
        ZStack {
            Circle().stroke(OpenClawChatTheme.muted.opacity(0.3), lineWidth: 2)
            Circle()
                .trim(from: 0, to: min(max(self.progress, 0), 1))
                .stroke(OpenClawChatTheme.muted, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                .rotationEffect(.degrees(-90))
                .animation(.smooth(duration: 0.24), value: self.progress)
        }
        .frame(width: self.size, height: self.size)
    }
}

enum ChatStatusStripMetrics {
    /// The action's 44 pt target is the strip's own height, so a strip with an action is no taller.
    static let height: CGFloat = 44
    static let radius: CGFloat = 22
    static let inset: CGFloat = 16
    /// With the composer's own 4 pt inset and the dock's 6 pt spacing, the strip sits 8 pt above the
    /// composer's surface, as the effort bar does.
    static let composerGap: CGFloat = -2
    /// The pills or an approval card under the strip keep the same 8 pt from it.
    static let cardGap: CGFloat = 8
    /// How long a cleared strip fades before its row closes: the strip's own animation.
    static let fadeOut: Duration = .milliseconds(260)
    /// A shortened host keeps at least this much of itself; below it the sentence wraps instead.
    static let shortestName: CGFloat = 56
}

/// The selected model's missing or failed sign-in, as the strip's standing state: today's phrase with Sign in,
/// which opens Provider accounts in the model sheet. With no model connected at all, the phrase says so and the
/// action is Set up a model, to the same page. It leaves when the model can send again.
struct ChatModelSignInStrip: ViewModifier {
    static let id = "model-sign-in"

    let viewModel: OpenClawChatViewModel
    @Environment(\.openClawChatComposerPanels) private var panels

    func body(content: Content) -> some View {
        content.onChange(of: self.viewModel.composerModelAvailabilityMessage, initial: true) { _, message in
            guard let message else {
                self.viewModel.statusStrip.clear(Self.id)
                return
            }
            let panels = self.panels
            let noModel = self.viewModel.hasNoConnectedModel
            let title = if self.viewModel.selectedModelUnavailableReason == .authFailed {
                String(localized: "Sign in again")
            } else if noModel {
                String(localized: "Set up a model")
            } else {
                String(localized: "Sign in")
            }
            // The owner clears it, so a chat switch that keeps the same model doesn't drop it.
            self.viewModel.statusStrip.post(OpenClawChatStatus(
                id: Self.id,
                priority: OpenClawChatStatusPriority.modelSignIn,
                text: message,
                tone: .error,
                systemImage: noModel ? "exclamationmark.circle" : "key",
                action: OpenClawChatStatus.Action(title: title) { panels?.openAccounts() },
                scope: .app))
        }
    }
}

#endif
