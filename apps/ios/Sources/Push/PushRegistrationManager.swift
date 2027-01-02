import CryptoKit
import Foundation
import OpenClawProtocol

enum AppleRegistrationFailure: Error {
    case unavailable
    case temporary

    init(_ error: NSError) {
        self = error.domain == NSCocoaErrorDomain && error.code == 3000 ? .unavailable : .temporary
    }
}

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

@MainActor
enum RelayRegistrationPublication {
    static func publish(
        _ payload: String,
        usesRelay: Bool,
        submit: @MainActor (String) async throws -> NodeEventResult?,
        renew: @MainActor (String) async throws -> String,
        onStale: @MainActor () -> Void) async throws -> NodeEventResult?
    {
        func rejection(_ result: NodeEventResult?) -> String? {
            guard usesRelay, let result, result.ok, !result.handled, result.event == "push.apns.register"
            else { return nil }
            return result.reason
        }
        let initial = try await submit(payload)
        switch rejection(initial) {
        case "relay_renew_once":
            onStale()
            let replacement = try await renew(payload)
            let final = try await submit(replacement)
            guard let final, final.ok, final.handled, final.event == "push.apns.register",
                  final.reason == "registered"
            else { throw self.staleRegistration() }
            return final
        case "relay_registration_stale":
            onStale()
            throw self.staleRegistration()
        default:
            return initial
        }
    }

    nonisolated static func staleRegistration() -> PushRelayError {
        .invalidResponse(
            "Relay enrollment is still rejected. Check notification permission and run a push test " +
                "after the device registers a new enrollment.")
    }
}

private struct DirectGatewayPushRegistrationPayload: Encodable {
    var transport: String = PushTransportMode.direct.rawValue
    var token: String
    var topic: String
    var environment: String
    var agentFinished: Bool
}

private struct RelayGatewayPushRegistrationPayload: Codable {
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

struct RelayEnrollmentAttempt {
    typealias State = PushRelayRegistrationStore.RegistrationState

    let snapshot: State?
    let cached: State?
    private let rejectedHandle: String?

    init(
        snapshot: State?,
        replacing payload: String?,
        gatewayID: String,
        installationID: String,
        topic: String,
        tokenHash: String,
        relayOrigin: String,
        build: PushBuildConfig) throws
    {
        self.snapshot = snapshot
        let scoped = snapshot.flatMap { stored -> State? in
            guard stored.installationId == installationID, stored.gatewayDeviceId == gatewayID,
                  stored.lastAPNsTokenHashHex == tokenHash, stored.relayOrigin == relayOrigin,
                  stored.apnsEnvironment == build.apnsEnvironment.rawValue,
                  stored.relayProfile == build.relayProfile.rawValue, stored.proofPolicy == build.proofPolicy.rawValue
            else { return nil }
            return stored
        }
        if let payload {
            let rejected = try JSONDecoder().decode(RelayGatewayPushRegistrationPayload.self, from: Data(payload.utf8))
            guard let scoped, rejected.transport == "relay", rejected.topic == topic,
                  rejected.installationId == installationID, rejected.gatewayDeviceId == gatewayID,
                  rejected.relayOrigin == relayOrigin, rejected.environment == scoped.apnsEnvironment,
                  rejected.relayHandle == scoped.relayHandle, rejected.sendGrant == scoped.sendGrant
            else { throw CancellationError() }
            self.rejectedHandle = rejected.relayHandle.trimmingCharacters(in: .whitespacesAndNewlines)
            self.cached = nil
        } else {
            self.rejectedHandle = nil
            self.cached = scoped.flatMap { PushRegistrationManager.isExpired($0.relayHandleExpiresAtMs) ? nil : $0 }
        }
    }

    func validate(_ response: PushRelayRegisterResponse, current: State?) throws {
        guard current == self.snapshot else { throw CancellationError() }
        guard let rejectedHandle else { return }
        let handle = response.relayHandle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !handle.isEmpty, handle != rejectedHandle,
              !PushRegistrationManager.isExpired(response.expiresAtMs),
              !response.sendGrant.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { throw RelayRegistrationPublication.staleRegistration() }
    }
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
        agentFinished: Bool,
        replacing rejectedPayload: String? = nil,
        isCurrent: @MainActor @Sendable () async -> Bool = { true })
        async throws -> String
    {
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
                agentFinished: agentFinished,
                rejectedPayload: rejectedPayload,
                isCurrent: isCurrent)
        }
    }

    private func makeRelayPayload(
        apnsTokenHex: String,
        topic: String,
        gatewayIdentity: PushRelayGatewayIdentity,
        agentFinished: Bool,
        rejectedPayload: String?,
        isCurrent: @MainActor @Sendable () async -> Bool)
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
        let attempt = try RelayEnrollmentAttempt(
            snapshot: PushRelayRegistrationStore.loadRegistrationState(),
            replacing: rejectedPayload,
            gatewayID: gatewayIdentity.deviceId,
            installationID: installationId,
            topic: topic,
            tokenHash: tokenHashHex,
            relayOrigin: relayOrigin,
            build: self.buildConfig)
        if let stored = attempt.cached {
            registrationState = stored
        } else {
            guard await isCurrent() else { throw CancellationError() }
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
            guard await isCurrent() else { throw CancellationError() }
            try attempt.validate(response, current: PushRelayRegistrationStore.loadRegistrationState())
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
            let saved = PushRelayRegistrationStore.saveRegistrationState(registrationState)
            if rejectedPayload != nil, !saved {
                throw PushRelayError
                    .invalidResponse("Could not save the renewed relay enrollment. Check device Keychain access.")
            }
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

    fileprivate static func isExpired(_ expiresAtMs: Int64?) -> Bool {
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
