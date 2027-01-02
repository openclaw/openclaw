import AppKit
import Foundation
import OpenClawKit
import OSLog
import Security

private let deepLinkLogger = Logger(subsystem: "ai.openclaw", category: "DeepLink")

enum DeepLinkAgentPolicy {
    static let maxMessageChars = 20000
    static let maxUnkeyedConfirmChars = 240

    enum ValidationError: Error, Equatable, LocalizedError {
        case messageTooLongForConfirmation(max: Int, actual: Int)

        var errorDescription: String? {
            switch self {
            case let .messageTooLongForConfirmation(max, actual):
                "Message is too long to confirm safely (\(actual) chars; max \(max) without key)."
            }
        }
    }

    static func validateMessageForHandle(message: String, allowUnattended: Bool) -> Result<Void, ValidationError> {
        if !allowUnattended, message.count > self.maxUnkeyedConfirmChars {
            return .failure(.messageTooLongForConfirmation(max: self.maxUnkeyedConfirmChars, actual: message.count))
        }
        return .success(())
    }

    static func effectiveDelivery(
        link: AgentDeepLink,
        allowUnattended: Bool) -> (deliver: Bool, to: String?, channel: GatewayAgentChannel)
    {
        if !allowUnattended {
            // Without the unattended key, ignore delivery/routing knobs to reduce exfiltration risk.
            return (deliver: false, to: nil, channel: .last)
        }
        let channel = GatewayAgentChannel(raw: link.channel)
        let deliver = channel.shouldDeliver(link.deliver)
        let to = link.to?.nonEmpty
        return (deliver: deliver, to: to, channel: channel)
    }
}

@MainActor
final class DeepLinkHandler {
    static let shared = DeepLinkHandler()

    private var lastPromptAt: Date = .distantPast
    private let gatewaySetup: @MainActor (GatewayConnectDeepLink) async -> Void

    /// Ephemeral, in-memory key used for unattended deep links originating from the in-app Canvas.
    /// This avoids blocking Canvas init on UserDefaults and doesn't weaken the external deep-link prompt:
    /// outside callers can't know this randomly generated key.
    private nonisolated static let canvasUnattendedKey: String = DeepLinkHandler.generateRandomKey()

    init(gatewaySetup: @escaping @MainActor (GatewayConnectDeepLink) async -> Void = { link in
        await DashboardManager.shared.handleGatewaySetup(link)
    }) {
        self.gatewaySetup = gatewaySetup
    }

    nonisolated static func reefInviteFragment(_ url: URL) -> String? {
        guard let link = URLComponents(url: url, resolvingAgainstBaseURL: false),
              link.scheme == "openclaw", link.host == "reef", link.path == "/invite",
              link.user == nil, link.password == nil, link.port == nil, link.fragment == nil,
              let items = link.queryItems, items.count == 1, items[0].name == "reefInvite",
              let value = items[0].value, value.utf8.count <= 2048,
              let invite = URLComponents(string: value), ["http", "https"].contains(invite.scheme ?? ""),
              invite.host != nil, invite.user == nil, invite.password == nil,
              invite.path == "/invite", invite.fragment != nil,
              let query = link.percentEncodedQuery
        else { return nil }
        return "#" + query
    }

    func handle(url: URL) async {
        if let fragment = Self.reefInviteFragment(url) {
            await DashboardManager.shared.show(atPath: "/settings/channels", fragment: fragment)
            return
        }
        if let link = CatalogInstallDeepLink(url: url) {
            // The dashboard resolves the example and owns all install/enable confirmation.
            await DashboardManager.shared.show(atPath: link.dashboardPath, search: link.dashboardSearch)
            return
        }
        if let link = SessionNavigationDeepLink(url: url) {
            await self.handleSessionNavigation(link: link)
            return
        }
        guard let route = DeepLinkParser.parse(url) else {
            deepLinkLogger.debug("ignored deep link \(Self.invalidRouteMetadata(url), privacy: .public)")
            return
        }
        switch route {
        case .dashboard:
            AppNavigationActions.openDashboard()
            return
        case let .agent(link):
            guard !AppStateStore.shared.isPaused else {
                self.presentAlert(title: "OpenClaw is paused", message: "Unpause OpenClaw to run agent actions.")
                return
            }
            await self.handleAgent(link: link, originalURL: url)
        case let .gateway(link):
            await self.gatewaySetup(link)
        case let .gatewayAdd(link):
            GatewayBrowserOnboardingController.shared.present(link)
        }
    }

    static func invalidRouteMetadata(_ url: URL) -> String {
        let scheme = url.scheme?.lowercased() ?? "missing"
        let route = url.host?.lowercased() ?? "missing"
        return "scheme=\(scheme) route=\(route)"
    }

    private func handleSessionNavigation(link: SessionNavigationDeepLink) async {
        guard Date().timeIntervalSince(self.lastPromptAt) >= 1.0 else { return }
        self.lastPromptAt = Date()
        let primary = AppStateStore.shared.primaryGatewaySnapshot()
        let generation = AppNavigationActions.presentationGeneration
        let message =
            "Open this conversation on the primary Gateway?\n\n\(link.sessionKey)\n\n" +
            "Opening chat may mark it as read and resume delivery of previously queued messages."
        guard await self.confirm(title: "Open conversation?", message: message, buttonTitle: "Open"),
              AppStateStore.shared.isCurrentPrimaryGateway(primary),
              generation == AppNavigationActions.presentationGeneration
        else { return }

        let connection = GatewayConnection.shared
        var lease: GatewayConnection.ServerLease?
        let isCurrent: @MainActor () -> Bool = {
            AppStateStore.shared.isCurrentPrimaryGateway(primary) &&
                generation == AppNavigationActions.presentationGeneration &&
                (lease.map { connection.serverLeaseMatchesCurrentState($0) } ?? true)
        }
        do {
            let sourceLease = try await connection.acquireServerLease()
            lease = sourceLease
            guard isCurrent() else { return }
            let data = try await connection.request(
                method: "sessions.describe",
                params: ["key": AnyCodable(link.sessionKey)],
                ifCurrentServerLease: sourceLease)
            guard isCurrent() else { return }
            struct Descriptor: Decodable {
                struct Session: Decodable { let key: String }
                let session: Session?
            }
            guard try JSONDecoder().decode(Descriptor.self, from: data).session?.key == link.sessionKey else {
                self.presentAlert(
                    title: "Conversation unavailable",
                    message: "This conversation no longer exists or is not accessible on the primary Gateway.")
                return
            }
            AppNavigationActions.openChat(sessionKey: link.sessionKey)
        } catch {
            guard isCurrent(), !(error is CancellationError) else { return }
            self.presentAlert(
                title: "Could Not Open Conversation",
                message: "Connect to the primary Gateway and check that this conversation is accessible, then try again.")
        }
    }

    private func handleAgent(link: AgentDeepLink, originalURL: URL) async {
        let messagePreview = link.message.trimmingCharacters(in: .whitespacesAndNewlines)
        if messagePreview.count > DeepLinkAgentPolicy.maxMessageChars {
            self.presentAlert(title: "Deep link too large", message: "Message exceeds 20,000 characters.")
            return
        }

        let allowUnattended = link.key == Self.canvasUnattendedKey || link.key == Self.currentKey()
        if !allowUnattended {
            if Date().timeIntervalSince(self.lastPromptAt) < 1.0 {
                deepLinkLogger.debug("throttling deep link prompt")
                return
            }
            self.lastPromptAt = Date()

            if case let .failure(error) = DeepLinkAgentPolicy.validateMessageForHandle(
                message: messagePreview,
                allowUnattended: allowUnattended)
            {
                self.presentAlert(title: "Deep link blocked", message: error.localizedDescription)
                return
            }

            let urlText = originalURL.absoluteString
            let urlPreview = urlText.count > 500 ? "\(urlText.prefix(500))…" : urlText
            let body =
                "Run the agent with this message?\n\n\(messagePreview)\n\nURL:\n\(urlPreview)"
            guard await self.confirm(title: "Run OpenClaw agent?", message: body) else { return }
        }

        if AppStateStore.shared.connectionMode == .local {
            GatewayProcessManager.shared.setActive(true)
        }

        do {
            let effectiveDelivery = DeepLinkAgentPolicy.effectiveDelivery(link: link, allowUnattended: allowUnattended)
            let explicitSessionKey = link.sessionKey?.nonEmpty
            let resolvedSessionKey: String = if let explicitSessionKey {
                explicitSessionKey
            } else {
                await GatewayConnection.shared.mainSessionKey()
            }
            let invocation = GatewayAgentInvocation(
                message: messagePreview,
                sessionKey: resolvedSessionKey,
                thinking: link.thinking?.nonEmpty,
                deliver: effectiveDelivery.deliver,
                to: effectiveDelivery.to,
                channel: effectiveDelivery.channel,
                timeoutSeconds: link.timeoutSeconds,
                idempotencyKey: UUID().uuidString)

            let res = await GatewayConnection.shared.sendAgent(invocation)
            if !res.ok {
                throw NSError(
                    domain: "DeepLink",
                    code: 1,
                    userInfo: [NSLocalizedDescriptionKey: res.error ?? "agent request failed"])
            }
        } catch {
            self.presentAlert(title: "Agent request failed", message: error.localizedDescription)
        }
    }

    static func currentKey() -> String {
        let defaults = AppDefaults.standard
        if let key = defaults.string(forKey: deepLinkKeyKey), !key.isEmpty {
            return key
        }
        let key = self.generateRandomKey()
        defaults.set(key, forKey: deepLinkKeyKey)
        return key
    }

    private nonisolated static func generateRandomKey() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        let data = Data(bytes)
        return data
            .base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private func confirm(title: String, message: String, buttonTitle: String = "Run") async -> Bool {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: buttonTitle)
        alert.addButton(withTitle: "Cancel")
        alert.alertStyle = .warning
        return await AppActivation.shared.response(to: alert) == .alertFirstButtonReturn
    }

    private func presentAlert(title: String, message: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.alertStyle = .informational
        AppActivation.shared.presentAlert(alert)
    }
}
