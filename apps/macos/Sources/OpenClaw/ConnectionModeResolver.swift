import CryptoKit
import Foundation

enum EffectiveConnectionModeSource: Equatable {
    case configMode
    case configRemoteURL
    case userDefaults
    case onboarding
    case deferredPrimary
}

struct EffectiveConnectionMode: Equatable {
    let mode: AppState.ConnectionMode
    let source: EffectiveConnectionModeSource
}

enum ConnectionModeResolver {
    static func resolve(
        root: [String: Any],
        defaults: UserDefaults = AppDefaults.standard) -> EffectiveConnectionMode
    {
        if self.primaryGatewayIsDeferred(root: root, defaults: defaults) {
            return EffectiveConnectionMode(mode: .unconfigured, source: .deferredPrimary)
        }

        if let mode = self.configuredMode(root: root, defaults: defaults) {
            return mode
        }

        if GatewayRemoteConfig.resolveUrlString(root: root) != nil {
            return EffectiveConnectionMode(mode: .remote, source: .configRemoteURL)
        }

        if let storedModeRaw = defaults.string(forKey: connectionModeKey) {
            let storedMode = AppState.ConnectionMode(rawValue: storedModeRaw) ?? .local
            return EffectiveConnectionMode(mode: storedMode, source: .userDefaults)
        }

        let seen = defaults.bool(forKey: "openclaw.onboardingSeen")
        return EffectiveConnectionMode(mode: seen ? .local : .unconfigured, source: .onboarding)
    }

    static func fileMode(_ gateway: [String: Any]?) -> String? {
        (gateway?["mode"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    static func configuredMode(
        root: [String: Any],
        defaults: UserDefaults = AppDefaults.standard) -> EffectiveConnectionMode?
    {
        let gateway = root["gateway"] as? [String: Any]
        switch self.fileMode(gateway) {
        case "local":
            if let selected = defaults.string(forKey: remotePrimaryFingerprintKey),
               selected == self.remoteFingerprint(root)
            {
                return EffectiveConnectionMode(mode: .remote, source: .userDefaults)
            }
            if let cleared = defaults.data(forKey: remotePrimaryFingerprintKey),
               cleared == self.gatewayRoutingFingerprint(root)
            {
                return EffectiveConnectionMode(mode: .unconfigured, source: .userDefaults)
            }
            return EffectiveConnectionMode(mode: .local, source: .configMode)
        case "remote":
            return EffectiveConnectionMode(mode: .remote, source: .configMode)
        default:
            return nil
        }
    }

    static func recordPrimary(_ mode: AppState.ConnectionMode, root: [String: Any]) {
        let gateway = root["gateway"] as? [String: Any]
        let defaults = AppDefaults.standard
        guard self.fileMode(gateway) == "local", mode != .local else {
            defaults.removeObject(forKey: remotePrimaryFingerprintKey)
            return
        }
        if mode == .remote {
            defaults.set(self.remoteFingerprint(root), forKey: remotePrimaryFingerprintKey)
        } else {
            defaults.set(self.gatewayRoutingFingerprint(root), forKey: remotePrimaryFingerprintKey)
        }
    }

    private static func remoteFingerprint(_ root: [String: Any]) -> String? {
        let gateway = root["gateway"] as? [String: Any]
        guard let remote = gateway?["remote"] as? [String: Any] else { return nil }
        return GatewayDiscoveryPreferences.routeBinding(
            connectionMode: .remote,
            remoteTransport: GatewayRemoteConfig.resolveTransport(root: root),
            remoteURL: GatewayRemoteConfig.resolveUrlString(root: root) ?? "",
            remoteTarget: remote["sshTarget"] as? String ?? "",
            root: root)
    }

    /// "Set up later" is recorded in the app's own defaults, never in `openclaw.json`: the file's
    /// `gateway.mode` belongs to whichever Gateway runs from it, and the Gateway refuses to start
    /// without it. The record carries the `gateway` section's fingerprint, so an edit by any other
    /// writer (CLI onboarding, `config set gateway.mode`) retires the deferral and the file wins again.
    static func primaryGatewayIsDeferred(
        root: [String: Any],
        defaults: UserDefaults = AppDefaults.standard) -> Bool
    {
        guard let deferred = defaults.data(forKey: primaryGatewayDeferredFingerprintKey) else { return false }
        return deferred == self.gatewayRoutingFingerprint(root)
    }

    /// SHA-256 of the canonical `gateway` section. A digest, never the JSON: the section carries
    /// Gateway credentials and the deferral record lands in the app's defaults.
    static func gatewayRoutingFingerprint(_ root: [String: Any]) -> Data? {
        let comparable: [String: Any] = ["gateway": root["gateway"] ?? [:]]
        guard JSONSerialization.isValidJSONObject(comparable),
              let json = try? JSONSerialization.data(withJSONObject: comparable, options: [.sortedKeys])
        else { return nil }
        return Data(SHA256.hash(data: json))
    }
}
