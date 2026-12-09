import Foundation
import OpenClawIPC
import OpenClawKit

private struct RemoteGatewayProbeTimeout: LocalizedError, Sendable {
    let timeoutMs: Double

    var errorDescription: String? {
        "Remote gateway check timed out after \(Int(self.timeoutMs))ms"
    }
}

enum RemoteGatewayAuthIssue: Equatable {
    case tokenRequired
    case tokenMismatch
    case gatewayTokenNotConfigured
    case setupCodeExpired
    case passwordRequired
    case pairingRequired
    case trustedProxyIdentityRequired
    case tailscaleIdentityUnavailable

    init?(error: Error) {
        guard let authError = error as? GatewayConnectAuthError else {
            return nil
        }
        switch authError.detail {
        case .authTokenMissing:
            self = .tokenRequired
        case .authTokenMismatch:
            self = .tokenMismatch
        case .authTokenNotConfigured:
            self = .gatewayTokenNotConfigured
        case .authBootstrapTokenInvalid:
            self = .setupCodeExpired
        case .authPasswordMissing, .authPasswordMismatch, .authPasswordNotConfigured:
            self = .passwordRequired
        case .pairingRequired:
            self = .pairingRequired
        case .authIdentityHeaderRequired:
            self = .trustedProxyIdentityRequired
        case .authTailscaleIdentityMissing, .authTailscaleProxyMissing,
             .authTailscaleWhoisFailed, .authTailscaleIdentityMismatch:
            self = .tailscaleIdentityUnavailable
        default:
            return nil
        }
    }

    var title: String {
        switch self {
        case .tokenRequired:
            "This gateway requires an auth token"
        case .tokenMismatch:
            "That token did not match the gateway"
        case .gatewayTokenNotConfigured:
            "This gateway host needs token setup"
        case .setupCodeExpired:
            "This setup code is no longer valid"
        case .passwordRequired:
            "Check this gateway's password"
        case .pairingRequired:
            "This device needs pairing approval"
        case .trustedProxyIdentityRequired:
            "Trusted-proxy identity was not received"
        case .tailscaleIdentityUnavailable:
            "Tailscale Serve identity could not be verified"
        }
    }

    var body: String {
        switch self {
        case .tokenRequired:
            "On the gateway host, run `openclaw gateway auth-token --show` in an interactive terminal. "
                + "Click Change connection and paste its output into Gateway token. "
                + "Save the connection, then try again."
        case .tokenMismatch:
            "On the gateway host, run `openclaw gateway auth-token --show` in an interactive terminal. "
                + "Click Change connection and replace Gateway token with its output. "
                + "Save the connection, then try again."
        case .gatewayTokenNotConfigured:
            "This gateway is set to token auth, but no `gateway.auth.token` is configured on the gateway host. "
                + "If the gateway uses an environment variable instead, "
                + "set `OPENCLAW_GATEWAY_TOKEN` before starting the gateway."
        case .setupCodeExpired:
            "Get a fresh setup code from the Gateway owner. Click Change connection and paste it into "
                + "Address or setup code. Save the connection, then try again."
        case .passwordRequired:
            "Click Change connection and enter the gateway host's configured password in the Gateway password field. "
                + "Save the connection, then try again. If no password is configured, "
                + "set `gateway.auth.password` or `OPENCLAW_GATEWAY_PASSWORD` on the gateway host."
        case .pairingRequired:
            "Approve this device from an already-paired OpenClaw client. "
                + "In your OpenClaw chat, run `/pair approve`, then click **Check connection** again."
        case .trustedProxyIdentityRequired:
            "The gateway did not receive the identity header required by its trusted proxy. "
                + "Use the configured reverse-proxy route (such as a Cloudflare Access saved Gateway), "
                + "or enable "
                + "`gateway.auth.allowTailscale` for the managed Serve operator UI. "
                + "The macOS primary node still requires a valid device token. "
                + "If necessary, bootstrap it via the SSH tunnel transport with the gateway's "
                + "configured local-direct password and approve pairing."
        case .tailscaleIdentityUnavailable:
            "The gateway could not verify this client through managed Tailscale Serve. "
                + "Check the Serve URL, the tailnet sign-in, and the gateway's Tailscale setup. "
                + "Tailscale identity authorizes operator UI only; the macOS node also needs "
                + "a separately approved device credential."
        }
    }

    var footnote: String? {
        switch self {
        case .tokenRequired, .gatewayTokenNotConfigured:
            "No token yet? Generate one on the gateway host with "
                + "`openclaw doctor --generate-gateway-token`, then set it as `gateway.auth.token`."
        case .setupCodeExpired:
            nil
        case .pairingRequired:
            "If you do not have another paired OpenClaw client yet, "
                + "approve the pending request on the gateway host with `openclaw devices approve`."
        case .tokenMismatch, .passwordRequired, .tailscaleIdentityUnavailable:
            nil
        case .trustedProxyIdentityRequired:
            "Pairing approval alone does not replace a missing device token."
        }
    }

    var statusMessage: String {
        switch self {
        case .tokenRequired:
            "This gateway requires an auth token. Run openclaw gateway auth-token --show on the gateway host."
        case .tokenMismatch:
            "Gateway token mismatch. Run openclaw gateway auth-token --show on the gateway host."
        case .gatewayTokenNotConfigured:
            "This gateway has token auth enabled, but no gateway.auth.token is configured on the host."
        case .setupCodeExpired:
            "Setup code no longer valid. Get a fresh code from the Gateway owner and use Change connection."
        case .passwordRequired:
            "Click Change connection and enter the gateway password in the Gateway password field. "
                + "If needed, configure gateway.auth.password or OPENCLAW_GATEWAY_PASSWORD on the gateway host."
        case .pairingRequired:
            "Pairing required. In an already-paired OpenClaw client, "
                + "run /pair approve, then check the connection again."
        case .trustedProxyIdentityRequired:
            "Trusted-proxy header missing. Use the authorized proxy route or managed Serve for UI; "
                + "a macOS node needs a separate device token (SSH tunnel for initial pairing)."
        case .tailscaleIdentityUnavailable:
            "Tailscale Serve identity check failed. Verify the Serve URL and tailnet login. "
                + "A macOS node also requires its own device token."
        }
    }
}

enum RemoteGatewayProbeResult: Equatable {
    case ready(RemoteGatewayProbeSuccess)
    case authIssue(RemoteGatewayAuthIssue)
    case failed(String)
}

struct RemoteGatewayProbeSuccess: Equatable {
    let authSource: GatewayAuthSource?

    var title: String {
        switch self.authSource {
        case .some(.deviceToken):
            "Connected via paired device"
        case .some(.bootstrapToken):
            "Connected with setup code"
        case .some(.sharedToken):
            "Connected with gateway token"
        case .some(.password):
            "Connected with password"
        case .some(GatewayAuthSource.none), nil:
            "Remote gateway ready"
        }
    }

    var detail: String? {
        switch self.authSource {
        case .some(.deviceToken):
            "This app used a stored device token. New or unpaired devices may still need the gateway token."
        case .some(.bootstrapToken):
            "This app is still using the temporary setup code. "
                + "Approve pairing to finish provisioning device-scoped auth."
        case .some(.sharedToken), .some(.password), .some(GatewayAuthSource.none), nil:
            nil
        }
    }
}

enum RemoteGatewayProbe {
    private static let gatewayProbeTimeoutMs: Double = 10000

    @MainActor
    static func run() async -> RemoteGatewayProbeResult {
        guard AppStateStore.shared.syncGatewayConfigNow() else {
            return .failed("Save valid remote gateway settings before checking the connection")
        }
        let settings = CommandResolver.connectionSettings()
        let transport = AppStateStore.shared.remoteTransport

        if transport == .direct {
            let trimmedUrl = AppStateStore.shared.remoteUrl.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmedUrl.isEmpty else {
                return .failed("Set a gateway URL first")
            }
            guard GatewayRemoteConfig.normalizeGatewayUrl(trimmedUrl) != nil else {
                return .failed(GatewayRemoteConfig.directGatewayUrlValidationMessage)
            }
        } else {
            let trimmedTarget = settings.target.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmedTarget.isEmpty else {
                return .failed("Set an SSH target first")
            }
            if let validationMessage = CommandResolver.sshTargetValidationMessage(trimmedTarget) {
                return .failed(validationMessage)
            }
            guard let sshCommand = self.sshCheckCommand(
                target: settings.target,
                identity: settings.identity,
                hostKeyPolicy: settings.sshHostKeyPolicy)
            else {
                return .failed("SSH target is invalid")
            }

            let sshResult = await ShellExecutor.run(
                command: sshCommand,
                cwd: nil,
                env: CommandResolver.sshEnvironment(),
                timeout: 8)
            guard sshResult.ok else {
                return .failed(self.formatSSHFailure(sshResult, target: settings.target))
            }
        }

        return await self.probeGateway(
            connection: GatewayConnection.shared,
            timeoutMs: self.gatewayProbeTimeoutMs)
    }

    static func probeGateway(
        connection: GatewayConnection,
        timeoutMs: Double) async -> RemoteGatewayProbeResult
    {
        do {
            let authSource = try await AsyncTimeout.withTimeout(
                seconds: timeoutMs / 1000,
                onTimeout: { RemoteGatewayProbeTimeout(timeoutMs: timeoutMs) },
                operation: {
                    _ = try await connection.request(
                        method: GatewayConnection.Method.health.rawValue,
                        params: nil,
                        timeoutMs: 0,
                        retryTransportFailures: false,
                        reportDeferredIdentityRejection: true)
                    return await connection.authSource()
                })
            return .ready(RemoteGatewayProbeSuccess(authSource: authSource))
        } catch {
            if let issue = GatewayCompatibilityIssue(error: error) {
                return .failed(issue.message)
            }
            if let authIssue = RemoteGatewayAuthIssue(error: error) {
                return .authIssue(authIssue)
            }
            return .failed(error.localizedDescription)
        }
    }

    static func sshCheckCommand(
        target: String,
        identity: String,
        hostKeyPolicy: CommandResolver.SSHHostKeyPolicy) -> [String]?
    {
        guard let parsed = CommandResolver.parseSSHTarget(target) else { return nil }
        let options = [
            "-o", "BatchMode=yes",
            "-o", "ConnectTimeout=5",
        ] + hostKeyPolicy.commandOptions
        let args = CommandResolver.sshArguments(
            target: parsed,
            identity: identity,
            options: options,
            remoteCommand: ["echo", "ok"])
        return ["/usr/bin/ssh"] + args
    }

    private static func formatSSHFailure(_ response: Response, target: String) -> String {
        let payload = response.payload.flatMap { String(data: $0, encoding: .utf8) }
        let trimmed = payload?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(whereSeparator: \.isNewline)
            .joined(separator: " ")
        if let trimmed,
           trimmed.localizedCaseInsensitiveContains("host key verification failed")
        {
            let host = CommandResolver.parseSSHTarget(target)?.host ?? target
            return "SSH check failed: Host key verification failed. "
                + "Remove the old key with ssh-keygen -R \(host) and try again."
        }
        if let trimmed, !trimmed.isEmpty {
            if let message = response.message, message.hasPrefix("exit ") {
                return "SSH check failed: \(trimmed) (\(message))"
            }
            return "SSH check failed: \(trimmed)"
        }
        if let message = response.message {
            return "SSH check failed (\(message))"
        }
        return "SSH check failed"
    }
}
