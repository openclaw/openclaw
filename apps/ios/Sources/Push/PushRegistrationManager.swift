import CryptoKit
import Foundation
import OpenClawProtocol

struct PushRegistrationReceipt {
    let agentFinished: Bool?

    static let revokeOnlyPayload = #"{"revokeOnly":true,"agentFinished":false}"#

    static func revocation(_ result: NodeEventResult?) -> Self? {
        guard result?.reason == "revoked" else { return nil }
        return Self(result: result, supportsPreference: true, agentFinished: false)
    }

    func covers(agentFinished: Bool) -> Bool {
        self.agentFinished == nil || self.agentFinished == agentFinished
    }

    init?(result: NodeEventResult?, supportsPreference: Bool, agentFinished: Bool) {
        guard let result else {
            guard !supportsPreference else { return nil }
            self.agentFinished = nil
            return
        }
        guard result.ok, result.handled, result.event == "push.apns.register" else { return nil }
        self.agentFinished = supportsPreference ? agentFinished : nil
    }
}

private struct DirectGatewayPushRegistrationPayload: Encodable {
    var transport: String = PushTransportMode.direct.rawValue
    var token: String
    var topic: String
    var environment: String
    var agentFinished: Bool
}

private struct RelayGatewayPushRegistrationPayload: Encodable {
    var transport: String = PushTransportMode.relay.rawValue
    var relayHandle: String
    var sendGrant: String
    var gatewayDeviceId: String
    var installationId: String
    var topic: String
    var environment: String
    var agentFinished: Bool
    var distribution: String
    var relayOrigin: String
    var tokenDebugSuffix: String?
}

struct PushRelayGatewayIdentity: Codable {
    var deviceId: String
    var publicKey: String
}

actor PushRegistrationManager {
    private let buildConfig: PushBuildConfig
    private let relayClient: PushRelayClient?

    var usesRelayTransport: Bool {
        self.buildConfig.transport == .relay
    }

    init(buildConfig: PushBuildConfig = .current) {
        self.buildConfig = buildConfig
        self.relayClient = buildConfig.relayBaseURL.map { PushRelayClient(baseURL: $0) }
    }

    func makeGatewayRegistrationPayload(
        apnsTokenHex: String,
        topic: String,
        gatewayIdentity: PushRelayGatewayIdentity?,
        agentFinished: Bool)
    async throws -> String {
        switch self.buildConfig.transport {
        case .direct:
            return try Self.encodePayload(
                DirectGatewayPushRegistrationPayload(
                    token: apnsTokenHex,
                    topic: topic,
                    environment: self.buildConfig.apnsEnvironment.rawValue,
                    agentFinished: agentFinished))
        case .relay:
            guard let gatewayIdentity else {
                throw PushRelayError.relayMisconfigured("Missing gateway identity for relay registration")
            }
            return try await self.makeRelayPayload(
                apnsTokenHex: apnsTokenHex,
                topic: topic,
                gatewayIdentity: gatewayIdentity,
                agentFinished: agentFinished)
        }
    }

    private func makeRelayPayload(
        apnsTokenHex: String,
        topic: String,
        gatewayIdentity: PushRelayGatewayIdentity,
        agentFinished: Bool)
    async throws -> String {
        guard let relayClient = self.relayClient else {
            throw PushRelayError.relayBaseURLMissing
        }
        guard let bundleId = Bundle.main.bundleIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines),
              !bundleId.isEmpty
        else {
            throw PushRelayError.relayMisconfigured("Missing bundle identifier for relay registration")
        }
        guard let installationId = GatewaySettingsStore.loadStableInstanceID() else {
            throw PushRelayError.relayMisconfigured("Missing stable installation ID for relay registration")
        }

        let tokenHashHex = Self.sha256Hex(apnsTokenHex)
        let relayOrigin = relayClient.normalizedBaseURLString
        let registrationState: PushRelayRegistrationStore.RegistrationState
        if let stored = PushRelayRegistrationStore.loadRegistrationState(),
           stored.installationId == installationId,
           stored.gatewayDeviceId == gatewayIdentity.deviceId,
           stored.relayOrigin == relayOrigin,
           stored.apnsEnvironment == self.buildConfig.apnsEnvironment.rawValue,
           stored.relayProfile == self.buildConfig.relayProfile.rawValue,
           stored.proofPolicy == self.buildConfig.proofPolicy.rawValue,
           stored.lastAPNsTokenHashHex == tokenHashHex,
           !Self.isExpired(stored.relayHandleExpiresAtMs)
        {
            registrationState = stored
        } else {
            let response = try await relayClient.register(PushRelayRegistrationInput(
                installationId: installationId,
                bundleId: bundleId,
                appVersion: DeviceInfoHelper.appVersion(),
                environment: self.buildConfig.apnsEnvironment,
                relayProfile: self.buildConfig.relayProfile,
                proofPolicy: self.buildConfig.proofPolicy,
                distribution: self.buildConfig.distribution,
                apnsTokenHex: apnsTokenHex,
                gatewayIdentity: gatewayIdentity))
            registrationState = PushRelayRegistrationStore.RegistrationState(
                relayHandle: response.relayHandle,
                sendGrant: response.sendGrant,
                relayOrigin: relayOrigin,
                gatewayDeviceId: gatewayIdentity.deviceId,
                relayHandleExpiresAtMs: response.expiresAtMs,
                tokenDebugSuffix: Self.normalizeTokenSuffix(response.tokenSuffix),
                lastAPNsTokenHashHex: tokenHashHex,
                installationId: installationId,
                lastTransport: self.buildConfig.transport.rawValue,
                apnsEnvironment: self.buildConfig.apnsEnvironment.rawValue,
                relayProfile: self.buildConfig.relayProfile.rawValue,
                proofPolicy: self.buildConfig.proofPolicy.rawValue)
            _ = PushRelayRegistrationStore.saveRegistrationState(registrationState)
        }
        return try Self.encodePayload(
            RelayGatewayPushRegistrationPayload(
                relayHandle: registrationState.relayHandle,
                sendGrant: registrationState.sendGrant,
                gatewayDeviceId: gatewayIdentity.deviceId,
                installationId: installationId,
                topic: topic,
                environment: self.buildConfig.apnsEnvironment.rawValue,
                agentFinished: agentFinished,
                distribution: self.buildConfig.distribution.rawValue,
                relayOrigin: relayOrigin,
                tokenDebugSuffix: registrationState.tokenDebugSuffix))
    }

    private static func isExpired(_ expiresAtMs: Int64?) -> Bool {
        guard let expiresAtMs else { return true }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        // Refresh shortly before expiry so reconnect-path republishes a live handle.
        return expiresAtMs <= nowMs + 60000
    }

    private static func sha256Hex(_ value: String) -> String {
        let digest = SHA256.hash(data: Data(value.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    private static func normalizeTokenSuffix(_ value: String?) -> String? {
        guard let value else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return trimmed.isEmpty ? nil : trimmed
    }

    private static func encodePayload(_ payload: some Encodable) throws -> String {
        let data = try JSONEncoder().encode(payload)
        guard let json = String(data: data, encoding: .utf8) else {
            throw PushRelayError.relayMisconfigured("Failed to encode push registration payload as UTF-8")
        }
        return json
    }
}
