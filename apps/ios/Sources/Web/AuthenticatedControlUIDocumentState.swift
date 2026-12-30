import Observation
import SwiftUI
import WebKit

@MainActor
@Observable
final class AuthenticatedControlUIDocumentState {
    enum Phase {
        case loading
        case slow
        case ready
        case failed
    }

    private(set) var phase: Phase = .loading
    private(set) var reloadID = 0
    private(set) var failureMessage: String?
    @ObservationIgnored private var progressTask: Task<Void, Never>?
    @ObservationIgnored private var presentationTask: Task<Void, Never>?
    @ObservationIgnored private weak var currentView: WKWebView?
    @ObservationIgnored private var idleSamples = 0

    func begin(in webView: WKWebView) {
        self.cancel()
        self.phase = .loading
        self.failureMessage = nil
        self.currentView = webView
        self.idleSamples = 0
        self.progressTask = Task { [weak self, weak webView] in
            var progress = 0.0
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .seconds(1))
                } catch { return }
                guard !Task.isCancelled, let self, let webView else { return }
                if webView.window?.windowScene?.activationState != .foregroundActive ||
                    webView.estimatedProgress > progress
                {
                    self.idleSamples = 0
                    progress = webView.estimatedProgress
                    continue
                }
                self.idleSamples += 1
                if self.idleSamples >= 15 {
                    self.phase = .slow
                    return
                }
            }
        }
    }

    func didFinishLoading(in webView: WKWebView) {
        guard self.currentView === webView else { return }
        self.idleSamples = 0
        self.presentationTask?.cancel()
        self.presentationTask = Task { [weak self, weak webView] in
            var resources = 0
            while !Task.isCancelled {
                guard let webView else { return }
                let sample = try? await webView.evaluateJavaScript(Self.presentation) as? [String: Int]
                guard !Task.isCancelled, let self else { return }
                if sample?["presented"] == 1 {
                    self.cancel()
                    self.phase = .ready
                    return
                }
                if let count = sample?["resources"], count > resources {
                    resources = count
                    self.idleSamples = 0
                }
                do {
                    try await Task.sleep(for: self.phase == .slow ? .seconds(2) : .milliseconds(350))
                } catch { return }
            }
        }
    }

    private static let presentation = """
    (() => {
      if (document.getElementById('openclaw-style-error')) return {presented: 1};
      const app = document.querySelector('openclaw-app');
      const recovery = document.querySelector('#openclaw-mount-fallback:not([hidden])');
      const waiting = () => ({
        resources: performance.getEntriesByType('resource').filter(entry =>
          entry.initiatorType !== 'fetch' || !entry.name.includes('openclaw_mount_recovery=')
        ).length
      });
      if (recovery) {
        const manual = recovery.dataset.recovery === 'stopped' ||
          (recovery.matches('[role="alert"]:not([data-recovery])') && recovery.querySelector('#openclaw-mount-retry'));
        return manual ? {presented: 1} : waiting();
      }
      if (!app || app.querySelector('.lazy-view-error, .connect-splash[role="alert"]')) return {presented: 1};
      const state = window.openclawControlUi?.snapshot?.();
      const loading = app.querySelector('.connect-splash--skeleton, .lazy-view-state--loading, '
        + '[data-connection-state="connecting"], [data-panel-skeleton="desktop"], '
        + '[data-panel-skeleton="terminal"], [data-panel-skeleton="board"]');
      const ready = state?.ready ?? (app.innerText.trim().length > 0);
      return ready && !loading ? {presented: 1} : waiting();
    })()
    """

    func cancel(in webView: WKWebView? = nil) {
        guard webView == nil || self.currentView === webView else { return }
        self.currentView = nil
        self.progressTask?.cancel()
        self.progressTask = nil
        self.presentationTask?.cancel()
        self.presentationTask = nil
    }

    func fail(_ message: String? = nil) {
        self.cancel()
        guard self.phase != .failed else { return }
        self.failureMessage = message
        self.phase = .failed
    }

    func reload() {
        self.cancel()
        self.phase = .loading
        self.reloadID += 1
    }
}

struct DashboardDocumentPresentation: ViewModifier {
    @Environment(\.gatewayPageRecovery) private var recovery
    let state: AuthenticatedControlUIDocumentState
    var page: ControlUIHubPage?

    func body(content: Content) -> some View {
        let ready = self.state.phase == .ready
        ZStack {
            content
                .allowsHitTesting(ready)
                .accessibilityHidden(!ready)
            if !ready {
                OpenClawProBackground()
                if self.state.phase == .loading {
                    ProgressView().controlSize(.large)
                } else {
                    let slow = self.state.phase == .slow
                    OpenClawUnavailableView(
                        systemImage: self.page?.symbol ?? "rectangle.grid.2x2",
                        title: slow ? String(localized: "This page is taking longer than usual") :
                            self.page?.failedTitle ?? String(localized: "Web app unavailable"),
                        message: slow ? nil : self.state.failureMessage ??
                            String(localized: "Check your connection, then reload to reconnect."),
                        primary: .init(
                            title: String(localized: "Reload"),
                            accessibilityIdentifier: "ControlUIHub.Reload",
                            perform: { self.state.reload() }),
                        secondary: self.recovery.openConnectionSettings.map {
                            .init(title: String(localized: "Connection Settings"), perform: $0)
                        })
                }
            }
        }
    }
}
