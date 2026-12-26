import AppKit
import SwiftUI

/// The Settings, dashboard recovery and menu entry points share one sign-in sheet.
@MainActor
final class MacOpenClawIDSignInPresenter: NSObject, NSWindowDelegate {
    static let shared = MacOpenClawIDSignInPresenter()
    private var window: NSWindow?

    func present(_ intent: OnboardingOpenClawIDIntent = .connect) {
        if let window = self.window {
            AppActivation.shared.makeKeyAndOrderFront(window: window)
            return
        }
        let model = OnboardingOpenClawIDModel(
            service: OnboardingOpenClawIDSignInService(),
            onJoined: { [weak self] claw in try self?.finish(claw: claw) })
        self.show(OnboardingOpenClawIDView(model: model, onClose: { [weak self] in self?.close() }))
        let started = model.begin(intent)
        guard intent == .reconnect, model.accountUnavailableReason == nil else { return }
        Task { @MainActor in
            await started?.value
            if model.step == .signIn, model.error == nil { model.perform(.signIn) }
        }
    }

    /// Asks about tools for a claw this Mac reconnected to after its upgrade.
    func presentTools() {
        guard let device = MacOpenClawIDDeviceStore.shared.load() else { return }
        let view = OpenClawIDResumeToolsView(
            claw: device.hostname,
            model: OpenClawIDSettingsModel(),
            onClose: { [weak self] in self?.close() })
        if let window = self.window {
            window.contentView = NSHostingView(rootView: view)
            AppActivation.shared.makeKeyAndOrderFront(window: window)
        } else {
            self.show(view)
        }
    }

    private func finish(claw: String) throws {
        let store = MacOpenClawIDDeviceStore.shared
        guard let device = store.load(), store.reconnect.offersTools(for: device) else {
            try MacOpenClawIDJoinCompletion.finish(claw: claw)
            self.close()
            return
        }
        try MacOpenClawIDJoinCompletion.finish(claw: claw, openDashboard: { [weak self] in
            AppNavigationActions.openDashboard()
            self?.presentTools()
        })
    }

    private func show(_ view: some View) {
        let window = NSWindow(
            contentRect: .zero, styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.delegate = self
        window.title = "OpenClaw ID"
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: view)
        window.center()
        self.window = window
        if let parent = NSApp.keyWindow {
            parent.beginSheet(window) { [weak self] _ in self?.close() }
        } else {
            AppActivation.shared.makeKeyAndOrderFront(window: window)
        }
    }

    func windowWillClose(_ notification: Notification) {
        self.close()
    }

    private func close() {
        guard let window = self.window else { return }
        self.window = nil
        window.sheetParent?.endSheet(window)
        window.contentView = nil
        window.close()
    }
}

/// The last step of reconnecting an upgraded claw whose replaced pairing ran tools.
struct OpenClawIDResumeToolsView: View {
    let claw: String
    @Bindable var model: OpenClawIDSettingsModel
    let onClose: () -> Void

    var body: some View {
        VStack(spacing: 18) {
            if self.model.runsTools {
                Image(systemName: "checkmark.circle").font(.system(size: 44)).foregroundStyle(.tint)
                Text("Tools are on").font(.largeTitle.weight(.semibold))
                Text(verbatim: String(
                    format: String(localized: "This Mac runs tools for %@ again."), self.claw))
                    .foregroundStyle(.secondary)
                Button("Done", action: self.onClose).buttonStyle(.borderedProminent)
            } else if let pending = self.model.pendingTools {
                Text("Allow this Mac’s capabilities?").font(.system(size: 23, weight: .semibold))
                OpenClawIDToolsReview(
                    claw: self.claw,
                    device: InstanceIdentity.displayName,
                    access: pending.access,
                    busy: self.model.busy,
                    onApprove: { self.model.approveTools() },
                    onCancel: { self.model.cancelTools() })
            } else {
                let issue = MacOpenClawIDConnectionIssue.toolsOff(claw: self.claw)
                Image(systemName: "wrench.and.screwdriver").font(.system(size: 44)).foregroundStyle(.tint)
                Text(issue.title).font(.largeTitle.weight(.semibold))
                Text(issue.message).foregroundStyle(.secondary)
                Button(issue.label(.resumeTools)) {
                    self.model.confirm(.startTools(claw: self.claw, device: InstanceIdentity.displayName))
                }
                .buttonStyle(.borderedProminent).disabled(self.model.busy)
                Button(issue.label(.declineTools)) {
                    MacOpenClawIDIssueActions.perform(.declineTools)
                    self.onClose()
                }
                .disabled(self.model.busy)
            }
            if self.model.busy { ProgressView() }
            if let error = self.model.error { Text(error).font(.callout).foregroundStyle(.orange) }
        }
        .multilineTextAlignment(.center)
        .padding(28)
        .frame(width: 574)
    }
}
