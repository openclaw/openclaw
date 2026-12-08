import Foundation
import OpenClawKit
import os
import Security
import Testing
@testable import OpenClaw

private struct KeychainEntry: Hashable {
    let service: String
    let account: String
}

private let gatewayService = GatewaySettingsStore._testGatewayService
private let nodeService = "ai.openclawfoundation.app.node"
private let instanceIdEntry = KeychainEntry(service: nodeService, account: "instanceId")
private let preferredGatewayEntry = KeychainEntry(service: gatewayService, account: "preferredStableID")
private let lastGatewayEntry = KeychainEntry(service: gatewayService, account: "lastDiscoveredStableID")
private let bootstrapDefaultsKeys = [
    "node.instanceId",
    "gateway.preferredStableID",
    "gateway.lastDiscoveredStableID",
]
private let bootstrapKeychainEntries = [instanceIdEntry, preferredGatewayEntry, lastGatewayEntry]
private let lastGatewayKeychainEntry = KeychainEntry(service: gatewayService, account: "lastConnection")
private let gatewayRegistryKeychainEntry = KeychainEntry(service: gatewayService, account: "gateway-registry")

private func snapshotDefaults(_ keys: [String]) -> [String: Any?] {
    let defaults = UserDefaults.standard
    var snapshot: [String: Any?] = [:]
    for key in keys {
        snapshot[key] = defaults.object(forKey: key)
    }
    return snapshot
}

private func applyDefaults(_ values: [String: Any?]) {
    let defaults = UserDefaults.standard
    for (key, value) in values {
        if let value {
            defaults.set(value, forKey: key)
        } else {
            defaults.removeObject(forKey: key)
        }
    }
}

private func restoreDefaults(_ snapshot: [String: Any?]) {
    applyDefaults(snapshot)
}

private func snapshotKeychain(_ entries: [KeychainEntry]) -> [KeychainEntry: String?] {
    var snapshot: [KeychainEntry: String?] = [:]
    for entry in entries {
        snapshot[entry] = GenericPasswordKeychainStore.loadString(service: entry.service, account: entry.account)
    }
    return snapshot
}

private func applyKeychain(_ values: [KeychainEntry: String?]) {
    for (entry, value) in values {
        if let value {
            _ = GenericPasswordKeychainStore.saveString(value, service: entry.service, account: entry.account)
        } else {
            _ = GenericPasswordKeychainStore.delete(service: entry.service, account: entry.account)
        }
    }
}

private func restoreKeychain(_ snapshot: [KeychainEntry: String?]) {
    applyKeychain(snapshot)
}

@MainActor
private func withBootstrapSnapshots(_ body: () -> Void) async {
    await GatewayPersistenceTestGate.shared.acquire()
    let defaultsSnapshot = snapshotDefaults(bootstrapDefaultsKeys)
    let keychainSnapshot = snapshotKeychain(
        bootstrapKeychainEntries + [lastGatewayKeychainEntry, gatewayRegistryKeychainEntry])
    GatewaySettingsStore.clearGatewayRegistry()
    defer {
        GatewaySettingsStore.clearGatewayRegistry()
        restoreDefaults(defaultsSnapshot)
        restoreKeychain(keychainSnapshot)
        GatewayPersistenceTestGate.shared.release()
    }
    body()
}

@MainActor
private func withLastGatewaySnapshot(_ body: () -> Void) async {
    await GatewayPersistenceTestGate.shared.acquire()
    let keychainSnapshot = snapshotKeychain([lastGatewayKeychainEntry, gatewayRegistryKeychainEntry])
    GatewaySettingsStore.clearGatewayRegistry()
    defer {
        GatewaySettingsStore.clearGatewayRegistry()
        restoreKeychain(keychainSnapshot)
        GatewayPersistenceTestGate.shared.release()
    }
    body()
}

@Suite(.serialized) struct GatewaySettingsStoreTests {
    @Test func `opaque identifier validation preserves protocol-valid edge bytes`() {
        #expect(ExecApprovalIdentifier.exact("") == nil)
        #expect(ExecApprovalIdentifier.key(".") == nil)
        #expect(ExecApprovalIdentifier.key("..") == nil)
        #expect(ExecApprovalIdentifier.exact(".") == nil)
        #expect(ExecApprovalIdentifier.exact(" approval ") == " approval ")
        #expect(ExecApprovalIdentifier.exact("\u{001C}approval") == "\u{001C}approval")
        #expect(ExecApprovalIdentifier.exact("\u{0085}approval") == "\u{0085}approval")
        #expect(GatewayStableIdentifier.exact(" gateway ") == " gateway ")
        #expect(GatewayStableIdentifier.exact("\u{0085}gateway") == "\u{0085}gateway")
    }

    @Test func `exact opaque identifier keys stay byte exact and dot safe`() throws {
        let composedID = "approval-\u{00E9}"
        let decomposedID = "approval-e\u{0301}"
        let composedKey = ExactOpaqueIdentifierKey(composedID)
        let decomposedKey = ExactOpaqueIdentifierKey(decomposedID)
        #expect(composedID == decomposedID)
        #expect(composedKey != decomposedKey)

        var pending = [composedKey: composedID, decomposedKey: decomposedID]
        pending.removeValue(forKey: composedKey)
        let remainingID = try #require(pending[decomposedKey])
        #expect(Array(remainingID.utf8) == Array(decomposedID.utf8))

        let left = ExactOpaqueIdentifierKey("a.b").notificationComponent + "."
            + ExactOpaqueIdentifierKey("c").notificationComponent
        let right = ExactOpaqueIdentifierKey("a").notificationComponent + "."
            + ExactOpaqueIdentifierKey("b.c").notificationComponent
        #expect(left != right)
    }

    @Test func `custom headers migrate legacy and prefer canonical`() throws {
        let service = "\(gatewayService).header-migration-test.\(UUID().uuidString)"
        defer { GatewaySettingsStore.clearGatewayCustomHeaders(service: service) }
        let owner = "fixture-gateway"
        let legacyAccount = "customHeaders.\(owner)"
        let component = try #require(GatewayStableIdentifier.storageComponent(owner))
        let canonicalAccount = "customHeaders.v2.\(component)"
        let original = #"{"X-Fixture":"original"}"#
        try #require(GenericPasswordKeychainStore.saveString(original, service: service, account: legacyAccount))

        let migrated = GatewaySettingsStore.loadGatewayCustomHeaders(gatewayStableID: owner, service: service)
        #expect(migrated == ["X-Fixture": "original"])
        #expect(GenericPasswordKeychainStore.loadString(service: service, account: canonicalAccount) == original)
        #expect(GenericPasswordKeychainStore.loadString(service: service, account: legacyAccount) == nil)

        let stale = #"{"X-Fixture":"stale"}"#
        try #require(GenericPasswordKeychainStore.saveString(stale, service: service, account: legacyAccount))
        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(gatewayStableID: owner, service: service) == migrated)
        #expect(GenericPasswordKeychainStore.loadString(service: service, account: legacyAccount) == stale)
    }

    @Test func `custom headers round trip per gateway`() {
        let service = "\(gatewayService).custom-headers-test.\(UUID().uuidString)"
        let gatewayID = "manual|headers.example.com|443|\(UUID().uuidString)"
        let otherGatewayID = "manual|other.example.com|443|\(UUID().uuidString)"
        defer { GatewaySettingsStore.clearGatewayCustomHeaders(service: service) }

        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(gatewayStableID: gatewayID, service: service).isEmpty)
        #expect(GatewaySettingsStore.saveGatewayCustomHeaders(
            ["CF-Access-Client-Id": "client-id", "CF-Access-Client-Secret": "client-secret"],
            gatewayStableID: gatewayID,
            service: service))
        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(gatewayStableID: gatewayID, service: service) == [
            "CF-Access-Client-Id": "client-id",
            "CF-Access-Client-Secret": "client-secret",
        ])
        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(
            gatewayStableID: otherGatewayID,
            service: service).isEmpty)
        #expect(GatewaySettingsStore.saveGatewayCustomHeaders(
            ["X-Other": "other-value"],
            gatewayStableID: otherGatewayID,
            service: service))

        #expect(GatewaySettingsStore.saveGatewayCustomHeaders(
            [:],
            gatewayStableID: gatewayID,
            service: service))
        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(
            gatewayStableID: gatewayID,
            service: service).isEmpty)
        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(
            gatewayStableID: otherGatewayID,
            service: service) == ["X-Other": "other-value"])
    }

    @Test func `custom headers keep canonically equivalent owners isolated`() {
        let service = "\(gatewayService).custom-headers-exact-test.\(UUID().uuidString)"
        let composedOwner = "gateway-\u{00E9}"
        let decomposedOwner = "gateway-e\u{0301}"
        let nextLineOwner = "\u{0085}gateway"
        defer { GatewaySettingsStore.clearGatewayCustomHeaders(service: service) }

        #expect(GatewaySettingsStore.saveGatewayCustomHeaders(
            ["X-Owner": "composed"],
            gatewayStableID: composedOwner,
            service: service))
        #expect(GatewaySettingsStore.saveGatewayCustomHeaders(
            ["X-Owner": "decomposed"],
            gatewayStableID: decomposedOwner,
            service: service))
        #expect(GatewaySettingsStore.saveGatewayCustomHeaders(
            ["X-Owner": "next-line"],
            gatewayStableID: nextLineOwner,
            service: service))

        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(
            gatewayStableID: composedOwner,
            service: service)["X-Owner"] == "composed")
        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(
            gatewayStableID: decomposedOwner,
            service: service)["X-Owner"] == "decomposed")
        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(
            gatewayStableID: nextLineOwner,
            service: service)["X-Owner"] == "next-line")
    }

    @Test func `legacy custom header account cannot alias encoded owner account`() {
        let service = "\(gatewayService).custom-headers-prefix-test.\(UUID().uuidString)"
        let exactOwner = "gateway-\(UUID().uuidString)"
        let component = Data(exactOwner.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        let collidingLegacyOwner = "v2.\(component)"
        defer { GatewaySettingsStore.clearGatewayCustomHeaders(service: service) }

        #expect(GatewaySettingsStore.saveGatewayCustomHeaders(
            ["X-Owner": "exact"],
            gatewayStableID: exactOwner,
            service: service))

        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(
            gatewayStableID: collidingLegacyOwner,
            service: service).isEmpty)
        #expect(GatewaySettingsStore.clearGatewayCustomHeaders(
            gatewayStableID: collidingLegacyOwner,
            service: service))
        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(
            gatewayStableID: exactOwner,
            service: service)["X-Owner"] == "exact")
    }

    @Test func `legacy selected agent defaults cannot alias encoded owner keys`() {
        let exactOwner = "gateway-\(UUID().uuidString)"
        let component = Data(exactOwner.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        let collidingLegacyOwner = "v2.\(component)"
        defer {
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: exactOwner, agentId: nil)
            GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: collidingLegacyOwner, agentId: nil)
        }

        GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: exactOwner, agentId: "exact-agent")

        #expect(GatewaySettingsStore.loadGatewaySelectedAgentId(stableID: collidingLegacyOwner) == nil)
        GatewaySettingsStore.saveGatewaySelectedAgentId(stableID: collidingLegacyOwner, agentId: nil)
        #expect(GatewaySettingsStore.loadGatewaySelectedAgentId(stableID: exactOwner) == "exact-agent")
    }

    @Test func `custom header storage drops reserved names`() {
        let service = "\(gatewayService).custom-headers-test.\(UUID().uuidString)"
        let gatewayID = "manual|reserved.example.com|443|\(UUID().uuidString)"
        defer { GatewaySettingsStore.clearGatewayCustomHeaders(service: service) }

        #expect(GatewaySettingsStore.saveGatewayCustomHeaders(
            ["Host": "smuggled.example", "X-Allowed": "yes"],
            gatewayStableID: gatewayID,
            service: service))
        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(gatewayStableID: gatewayID, service: service)
            == ["X-Allowed": "yes"])
    }

    @Test func `custom header reset clears every gateway but preserves unrelated credentials`() {
        let service = "\(gatewayService).custom-headers-test.\(UUID().uuidString)"
        let firstGatewayID = "manual|first-reset.example.com|443|\(UUID().uuidString)"
        let secondGatewayID = "manual|second-reset.example.com|443|\(UUID().uuidString)"
        let unrelatedAccount = "unrelated-reset-secret.\(UUID().uuidString)"
        defer { _ = GenericPasswordKeychainStore.delete(service: gatewayService, account: unrelatedAccount) }

        #expect(GatewaySettingsStore.saveGatewayCustomHeaders(
            ["X-Proxy-Token": "first"],
            gatewayStableID: firstGatewayID,
            service: service))
        #expect(GatewaySettingsStore.saveGatewayCustomHeaders(
            ["X-Proxy-Token": "second"],
            gatewayStableID: secondGatewayID,
            service: service))
        #expect(GenericPasswordKeychainStore.saveString("keep", service: gatewayService, account: unrelatedAccount))

        #expect(GatewaySettingsStore.clearGatewayCustomHeaders(service: service))

        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(
            gatewayStableID: firstGatewayID,
            service: service).isEmpty)
        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(
            gatewayStableID: secondGatewayID,
            service: service).isEmpty)
        #expect(GenericPasswordKeychainStore.loadString(service: gatewayService, account: unrelatedAccount) == "keep")
    }

    @Test func `custom header forget clears only one gateway`() {
        let service = "\(gatewayService).custom-headers-test.\(UUID().uuidString)"
        let forgottenGatewayID = "manual|forgotten.example.com|443|\(UUID().uuidString)"
        let keptGatewayID = "manual|kept.example.com|443|\(UUID().uuidString)"
        defer { GatewaySettingsStore.clearGatewayCustomHeaders(service: service) }

        for gatewayID in [forgottenGatewayID, keptGatewayID] {
            #expect(GatewaySettingsStore.saveGatewayCustomHeaders(
                ["X-Proxy-Token": gatewayID],
                gatewayStableID: gatewayID,
                service: service))
        }

        #expect(GatewaySettingsStore.clearGatewayCustomHeaders(
            gatewayStableID: forgottenGatewayID,
            service: service))
        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(
            gatewayStableID: forgottenGatewayID,
            service: service).isEmpty)
        #expect(GatewaySettingsStore.loadGatewayCustomHeaders(
            gatewayStableID: keptGatewayID,
            service: service) == ["X-Proxy-Token": keptGatewayID])
    }

    @Test func `credentials stay bound to their gateway`() {
        let instanceID = "credential-owner-\(UUID().uuidString)"
        defer { GatewaySettingsStore.deleteAllGatewayCredentials(instanceId: instanceID) }
        let firstGatewayID = "manual|first.example.com|443"
        let secondGatewayID = "manual|second.example.com|443"

        GatewaySettingsStore.saveGatewayCredentials(
            token: "first-token",
            bootstrapToken: nil,
            password: "first-password",
            gatewayStableID: firstGatewayID,
            suppressStoredDeviceAuth: true,
            instanceId: instanceID)

        let first = GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: firstGatewayID)
        #expect(first.token == "first-token")
        #expect(first.password == "first-password")
        #expect(first.suppressStoredDeviceAuth)
        #expect(GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: secondGatewayID) == .empty)

        GatewaySettingsStore.discardUnscopedGatewayCredentials(instanceId: instanceID)
        #expect(GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: secondGatewayID) == .empty)
    }

    @Test func `credentials preserve exact unicode gateway owners`() {
        let instanceID = "credential-exact-owner-\(UUID().uuidString)"
        let composedOwner = "gateway-\u{00E9}"
        let decomposedOwner = "gateway-e\u{0301}"
        let nextLineOwner = "\u{0085}gateway"
        defer { GatewaySettingsStore.deleteAllGatewayCredentials(instanceId: instanceID) }

        for (owner, token) in [
            (composedOwner, "composed-token"),
            (decomposedOwner, "decomposed-token"),
            (nextLineOwner, "next-line-token"),
        ] {
            #expect(GatewaySettingsStore.saveGatewayCredentials(
                token: token,
                bootstrapToken: nil,
                password: nil,
                gatewayStableID: owner,
                suppressStoredDeviceAuth: false,
                instanceId: instanceID))
        }

        #expect(GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: composedOwner).token == "composed-token")
        #expect(GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: decomposedOwner).token == "decomposed-token")
        #expect(GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: nextLineOwner).token == "next-line-token")

        GatewaySettingsStore.deleteGatewayCredentials(instanceId: instanceID, stableID: decomposedOwner)
        #expect(GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: composedOwner).token == "composed-token")
        #expect(GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: decomposedOwner) == .empty)
    }

    @Test func `shared tls certificate does not alias distinct routes`() {
        let instanceID = "tls-owner-\(UUID().uuidString)"
        let discoveredID = "bonjour|_openclaw._tcp|local|gateway-\(UUID().uuidString)"
        let manualID = "manual|gateway-\(UUID().uuidString).local|443"
        let fingerprint = "AA:BB:CC:DD"
        defer {
            GatewaySettingsStore.deleteAllGatewayCredentials(instanceId: instanceID)
            GatewayTLSStore.clearFingerprint(stableID: discoveredID)
            GatewayTLSStore.clearFingerprint(stableID: manualID)
        }

        GatewaySettingsStore.saveGatewayCredentials(
            token: "shared-token",
            bootstrapToken: nil,
            password: "shared-password",
            gatewayStableID: discoveredID,
            suppressStoredDeviceAuth: false,
            instanceId: instanceID)
        GatewayTLSStore.saveFingerprint(fingerprint, stableID: discoveredID)
        GatewayTLSStore.saveFingerprint(fingerprint, stableID: manualID)

        let manualCredentials = GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: manualID)
        #expect(manualCredentials == .empty)
        #expect(GatewaySettingsStore.authenticationOwnerID(routeStableID: discoveredID) == discoveredID)
        #expect(GatewaySettingsStore.authenticationOwnerID(routeStableID: manualID) == manualID)
        #expect(GatewaySettingsStore.loadGatewayCredentialMetadata(
            instanceId: instanceID,
            gatewayStableID: discoveredID)?.gatewayStableID == discoveredID)
    }

    @Test func `ambiguous legacy credentials are discarded`() {
        let instanceID = "legacy-credential-owner-\(UUID().uuidString)"
        defer { GatewaySettingsStore.deleteAllGatewayCredentials(instanceId: instanceID) }
        let firstGatewayID = "manual|first.example.com|443"
        let secondGatewayID = "manual|second.example.com|443"
        #expect(GenericPasswordKeychainStore.saveString(
            "legacy-token",
            service: gatewayService,
            account: "gateway-token.\(instanceID)"))

        GatewaySettingsStore.discardUnscopedGatewayCredentials(instanceId: instanceID)

        #expect(GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: firstGatewayID) == .empty)
        #expect(GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: secondGatewayID) == .empty)
        #expect(GenericPasswordKeychainStore.loadString(
            service: gatewayService,
            account: "gateway-token.\(instanceID)") == nil)
        #expect(GenericPasswordKeychainStore.loadString(
            service: gatewayService,
            account: "gateway-credentials.\(instanceID)") == nil)
    }

    @Test func `proven relay migration does not overwrite a canonical credential bundle`() {
        let instanceID = "relay-migration-owner-\(UUID().uuidString)"
        defer { GatewaySettingsStore.deleteAllGatewayCredentials(instanceId: instanceID) }
        let gatewayID = "manual|gateway.example.com|443"
        GatewaySettingsStore.saveGatewayCredentials(
            token: "current-token",
            bootstrapToken: "current-bootstrap",
            password: "current-password",
            gatewayStableID: gatewayID,
            suppressStoredDeviceAuth: true,
            instanceId: instanceID)
        #expect(GenericPasswordKeychainStore.saveString(
            "obsolete-token",
            service: gatewayService,
            account: "gateway-token.\(instanceID)"))

        #expect(GatewaySettingsStore.migrateProvenRelayCredentials(
            instanceId: instanceID,
            gatewayStableID: gatewayID,
            token: "stale-relay-token",
            password: "stale-relay-password"))
        let credentials = GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: gatewayID)
        #expect(credentials.token == "current-token")
        #expect(credentials.bootstrapToken == "current-bootstrap")
        #expect(credentials.password == "current-password")
        #expect(credentials.suppressStoredDeviceAuth)
        #expect(GenericPasswordKeychainStore.loadString(
            service: gatewayService,
            account: "gateway-token.\(instanceID)") == nil)
    }

    @Test func `proven relay credentials are not reimported after legacy cleanup`() {
        let instanceID = "completed-relay-migration-\(UUID().uuidString)"
        defer { GatewaySettingsStore.deleteAllGatewayCredentials(instanceId: instanceID) }
        let gatewayID = "manual|gateway.example.com|443"

        #expect(GatewaySettingsStore.migrateProvenRelayCredentials(
            instanceId: instanceID,
            gatewayStableID: gatewayID,
            token: "stale-relay-token",
            password: "stale-relay-password"))
        #expect(GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: gatewayID) == .empty)
    }

    @Test func `credentialless setup suppresses stored auth until handoff completes`() throws {
        let instanceID = "credentialless-owner-\(UUID().uuidString)"
        defer { GatewaySettingsStore.deleteAllGatewayCredentials(instanceId: instanceID) }
        let gatewayID = "manual|gateway.example.com|443"

        GatewaySettingsStore.saveGatewayCredentials(
            token: nil,
            bootstrapToken: nil,
            password: nil,
            gatewayStableID: gatewayID,
            suppressStoredDeviceAuth: true,
            instanceId: instanceID)

        let pending = GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: gatewayID)
        #expect(!pending.hasCredentials)
        #expect(pending.suppressStoredDeviceAuth)

        try GatewaySettingsStore.completeGatewayCredentialHandoff(
            instanceId: instanceID,
            gatewayStableID: gatewayID)
        #expect(GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: gatewayID) == .empty)
        #expect(GatewaySettingsStore.loadGatewayCredentialMetadata(
            instanceId: instanceID,
            gatewayStableID: gatewayID) == nil)
    }

    @Test func `bootstrap handoff clears bootstrap while enabling stored auth`() throws {
        let instanceID = "bootstrap-handoff-\(UUID().uuidString)"
        defer { GatewaySettingsStore.deleteAllGatewayCredentials(instanceId: instanceID) }
        let gatewayID = "manual|gateway.example.com|443"

        GatewaySettingsStore.saveGatewayCredentials(
            token: "shared-token",
            bootstrapToken: "one-time-bootstrap",
            password: nil,
            gatewayStableID: gatewayID,
            suppressStoredDeviceAuth: true,
            instanceId: instanceID)

        #expect(try GatewaySettingsStore.completeGatewayCredentialHandoff(
            instanceId: instanceID,
            gatewayStableID: gatewayID))
        let completed = GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: gatewayID)
        #expect(completed.token == "shared-token")
        #expect(completed.bootstrapToken == nil)
        #expect(!completed.suppressStoredDeviceAuth)
    }

    @Test func `credentialless handoff survives deferred keychain deletion after redaction`() throws {
        let instanceID = "deferred-handoff-cleanup-\(UUID().uuidString)"
        defer { GatewaySettingsStore.deleteAllGatewayCredentials(instanceId: instanceID) }
        let gatewayID = "manual|gateway.example.com|443"
        let bootstrapToken = "one-time-bootstrap"

        #expect(GatewaySettingsStore.saveGatewayCredentials(
            token: nil,
            bootstrapToken: bootstrapToken,
            password: nil,
            gatewayStableID: gatewayID,
            suppressStoredDeviceAuth: true,
            instanceId: instanceID))

        #expect(try GatewaySettingsStore.completeGatewayCredentialHandoff(
            instanceId: instanceID,
            gatewayStableID: gatewayID,
            deleteCredentialBundle: { _, _ in
                .failure(.init(operation: .delete, status: errSecInteractionNotAllowed))
            }))

        let completed = GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: gatewayID)
        #expect(completed == .empty)
        #expect(GatewaySettingsStore.loadGatewayCredentialMetadata(
            instanceId: instanceID,
            gatewayStableID: gatewayID)?.suppressStoredDeviceAuth == false)
        let storageComponent = try #require(GatewayStableIdentifier.storageComponent(gatewayID))
        let account = "gateway-credentials.\(instanceID).v2.\(storageComponent)"
        let retainedJSON = GenericPasswordKeychainStore.loadString(service: gatewayService, account: account)
        #expect(retainedJSON?.contains(bootstrapToken) == false)
    }

    @Test func `field edits preserve pending bootstrap handoff for the same gateway`() {
        let instanceID = "edited-credential-owner-\(UUID().uuidString)"
        defer { GatewaySettingsStore.deleteAllGatewayCredentials(instanceId: instanceID) }
        let gatewayID = "manual|gateway.example.com|443"

        GatewaySettingsStore.saveGatewayCredentials(
            token: nil,
            bootstrapToken: "bootstrap-token",
            password: nil,
            gatewayStableID: gatewayID,
            suppressStoredDeviceAuth: true,
            instanceId: instanceID)
        GatewaySettingsStore.updateGatewayCredentials(
            token: "edited-token",
            password: "edited-password",
            gatewayStableID: gatewayID,
            instanceId: instanceID)

        let credentials = GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: gatewayID)
        #expect(credentials.token == "edited-token")
        #expect(credentials.bootstrapToken == "bootstrap-token")
        #expect(credentials.password == "edited-password")
        #expect(credentials.suppressStoredDeviceAuth)
    }

    @Test func `field edits do not carry pending handoff to another gateway`() {
        let instanceID = "switched-credential-owner-\(UUID().uuidString)"
        defer { GatewaySettingsStore.deleteAllGatewayCredentials(instanceId: instanceID) }
        let firstGatewayID = "manual|first.example.com|443"
        let secondGatewayID = "manual|second.example.com|443"

        GatewaySettingsStore.saveGatewayCredentials(
            token: "first-token",
            bootstrapToken: "first-bootstrap-token",
            password: "first-password",
            gatewayStableID: firstGatewayID,
            suppressStoredDeviceAuth: true,
            instanceId: instanceID)
        GatewaySettingsStore.updateGatewayCredentials(
            token: "second-token",
            password: nil,
            gatewayStableID: secondGatewayID,
            instanceId: instanceID)

        let first = GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: firstGatewayID)
        #expect(first.token == "first-token")
        #expect(first.bootstrapToken == "first-bootstrap-token")
        #expect(first.password == "first-password")
        #expect(first.suppressStoredDeviceAuth)
        let second = GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: secondGatewayID)
        #expect(second.token == "second-token")
        #expect(second.bootstrapToken == nil)
        #expect(second.password == nil)
        #expect(!second.suppressStoredDeviceAuth)
    }

    @Test func `clearing ordinary credentials removes their owner metadata`() {
        let instanceID = "cleared-credential-owner-\(UUID().uuidString)"
        defer { GatewaySettingsStore.deleteAllGatewayCredentials(instanceId: instanceID) }
        let gatewayID = "manual|gateway.example.com|443"

        GatewaySettingsStore.saveGatewayCredentials(
            token: "one-time-token",
            bootstrapToken: nil,
            password: nil,
            gatewayStableID: gatewayID,
            suppressStoredDeviceAuth: false,
            instanceId: instanceID)
        GatewaySettingsStore.updateGatewayCredentials(
            token: nil,
            password: nil,
            gatewayStableID: gatewayID,
            instanceId: instanceID)

        #expect(GatewaySettingsStore.loadGatewayCredentialMetadata(
            instanceId: instanceID,
            gatewayStableID: gatewayID) == nil)
        #expect(GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: gatewayID) == .empty)
    }

    @Test @MainActor func instanceLookupRestoresIdentityWithoutMigratingGatewaySelectors() async {
        await withBootstrapSnapshots {
            applyDefaults(["node.instanceId": nil, "gateway.preferredStableID": nil])
            applyKeychain([instanceIdEntry: "restored-node", preferredGatewayEntry: "legacy-gateway"])

            #expect(GatewaySettingsStore.currentInstanceID() == "restored-node")
            #expect(UserDefaults.standard.string(forKey: "node.instanceId") == "restored-node")
            #expect(UserDefaults.standard.string(forKey: "gateway.preferredStableID") == nil)
            GatewaySettingsStore.bootstrapPersistence()
            #expect(UserDefaults.standard.string(forKey: "gateway.preferredStableID") == "legacy-gateway")
        }
    }

    @Test @MainActor func `bootstrap copies defaults to keychain when missing`() async {
        await withBootstrapSnapshots {
            applyDefaults([
                "node.instanceId": "node-test",
                "gateway.preferredStableID": "preferred-test",
                "gateway.lastDiscoveredStableID": "last-test",
            ])
            applyKeychain([
                instanceIdEntry: nil,
                preferredGatewayEntry: nil,
                lastGatewayEntry: nil,
            ])

            GatewaySettingsStore.bootstrapPersistence()

            #expect(GenericPasswordKeychainStore.loadString(service: nodeService, account: "instanceId") == "node-test")
            #expect(GenericPasswordKeychainStore
                .loadString(service: gatewayService, account: "preferredStableID") == "preferred-test")
            #expect(GenericPasswordKeychainStore
                .loadString(service: gatewayService, account: "lastDiscoveredStableID") == "last-test")
        }
    }

    @Test @MainActor func `bootstrap copies keychain to defaults when missing`() async {
        await withBootstrapSnapshots {
            applyDefaults([
                "node.instanceId": nil,
                "gateway.preferredStableID": nil,
                "gateway.lastDiscoveredStableID": nil,
            ])
            applyKeychain([
                instanceIdEntry: "node-from-keychain",
                preferredGatewayEntry: "preferred-from-keychain",
                lastGatewayEntry: "last-from-keychain",
            ])

            GatewaySettingsStore.bootstrapPersistence()

            let defaults = UserDefaults.standard
            #expect(defaults.string(forKey: "node.instanceId") == "node-from-keychain")
            #expect(defaults.string(forKey: "gateway.preferredStableID") == "preferred-from-keychain")
            #expect(defaults.string(forKey: "gateway.lastDiscoveredStableID") == "last-from-keychain")
        }
    }

    @Test @MainActor func `registry observers refresh only after successful mutations`() async {
        await withBootstrapSnapshots {
            applyKeychain([gatewayRegistryKeychainEntry: nil, lastGatewayKeychainEntry: nil])
            let notifications = OSAllocatedUnfairLock(initialState: [GatewaySettingsStore.GatewayRegistry]())
            let observer = NotificationCenter.default.addObserver(
                forName: GatewaySettingsStore.gatewayRegistryDidChange,
                object: nil,
                queue: nil)
            { _ in
                let registry = GatewaySettingsStore.loadGatewayRegistry()
                notifications.withLock { $0.append(registry) }
            }
            defer { NotificationCenter.default.removeObserver(observer) }

            #expect(GatewaySettingsStore.saveGatewayRegistry(.empty))
            #expect(notifications.withLock { $0 } == [.empty])
            #expect(GatewaySettingsStore.saveGatewayRegistry(.empty))
            _ = GatewaySettingsStore.currentInstanceID()
            #expect(notifications.withLock { $0 } == [.empty])
            #expect(!GatewaySettingsStore.setActiveGateway(stableID: "missing-gateway"))
            #expect(notifications.withLock { $0 } == [.empty])
            GatewaySettingsStore.clearGatewayRegistry()
            #expect(notifications.withLock { $0 } == [.empty, .empty])
        }
    }

    @Test @MainActor func `registry reuses successful reads until an owner mutation`() async {
        await withLastGatewaySnapshot {
            #expect(GatewaySettingsStore.loadGatewayRegistry() == .empty)
            let stored = #"""
            {"version":1,"activeStableID":"bonjour|alpha","entries":[
                {"stableID":"bonjour|alpha","kind":"discovered","name":"Alpha",
                 "useTLS":true,"personalTailscaleAuthentication":true}
            ]}
            """#
            #expect(GenericPasswordKeychainStore.saveString(
                stored, service: gatewayService, account: "gateway-registry"))
            let loaded = GatewaySettingsStore.loadGatewayRegistry()
            #expect(loaded.entries.count == 1)
            #expect(loaded.activeStableID == "bonjour|alpha")
            #expect(GenericPasswordKeychainStore.delete(service: gatewayService, account: "gateway-registry"))
            #expect(GatewaySettingsStore.loadGatewayRegistry() == loaded)
            #expect(GatewaySettingsStore.activeGatewayEntry()?.name == "Alpha")
            #expect(GatewaySettingsStore.usesPersonalTailscaleAuthentication(stableID: "bonjour|alpha"))

            var updated = loaded
            updated.entries[0].name = "Renamed"
            #expect(GatewaySettingsStore.saveGatewayRegistry(updated))
            #expect(GatewaySettingsStore.loadGatewayRegistry() == updated)
            #expect(GatewaySettingsStore.saveGatewayRegistry(updated))
            #expect(GenericPasswordKeychainStore.delete(service: gatewayService, account: "gateway-registry"))
            #expect(GatewaySettingsStore.loadGatewayRegistry() == updated)
            #expect(GatewaySettingsStore.activeGatewayEntry()?.name == "Renamed")
            #expect(GatewaySettingsStore.usesPersonalTailscaleAuthentication(stableID: "bonjour|alpha"))

            GatewaySettingsStore.clearGatewayRegistry()
            #expect(GatewaySettingsStore.loadGatewayRegistry() == .empty)
            #expect(GatewaySettingsStore.activeGatewayEntry() == nil)
        }
    }

    @Test @MainActor func `registry rejects invalid persistence without retaining cached data`() async {
        await withLastGatewaySnapshot {
            let stored = #"""
            {"version":1,"activeStableID":"bonjour|alpha","entries":[
                {"stableID":"bonjour|alpha","kind":"discovered","name":"Alpha","useTLS":true}
            ]}
            """#
            for invalid in ["{", #"{"version":3,"future":["keep-me"]}"#, #"{"entries":[]}"#] {
                #expect(GenericPasswordKeychainStore.saveString(
                    stored, service: gatewayService, account: "gateway-registry"))
                #expect(GatewaySettingsStore.loadGatewayRegistry().activeStableID == "bonjour|alpha")
                #expect(GenericPasswordKeychainStore.saveString(
                    invalid, service: gatewayService, account: "gateway-registry"))
                #expect(!GatewaySettingsStore.saveGatewayRegistry(.empty))
                #expect(GenericPasswordKeychainStore.loadString(
                    service: gatewayService, account: "gateway-registry") == invalid)
                #expect(GatewaySettingsStore.loadGatewayRegistry() == .empty)
            }
            #expect(GenericPasswordKeychainStore.saveString(
                stored, service: gatewayService, account: "gateway-registry"))
            #expect(GatewaySettingsStore.loadGatewayRegistry().activeStableID == "bonjour|alpha")
        }
    }

    @Test @MainActor func `registry CRUD round trip persists deterministic ordering`() async {
        await withLastGatewaySnapshot {
            applyKeychain([gatewayRegistryKeychainEntry: nil, lastGatewayKeychainEntry: nil])
            let gatewayB = GatewaySettingsStore.GatewayRegistryEntry(
                stableID: "manual|z.example.com|443",
                kind: .manual,
                name: "Zulu",
                host: "z.example.com",
                port: 443,
                useTLS: true,
                contextPath: "/openclaw-gateway",
                lastConnectedAtMs: nil)
            let gatewayA = GatewaySettingsStore.GatewayRegistryEntry(
                stableID: "bonjour|alpha",
                kind: .discovered,
                name: "Alpha",
                host: nil,
                port: nil,
                useTLS: true,
                lastConnectedAtMs: nil)

            #expect(GatewaySettingsStore.upsertGatewayRegistryEntry(gatewayB, activate: true))
            #expect(GatewaySettingsStore.upsertGatewayRegistryEntry(gatewayA))
            #expect(GatewaySettingsStore.markGatewayConnected(stableID: gatewayB.stableID, atMs: 1234))
            let firstJSON = GenericPasswordKeychainStore.loadString(
                service: gatewayService,
                account: "gateway-registry")
            let registry = GatewaySettingsStore.loadGatewayRegistry()
            #expect(registry.version == 1)
            #expect(registry.entries.map(\.stableID) == [gatewayA.stableID, gatewayB.stableID])
            #expect(registry.activeStableID == gatewayB.stableID)
            #expect(registry.connectedStableIDs == [gatewayB.stableID])
            #expect(registry.entries.last?.lastConnectedAtMs == 1234)
            #expect(registry.entries.last?.contextPath == "/openclaw-gateway")
            #expect(GatewaySettingsStore.upsertGatewayRegistryEntry(gatewayA))
            #expect(GenericPasswordKeychainStore
                .loadString(service: gatewayService, account: "gateway-registry") == firstJSON)

            #expect(GatewaySettingsStore.setActiveGateway(stableID: gatewayA.stableID))
            #expect(GatewaySettingsStore.loadGatewayRegistry().connectedStableIDs == [
                gatewayB.stableID,
                gatewayA.stableID,
            ])
            #expect(GatewaySettingsStore.setGatewayConnectionEnabled(
                stableID: gatewayB.stableID,
                enabled: false))
            #expect(GatewaySettingsStore.loadGatewayRegistry().connectedStableIDs == [gatewayA.stableID])

            #expect(GatewaySettingsStore.removeGatewayRegistryEntry(stableID: gatewayB.stableID))
            #expect(GatewaySettingsStore.loadGatewayRegistry().entries == [gatewayA])
            #expect(GatewaySettingsStore.activeGatewayEntry() == gatewayA)
        }
    }

    @Test @MainActor func `tailscale sign-in choice keeps old rows unchanged and survives reconnect updates`() async {
        await withLastGatewaySnapshot {
            applyKeychain([gatewayRegistryKeychainEntry: nil, lastGatewayKeychainEntry: nil])
            let entry = GatewaySettingsStore.GatewayRegistryEntry(
                stableID: "manual|gateway.tail1.ts.net|443",
                kind: .manual,
                name: "Serve",
                host: "gateway.tail1.ts.net",
                port: 443,
                useTLS: true,
                lastConnectedAtMs: nil)
            #expect(GatewaySettingsStore.upsertGatewayRegistryEntry(entry, activate: true))
            let offJSON = GenericPasswordKeychainStore.loadString(
                service: gatewayService,
                account: "gateway-registry")
            // Off is the absent key: the row older apps write and read.
            #expect(offJSON?.contains("personalTailscaleAuthentication") == false)
            #expect(!GatewaySettingsStore.usesPersonalTailscaleAuthentication(stableID: entry.stableID))

            #expect(GatewaySettingsStore.savePersonalTailscaleAuthentication(stableID: entry.stableID, enabled: true))
            // Connection updates supply a fresh entry that does not carry the user's choice.
            #expect(GatewaySettingsStore.upsertGatewayRegistryEntry(entry, activate: true))
            #expect(GatewaySettingsStore.usesPersonalTailscaleAuthentication(stableID: entry.stableID))

            #expect(GatewaySettingsStore.savePersonalTailscaleAuthentication(stableID: entry.stableID, enabled: false))
            #expect(GenericPasswordKeychainStore
                .loadString(service: gatewayService, account: "gateway-registry") == offJSON)
        }
    }

    @Test @MainActor func `a reported name upgrades an untouched address but reconnect cannot undo a rename`() async {
        await withLastGatewaySnapshot {
            applyKeychain([gatewayRegistryKeychainEntry: nil, lastGatewayKeychainEntry: nil])
            let entry = GatewaySettingsStore.GatewayRegistryEntry(
                stableID: "manual|studio.example|8448",
                kind: .manual,
                name: "studio.example:8448",
                host: "studio.example",
                port: 8448,
                useTLS: true,
                lastConnectedAtMs: nil)
            #expect(GatewaySettingsStore.upsertGatewayRegistryEntry(entry, activate: true))
            #expect(GatewaySettingsStore.setGatewayName("Studio Mac", stableID: entry.stableID, onlyIfAutomatic: true))
            #expect(GatewaySettingsStore.activeGatewayEntry()?.name == "Studio Mac")
            #expect(GatewaySettingsStore.setGatewayName("  Work  ", stableID: entry.stableID))
            #expect(!GatewaySettingsStore.setGatewayName("Studio Mac", stableID: entry.stableID, onlyIfAutomatic: true))
            #expect(GatewaySettingsStore.upsertGatewayRegistryEntry(entry, activate: true))
            #expect(GatewaySettingsStore.activeGatewayEntry()?.name == "Work")
        }
    }

    @Test @MainActor func `version one registry upgrades focused gateway to connected`() async {
        await withLastGatewaySnapshot {
            applyKeychain([
                gatewayRegistryKeychainEntry:
                    #"{"version":1,"activeStableID":"bonjour|alpha","entries":[{"stableID":"bonjour|alpha","kind":"discovered","name":"Alpha","useTLS":true}]}"#,
                lastGatewayKeychainEntry: nil,
            ])

            GatewaySettingsStore.bootstrapPersistence()

            let registry = GatewaySettingsStore.loadGatewayRegistry()
            #expect(registry.version == 1)
            #expect(registry.activeStableID == "bonjour|alpha")
            #expect(registry.connectedStableIDs == ["bonjour|alpha"])
            #expect(GenericPasswordKeychainStore.loadString(
                service: gatewayService,
                account: "gateway-registry")?.contains("connectedStableIDs") == true)
        }
    }

    @Test @MainActor func `version two registry without connectivity does not enable focus`() async {
        await withLastGatewaySnapshot {
            applyKeychain([
                gatewayRegistryKeychainEntry:
                    #"{"version":2,"activeStableID":"bonjour|alpha","entries":[{"stableID":"bonjour|alpha","kind":"discovered","name":"Alpha","useTLS":true}]}"#,
                lastGatewayKeychainEntry: nil,
            ])

            GatewaySettingsStore.bootstrapPersistence()

            let registry = GatewaySettingsStore.loadGatewayRegistry()
            #expect(registry.version == 1)
            #expect(registry.activeStableID == "bonjour|alpha")
            #expect(registry.connectedStableIDs.isEmpty)
        }
    }

    @Test @MainActor func `newer registry blocks pairing mutations without overwriting`() async {
        await withLastGatewaySnapshot {
            let unsupported = #"{"version":3,"future":["keep-me"]}"#
            applyKeychain([
                gatewayRegistryKeychainEntry: unsupported,
                lastGatewayKeychainEntry: nil,
            ])

            #expect(!GatewaySettingsStore.upsertGatewayRegistryEntry(.init(
                stableID: "bonjour|new",
                kind: .discovered,
                name: "New",
                host: nil,
                port: nil,
                useTLS: true,
                lastConnectedAtMs: nil)))
            #expect(GenericPasswordKeychainStore.loadString(
                service: gatewayService,
                account: "gateway-registry") == unsupported)

            let missingVersion = #"{"entries":[]}"#
            applyKeychain([gatewayRegistryKeychainEntry: missingVersion])
            #expect(!GatewaySettingsStore.upsertGatewayRegistryEntry(.init(
                stableID: "bonjour|new",
                kind: .discovered,
                name: "New",
                host: nil,
                port: nil,
                useTLS: true,
                lastConnectedAtMs: nil)))
            #expect(GenericPasswordKeychainStore.loadString(
                service: gatewayService,
                account: "gateway-registry") == missingVersion)
        }
    }

    @Test func `operator fleet excludes focus and deduplicates background gateways`() {
        #expect(GatewayOperatorFleet.backgroundStableIDs(
            connectedStableIDs: ["alpha", "beta", "beta", "gamma"],
            focusedStableID: "alpha") == ["beta", "gamma"])
    }

    @Test @MainActor func `registry preserves byte-distinct unicode gateway owners`() async {
        await withLastGatewaySnapshot {
            applyKeychain([gatewayRegistryKeychainEntry: nil, lastGatewayKeychainEntry: nil])
            let composedOwner = "gateway-\u{00E9}"
            let decomposedOwner = "gateway-e\u{0301}"
            let nextLineOwner = "\u{0085}gateway"
            var singleton = GatewaySettingsStore.GatewayRegistry.empty
            singleton.entries = [.init(
                stableID: composedOwner,
                kind: .discovered,
                name: "Gateway",
                host: nil,
                port: nil,
                useTLS: true,
                lastConnectedAtMs: nil)]
            #expect(GatewaySettingsStore.saveGatewayRegistry(singleton))
            let notifications = OSAllocatedUnfairLock(initialState: 0)
            let observer = NotificationCenter.default.addObserver(
                forName: GatewaySettingsStore.gatewayRegistryDidChange,
                object: nil,
                queue: nil) { _ in notifications.withLock { $0 += 1 } }
            singleton.entries[0].stableID = decomposedOwner
            #expect(GatewaySettingsStore.saveGatewayRegistry(singleton))
            NotificationCenter.default.removeObserver(observer)
            #expect(notifications.withLock { $0 } == 1)
            let stored = GenericPasswordKeychainStore.loadString(
                service: gatewayService,
                account: "gateway-registry")
            #expect(stored.map { Data($0.utf8).range(of: Data(decomposedOwner.utf8)) != nil } == true)
            GatewaySettingsStore.clearGatewayRegistry()
            for owner in [composedOwner, decomposedOwner, nextLineOwner] {
                #expect(GatewaySettingsStore.upsertGatewayRegistryEntry(.init(
                    stableID: owner,
                    kind: .discovered,
                    name: "Gateway",
                    host: nil,
                    port: nil,
                    useTLS: true,
                    lastConnectedAtMs: nil)))
            }

            let registry = GatewaySettingsStore.loadGatewayRegistry()
            #expect(Set(registry.entries.compactMap { GatewayStableIdentifier.key($0.stableID) }).count == 3)
            #expect(GatewaySettingsStore.setActiveGateway(stableID: decomposedOwner))
            #expect(GatewaySettingsStore.activeGatewayEntry().map { Array($0.stableID.utf8) } ==
                Array(decomposedOwner.utf8))
            #expect(GatewaySettingsStore.removeGatewayRegistryEntry(stableID: composedOwner))
            let remaining = GatewaySettingsStore.loadGatewayRegistry().entries
            #expect(remaining.contains(where: {
                GatewayStableIdentifier.matches($0.stableID, decomposedOwner)
            }))
        }
    }

    @Test @MainActor func `legacy manual last connection migrates once into active registry`() async {
        await withLastGatewaySnapshot {
            applyKeychain([
                gatewayRegistryKeychainEntry: nil,
                lastGatewayKeychainEntry:
                    #"{"kind":"manual","stableID":"manual|example.org|18789","useTLS":false,"host":"example.org","port":18789}"#,
            ])

            GatewaySettingsStore.bootstrapPersistence()
            let firstJSON = GenericPasswordKeychainStore.loadString(
                service: gatewayService,
                account: "gateway-registry")
            GatewaySettingsStore.bootstrapPersistence()

            let active = GatewaySettingsStore.activeGatewayEntry()
            #expect(active?.stableID == "manual|example.org|18789")
            #expect(active?.host == "example.org")
            #expect(active?.port == 18789)
            #expect(active?.useTLS == false)
            #expect(GenericPasswordKeychainStore.loadString(service: gatewayService, account: "lastConnection") == nil)
            #expect(GenericPasswordKeychainStore
                .loadString(service: gatewayService, account: "gateway-registry") == firstJSON)
        }
    }

    @Test @MainActor func `legacy discovered last connection migrates into active registry`() async {
        await withLastGatewaySnapshot {
            applyKeychain([
                gatewayRegistryKeychainEntry: nil,
                lastGatewayKeychainEntry:
                    #"{"kind":"discovered","stableID":"bonjour|gateway-a","useTLS":true}"#,
            ])

            GatewaySettingsStore.bootstrapPersistence()

            let active = GatewaySettingsStore.activeGatewayEntry()
            #expect(active?.stableID == "bonjour|gateway-a")
            #expect(active?.kind == .discovered)
            #expect(active?.name == "bonjour|gateway-a")
        }
    }

    @Test @MainActor func `legacy unscoped credential bundle migrates to its gateway account`() async {
        await withBootstrapSnapshots {
            let instanceID = "legacy-bundle-\(UUID().uuidString)"
            defer { GatewaySettingsStore.deleteAllGatewayCredentials(instanceId: instanceID) }
            let gatewayID = "manual|credentials.example.com|443"
            let legacyAccount = "gateway-credentials.\(instanceID)"
            let scopedAccount = "\(legacyAccount).\(gatewayID)"
            let entries = [
                KeychainEntry(service: gatewayService, account: legacyAccount),
                KeychainEntry(service: gatewayService, account: scopedAccount),
            ]
            let credentialSnapshot = snapshotKeychain(entries)
            defer { restoreKeychain(credentialSnapshot) }
            applyKeychain([
                instanceIdEntry: nil,
                gatewayRegistryKeychainEntry: nil,
                KeychainEntry(service: gatewayService, account: legacyAccount):
                    #"{"gatewayStableID":"manual|credentials.example.com|443","suppressStoredDeviceAuth":true,"token":"legacy-token","bootstrapToken":"legacy-bootstrap","password":"legacy-password"}"#,
                KeychainEntry(service: gatewayService, account: scopedAccount): nil,
            ])
            applyDefaults(["node.instanceId": instanceID])

            GatewaySettingsStore.bootstrapPersistence()
            GatewaySettingsStore.bootstrapPersistence()

            let credentials = GatewaySettingsStore.loadGatewayCredentials(
                instanceId: instanceID,
                gatewayStableID: gatewayID)
            #expect(credentials.token == "legacy-token")
            #expect(credentials.bootstrapToken == "legacy-bootstrap")
            #expect(credentials.password == "legacy-password")
            #expect(credentials.suppressStoredDeviceAuth)
            #expect(GenericPasswordKeychainStore.loadString(service: gatewayService, account: legacyAccount) == nil)
            #expect(GenericPasswordKeychainStore.loadString(service: gatewayService, account: scopedAccount) == nil)
        }
    }

    @Test func `deleting one gateway credentials leaves the other gateway intact`() {
        let instanceID = "credential-forget-\(UUID().uuidString)"
        let gatewayA = "manual|a.example.com|443"
        let gatewayB = "manual|b.example.com|443"
        defer { GatewaySettingsStore.deleteAllGatewayCredentials(instanceId: instanceID) }
        for (gatewayID, token) in [(gatewayA, "token-a"), (gatewayB, "token-b")] {
            GatewaySettingsStore.saveGatewayCredentials(
                token: token,
                bootstrapToken: nil,
                password: nil,
                gatewayStableID: gatewayID,
                suppressStoredDeviceAuth: false,
                instanceId: instanceID)
        }

        GatewaySettingsStore.deleteGatewayCredentials(instanceId: instanceID, stableID: gatewayB)

        #expect(GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: gatewayA).token == "token-a")
        #expect(GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: gatewayB) == .empty)
    }

    @Test func `deleting all credentials includes owners not yet in registry`() {
        let instanceID = "credential-reset-\(UUID().uuidString)"
        let gatewayA = "manual|pending-a.example.com|443"
        let gatewayB = "manual|pending-b.example.com|443"
        defer { GatewaySettingsStore.deleteAllGatewayCredentials(instanceId: instanceID) }
        for gatewayID in [gatewayA, gatewayB] {
            GatewaySettingsStore.saveGatewayCredentials(
                token: "token-\(gatewayID)",
                bootstrapToken: nil,
                password: nil,
                gatewayStableID: gatewayID,
                suppressStoredDeviceAuth: false,
                instanceId: instanceID)
        }

        GatewaySettingsStore.deleteAllGatewayCredentials(instanceId: instanceID)

        #expect(GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: gatewayA) == .empty)
        #expect(GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: gatewayB) == .empty)
    }
}
