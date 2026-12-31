import AppKit
import Foundation
import SwiftUI

@MainActor
enum ExecApprovalsPromptPresenter {
    private struct PendingPrompt {
        let id: UUID
        let continuation: CheckedContinuation<Bool, Never>
    }

    private struct ActivePrompt {
        let id: UUID
        var panel: NSPanel?
        var continuation: CheckedContinuation<ExecApprovalDecision?, Never>?
        var cancelled = false
    }

    #if DEBUG
    private struct PendingPromptWaiter {
        let count: Int
        let continuation: CheckedContinuation<Void, Never>
    }
    #endif

    private static let approvalSource = UUID()
    private static var activePrompt: ActivePrompt? {
        didSet { ApprovalPromptState.shared.setPending(self.activePrompt != nil, source: self.approvalSource) }
    }

    private static var pendingPrompts: [PendingPrompt] = []
    #if DEBUG
    @MainActor
    private static var pendingPromptWaitersForTesting: [UUID: PendingPromptWaiter] = [:]
    #endif

    static func prompt(
        _ request: ExecApprovalPromptRequest,
        timeoutMs: Int? = nil,
        isStillEligible: @MainActor () -> Bool = { true }) async -> ExecApprovalDecision?
    {
        if let timeoutMs, timeoutMs <= 0 { return nil }
        let promptID = UUID()
        let timeoutWorkItem = timeoutMs.map { _ in
            DispatchWorkItem {
                MainActor.assumeIsolated {
                    self.cancelPrompt(id: promptID)
                }
            }
        }
        if let timeoutMs, let timeoutWorkItem {
            DispatchQueue.main.asyncAfter(
                deadline: .now() + .milliseconds(timeoutMs),
                execute: timeoutWorkItem)
        }
        defer { timeoutWorkItem?.cancel() }
        return await withTaskCancellationHandler {
            guard !Task.isCancelled, await self.acquirePrompt(id: promptID) else { return nil }
            guard !Task.isCancelled, self.activePrompt?.cancelled != true else {
                self.releasePrompt(id: promptID)
                return nil
            }
            guard isStillEligible() else {
                self.releasePrompt(id: promptID)
                return nil
            }
            let decision = await self.runPrompt(request, id: promptID)
            let cancelled = self.activePrompt?.id == promptID && self.activePrompt?.cancelled == true
            self.releasePrompt(id: promptID)
            return Task.isCancelled || cancelled ? nil : decision
        } onCancel: {
            // Caller deadlines cancel only their own panel or queued request.
            // An expired approval must not outlive or block later requests.
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    self.cancelPrompt(id: promptID)
                }
            }
        }
    }

    private static func runPrompt(
        _ request: ExecApprovalPromptRequest,
        id: UUID) async -> ExecApprovalDecision?
    {
        await withCheckedContinuation { continuation in
            guard self.activePrompt?.id == id else {
                continuation.resume(returning: nil)
                return
            }
            let panel = self.buildPanel(request) { decision in
                self.finishPrompt(id: id, decision: decision)
            }
            self.activePrompt?.panel = panel
            self.activePrompt?.continuation = continuation
            AppActivation.shared.activate()
            panel.center()
            AppActivation.shared.makeKeyAndOrderFront(window: panel)
            panel.makeFirstResponder(nil)
            // A nested runModal loop blocks SwiftUI's MainActor callbacks and deadlines.
            // Suspend this caller instead; the queue still owns one active approval.
        }
    }

    private static func finishPrompt(id: UUID, decision: ExecApprovalDecision?) {
        guard self.activePrompt?.id == id, let continuation = self.activePrompt?.continuation else { return }
        self.activePrompt?.continuation = nil
        self.activePrompt?.panel?.close()
        self.activePrompt?.panel = nil
        continuation.resume(returning: decision)
    }

    private static func acquirePrompt(id: UUID) async -> Bool {
        // Keep one approval visible; caller cancellation and deadlines remove expired waiters.
        if self.activePrompt == nil {
            self.activePrompt = ActivePrompt(id: id)
            return true
        }
        return await withCheckedContinuation { continuation in
            self.pendingPrompts.append(PendingPrompt(id: id, continuation: continuation))
            #if DEBUG
            self.resumePendingPromptWaitersForTesting()
            #endif
        }
    }

    private static func releasePrompt(id: UUID) {
        guard self.activePrompt?.id == id else { return }
        self.activePrompt = nil
        guard !self.pendingPrompts.isEmpty else { return }
        let next = self.pendingPrompts.removeFirst()
        #if DEBUG
        self.resumePendingPromptWaitersForTesting()
        #endif
        self.activePrompt = ActivePrompt(id: next.id)
        next.continuation.resume(returning: true)
    }

    private static func cancelPrompt(id: UUID) {
        if self.activePrompt?.id == id {
            self.activePrompt?.cancelled = true
            self.finishPrompt(id: id, decision: nil)
            return
        }
        guard let index = self.pendingPrompts.firstIndex(where: { $0.id == id }) else { return }
        let pending = self.pendingPrompts.remove(at: index)
        #if DEBUG
        self.resumePendingPromptWaitersForTesting()
        #endif
        pending.continuation.resume(returning: false)
    }

    nonisolated static func allowedPromptDecisions(_ request: ExecApprovalPromptRequest) -> [ExecApprovalDecision] {
        let decisions = if let allowed = request.allowedDecisions, !allowed.isEmpty {
            allowed
        } else {
            ExecApprovalPromptRequest.allowedDecisions(forAsk: request.ask)
        }
        return request.loginDetails?.available(decisions) ?? decisions
    }

    static func buildPanel(
        _ request: ExecApprovalPromptRequest,
        onDecision: @escaping (ExecApprovalDecision?) -> Void) -> NSPanel
    {
        let screenSize = NSScreen.main?.visibleFrame.size ?? NSSize(width: 800, height: 700)
        let width = min(680, screenSize.width - 40)
        let command = ExecApprovalCommandDisplaySanitizer.sanitize(request.command)
        // Match the command viewer's font and horizontal insets when choosing its initial height.
        let commandBounds = (command as NSString).boundingRect(
            with: NSSize(width: width - 80, height: .greatestFiniteMagnitude),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: [.font: NSFont.monospacedSystemFont(ofSize: 13, weight: .regular)])
        let decisions = self.allowedPromptDecisions(request)
        let warningHeight: CGFloat = request
            .loginDetails != nil ? 150 : (request.warningText?.isEmpty == false ? 90 : 0)
        let chromeHeight: CGFloat = 320 + (decisions.contains(.allowAlways) ? 30 : 0) + warningHeight
        let commandHeight = min(240, max(56, ceil(commandBounds.height) + 28))
        let size = NSSize(width: width, height: min(chromeHeight + commandHeight, screenSize.height - 80))
        let panel = ExecApprovalPanel(
            contentRect: NSRect(origin: .zero, size: size),
            styleMask: [.titled, .fullSizeContentView, .resizable],
            backing: .buffered,
            defer: false)
        panel.onDismiss = { onDecision(decisions.contains(.deny) ? .deny : nil) }
        panel.sharingType = .none
        panel.level = .modalPanel
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.title = String(localized: "OpenClaw Command Approval")
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.isReleasedWhenClosed = false
        panel.isRestorable = false
        panel.hidesOnDeactivate = false
        panel.isMovableByWindowBackground = true
        panel.contentMinSize = NSSize(width: min(560, size.width), height: min(chromeHeight + 56, size.height))
        for type in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] {
            panel.standardWindowButton(type)?.isHidden = true
        }
        let host = NSHostingView(rootView: ExecApprovalPanelView(
            request: request,
            decisions: decisions,
            onDecision: { onDecision($0) }))
        // The panel owns the bounds; long commands and paths scroll within them.
        // Intrinsic text width must never enlarge an approval beyond the display.
        host.sizingOptions = []
        panel.contentView = host
        return panel
    }

    nonisolated static func agentLabel(_ agentId: String?) -> String? {
        self.sanitizedContextValue(agentId).map { String(format: String(localized: "Agent %@"), $0) }
    }

    nonisolated static func sanitizedContextValue(_ value: String?) -> String? {
        let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmed.isEmpty else { return nil }
        return ExecApprovalCommandDisplaySanitizer.sanitize(trimmed)
    }
}

private final class ExecApprovalPanel: NSPanel {
    var onDismiss: (() -> Void)?

    override func cancelOperation(_ sender: Any?) {
        self.onDismiss?()
    }
}

#if DEBUG
extension ExecApprovalsPromptPresenter {
    static func reservePromptForTesting() -> UUID? {
        guard self.activePrompt == nil else { return nil }
        let id = UUID()
        self.activePrompt = ActivePrompt(id: id)
        return id
    }

    static func releasePromptForTesting(id: UUID) {
        self.releasePrompt(id: id)
    }

    @MainActor
    static func waitForPendingPromptCountForTesting(_ count: Int) async {
        guard self.pendingPrompts.count != count else { return }
        let id = UUID()
        await withCheckedContinuation { continuation in
            self.pendingPromptWaitersForTesting[id] = PendingPromptWaiter(
                count: count,
                continuation: continuation)
        }
    }

    @MainActor
    private static func resumePendingPromptWaitersForTesting() {
        let count = self.pendingPrompts.count
        let waiterIDs = self.pendingPromptWaitersForTesting.compactMap { id, waiter in
            waiter.count == count ? id : nil
        }
        for id in waiterIDs {
            self.pendingPromptWaitersForTesting.removeValue(forKey: id)?.continuation.resume()
        }
    }
}
#endif
