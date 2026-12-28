import Foundation
import OpenClawKit
import os
import Security

enum GatewayCredentialPersistenceError: Error, Equatable, LocalizedError {
    case invalidOwner
    case encodingFailed
    case keychain(GenericPasswordKeychainStore.MutationError)

    var errorDescription: String? {
        switch self {
        case .invalidOwner:
            "Gateway credential owner is invalid."
        case .encodingFailed:
            "Gateway credential encoding failed."
        case let .keychain(error):
            error.localizedDescription
        }
    }
}

enum GatewaySettingsStore {
    private static let productionGatewayService = "ai.openclawfoundation.app.gateway"
    private static var gatewayService: String {
        #if DEBUG
        // Hosted tests share the app's Keychain access group; keep fixtures away from installed-app state.
        if ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil {
            return "\(self.productionGatewayService).tests"
        }
        #endif
        return self.productionGatewayService
    }

    #if DEBUG
    static var _testGatewayService: String {
        self.gatewayService
    }
    #endif
    private static let nodeService = "ai.openclawfoundation.app.node"

    private static let instanceIdDefaultsKey = "node.instanceId"

    private static let instanceIdAccount = "instanceId"
    private static let gatewayRegistryAccount = "gateway-registry"
    private static let lastGatewayConnectionAccount = "lastConnection"
    private static let gatewayCustomHeadersService = "ai.openclawfoundation.app.gateway.custom-headers"

    private enum GatewaySelector: String, CaseIterable {
        case preferredStableID
        case lastDiscoveredStableID

        var defaultsKey: String {
            "gateway.\(self.rawValue)"
        }
    }

    struct GatewayCredentialMetadata: Codable, Equatable {
        let gatewayStableID: String
        let suppressStoredDeviceAuth: Bool
    }

    /// Credential ownership and secrets must move together. Separate Keychain
    /// entries can survive a partial update and bind one gateway's secret to another.
    private struct GatewayCredentialBundle: Codable {
        let gatewayStableID: String
        var suppressStoredDeviceAuth: Bool
        var token: String?
        var bootstrapToken: String?
        var password: String?

        var hasCredentials: Bool {
            self.token != nil || self.bootstrapToken != nil || self.password != nil
        }
    }

    struct GatewayCredentials: Equatable {
        let token: String?
        let bootstrapToken: String?
        let password: String?
        let suppressStoredDeviceAuth: Bool

        static let empty = GatewayCredentials(
            token: nil,
            bootstrapToken: nil,
            password: nil,
            suppressStoredDeviceAuth: false)

        var hasCredentials: Bool {
            self.token != nil || self.bootstrapToken != nil || self.password != nil
        }
    }

    static func bootstrapPersistence() {
        self.ensureStableInstanceID()
        for selector in GatewaySelector.allCases {
            self.ensureGatewayStableID(defaultsKey: selector.defaultsKey, account: selector.rawValue)
        }
        self.migrateGatewayRegistryIfNeeded()
        if let instanceID = self.loadStableInstanceID() {
            self.migrateGatewayCredentialBundleIfNeeded(instanceId: instanceID)
        }
    }

    static func currentInstanceID() -> String {
        UserDefaults.standard.string(forKey: self.instanceIdDefaultsKey)?.trimmedNonEmpty
            ?? self.ensureStableInstanceID()
    }

    static func loadStableInstanceID() -> String? {
        GenericPasswordKeychainStore.loadString(
            service: self.nodeService,
            account: self.instanceIdAccount)?.trimmedNonEmpty
    }

    static func saveStableInstanceID(_ instanceId: String) {
        _ = GenericPasswordKeychainStore.saveString(
            instanceId,
            service: self.nodeService,
            account: self.instanceIdAccount)
    }

    static func saveDiscoveredGatewayStableID(_ stableID: String, preferred: Bool = false) {
        guard let stableID = GatewayStableIdentifier.exact(stableID) else { return }
        for selector in GatewaySelector.allCases where preferred || selector == .lastDiscoveredStableID {
            _ = GenericPasswordKeychainStore.saveString(
                stableID, service: self.gatewayService, account: selector.rawValue)
        }
    }

    static func clearGatewaySelectors(defaults: UserDefaults = .standard) {
        for selector in GatewaySelector.allCases {
            _ = GenericPasswordKeychainStore.delete(service: self.gatewayService, account: selector.rawValue)
            defaults.removeObject(forKey: selector.defaultsKey)
        }
    }

    static func loadGatewayCredentialMetadata(
        instanceId: String,
        gatewayStableID: String) -> GatewayCredentialMetadata?
    {
        guard let bundle = self.loadGatewayCredentialBundle(
            instanceId: instanceId,
            gatewayStableID: gatewayStableID)
        else { return nil }
        return GatewayCredentialMetadata(
            gatewayStableID: bundle.gatewayStableID,
            suppressStoredDeviceAuth: bundle.suppressStoredDeviceAuth)
    }

    static func loadGatewayCredentials(instanceId: String, gatewayStableID: String) -> GatewayCredentials {
        let stableID = self.authenticationOwnerID(routeStableID: gatewayStableID)
        guard !stableID.isEmpty,
              let bundle = self.loadGatewayCredentialBundle(
                  instanceId: instanceId,
                  gatewayStableID: stableID)
        else { return .empty }
        return GatewayCredentials(
            token: bundle.token,
            bootstrapToken: bundle.bootstrapToken,
            password: bundle.password,
            suppressStoredDeviceAuth: bundle.suppressStoredDeviceAuth)
    }

    @discardableResult
    static func saveGatewayCredentials(
        token: String?,
        bootstrapToken: String?,
        password: String?,
        gatewayStableID: String,
        suppressStoredDeviceAuth: Bool,
        instanceId: String) -> Bool
    {
        do {
            try self.persistGatewayCredentials(
                token: token,
                bootstrapToken: bootstrapToken,
                password: password,
                gatewayStableID: gatewayStableID,
                suppressStoredDeviceAuth: suppressStoredDeviceAuth,
                instanceId: instanceId)
            return true
        } catch {
            GatewayDiagnostics.log("gateway credential persistence failed: \(error.localizedDescription)")
            return false
        }
    }

    @discardableResult
    static func updateGatewayCredentials(
        token: String?,
        password: String?,
        gatewayStableID: String,
        instanceId: String) -> Bool
    {
        let stableID = self.authenticationOwnerID(routeStableID: gatewayStableID)
        let existing = self.loadGatewayCredentialBundle(
            instanceId: instanceId,
            gatewayStableID: stableID)
        return self.saveGatewayCredentials(
            token: token,
            bootstrapToken: existing?.bootstrapToken,
            password: password,
            gatewayStableID: stableID,
            suppressStoredDeviceAuth: existing?.suppressStoredDeviceAuth == true,
            instanceId: instanceId)
    }

    static func discardUnscopedGatewayCredentials(instanceId: String) {
        // The legacy UI saved fields before a successful connection, so the last route
        // cannot prove who owns these secrets. Re-entry is safer than cross-gateway reuse.
        self.deleteLegacyGatewayCredentials(instanceId: instanceId)
    }

    /// Certificate pins prove transport trust for one route; they are not gateway identities.
    /// Wildcard certificates and reverse proxies may legitimately reuse a leaf certificate.
    static func authenticationOwnerID(routeStableID: String) -> String {
        GatewayStableIdentifier.exact(routeStableID) ?? ""
    }

    /// Custom proxy headers are per-gateway credentials (Cloudflare Access-style service
    /// tokens). They live in the Keychain like the other gateway secrets and are read at
    /// connect time; never log their values.
    private struct GatewayProxySettings: Codable {
        var headers: [String: String] = [:]
        var basicLogin: GatewayBasicProxyLogin?
    }

    private static func loadGatewayProxySettings(
        stableID: String, service: String) -> GatewayProxySettings
    {
        let account = self.customHeadersAccount(stableID: stableID)
        let legacyAccount = self.legacyCustomHeadersAccount(stableID: stableID)
        let canonicalJSON = GenericPasswordKeychainStore.loadString(service: service, account: account)
        let legacyJSON = canonicalJSON == nil && self.canSafelyReadLegacyRawStorageKey(stableID)
            ? GenericPasswordKeychainStore.loadString(service: service, account: legacyAccount) : nil
        guard let json = canonicalJSON ?? legacyJSON else { return GatewayProxySettings() }
        let data = Data(json.utf8)
        let settings: GatewayProxySettings
        if let saved = try? JSONDecoder().decode(GatewayProxySettings.self, from: data) {
            settings = saved
        } else if let headers = try? JSONDecoder().decode([String: String].self, from: data) {
            settings = GatewayProxySettings(headers: GatewayCustomHeaders.sanitized(headers))
        } else {
            return GatewayProxySettings()
        }
        if canonicalJSON == nil,
           GenericPasswordKeychainStore.saveString(json, service: service, account: account)
        {
            _ = GenericPasswordKeychainStore.delete(service: service, account: legacyAccount)
        }
        return settings
    }

    private static func persistGatewayProxySettings(
        _ settings: GatewayProxySettings, stableID: String, service: String) -> Bool
    {
        guard let data = try? JSONEncoder().encode(settings),
              let json = String(data: data, encoding: .utf8),
              GenericPasswordKeychainStore.saveString(
                  json, service: service, account: self.customHeadersAccount(stableID: stableID))
        else { return false }
        if self.canSafelyReadLegacyRawStorageKey(stableID) {
            _ = GenericPasswordKeychainStore.delete(
                service: service, account: self.legacyCustomHeadersAccount(stableID: stableID))
        }
        if service == self.gatewayCustomHeadersService {
            self.invalidateShareRelayTransport(gatewayStableID: stableID)
        }
        return true
    }

    static func loadGatewayCustomHeaders(
        gatewayStableID: String,
        service: String = GatewaySettingsStore.gatewayCustomHeadersService) -> [String: String]
    {
        let stableID = self.authenticationOwnerID(routeStableID: gatewayStableID)
        guard !stableID.isEmpty else { return [:] }
        return GatewayCustomHeaders.sanitized(
            self.loadGatewayProxySettings(stableID: stableID, service: service).headers)
    }

    static func loadGatewayBasicProxyLogin(
        gatewayStableID: String,
        service: String = GatewaySettingsStore.gatewayCustomHeadersService) -> GatewayBasicProxyLogin?
    {
        let stableID = self.authenticationOwnerID(routeStableID: gatewayStableID)
        guard !stableID.isEmpty else { return nil }
        return self.loadGatewayProxySettings(stableID: stableID, service: service).basicLogin
    }

    static func saveGatewayBasicProxyLogin(
        _ login: GatewayBasicProxyLogin,
        gatewayStableID: String,
        convertingExistingHeader: Bool = false,
        service: String = GatewaySettingsStore.gatewayCustomHeadersService) throws
    {
        let stableID = self.authenticationOwnerID(routeStableID: gatewayStableID)
        guard !stableID.isEmpty else { throw GatewayProxyLoginError.invalidDestination }
        var settings = self.loadGatewayProxySettings(stableID: stableID, service: service)
        if let previous = settings.basicLogin, !previous.username.utf8.elementsEqual(login.username.utf8) {
            throw GatewayProxyLoginError.accountLocked
        }
        let authorizations = settings.headers.filter {
            $0.key.caseInsensitiveCompare("Authorization") == .orderedSame
        }
        if !authorizations.isEmpty {
            guard convertingExistingHeader, authorizations.count == 1,
                  authorizations.values.first.flatMap(GatewayBasicProxyLogin.decodeHeader) != nil
            else { throw GatewayProxyLoginError.authorizationConflict }
            settings.headers = settings.headers.filter {
                $0.key.caseInsensitiveCompare("Authorization") != .orderedSame
            }
        }
        settings.basicLogin = login
        guard self.persistGatewayProxySettings(settings, stableID: stableID, service: service)
        else { throw GatewayProxyLoginError.storageFailed }
    }

    @discardableResult
    static func saveGatewayCustomHeaders(
        _ headers: [String: String],
        gatewayStableID: String,
        service: String = GatewaySettingsStore.gatewayCustomHeadersService) -> Bool
    {
        let stableID = self.authenticationOwnerID(routeStableID: gatewayStableID)
        guard !stableID.isEmpty else { return false }
        var settings = self.loadGatewayProxySettings(stableID: stableID, service: service)
        let sanitized = GatewayCustomHeaders.sanitized(headers)
        guard settings.basicLogin == nil || !sanitized.keys.contains(where: {
            $0.caseInsensitiveCompare("Authorization") == .orderedSame
        }) else { return false }
        settings.headers = sanitized
        return self.persistGatewayProxySettings(settings, stableID: stableID, service: service)
    }

    @discardableResult
    static func clearGatewayCustomHeaders(
        gatewayStableID: String,
        service: String = GatewaySettingsStore.gatewayCustomHeadersService) -> Bool
    {
        let stableID = self.authenticationOwnerID(routeStableID: gatewayStableID)
        guard !stableID.isEmpty else { return false }
        if service == self.gatewayCustomHeadersService {
            self.invalidateShareRelayTransport(gatewayStableID: stableID)
        }
        let account = self.customHeadersAccount(stableID: stableID)
        let canonicalDeleted = GenericPasswordKeychainStore.delete(service: service, account: account)
        var legacyCleared = true
        if self.canSafelyReadLegacyRawStorageKey(stableID) {
            let legacyAccount = self.legacyCustomHeadersAccount(stableID: stableID)
            let legacyDeleted = GenericPasswordKeychainStore.delete(service: service, account: legacyAccount)
            legacyCleared = legacyDeleted || GenericPasswordKeychainStore.loadString(
                service: service,
                account: legacyAccount) == nil
        }
        let canonicalCleared = canonicalDeleted || GenericPasswordKeychainStore.loadString(
            service: service,
            account: account) == nil
        return canonicalCleared && legacyCleared
    }

    /// Full onboarding reset is the explicit forget boundary for every gateway's proxy secrets.
    @discardableResult
    static func clearGatewayCustomHeaders(service: String = GatewaySettingsStore.gatewayCustomHeadersService) -> Bool {
        if service == self.gatewayCustomHeadersService {
            ShareGatewayRelaySettings.clearConfig()
        }
        return GenericPasswordKeychainStore.deleteAll(service: service)
    }

    private static func invalidateShareRelayTransport(gatewayStableID: String) {
        guard GatewayStableIdentifier.matches(
            ShareGatewayRelaySettings.loadConfig()?.gatewayStableID, gatewayStableID)
        else { return }
        // Reconnect republishes the accepted transport. Until then, a removed
        // service token must not survive in the extension's shared bundle.
        ShareGatewayRelaySettings.clearConfig()
    }

    private static func customHeadersAccount(stableID: String) -> String {
        "customHeaders.v2.\(GatewayStableIdentifier.storageComponent(stableID)!)"
    }

    private static func legacyCustomHeadersAccount(stableID: String) -> String {
        "customHeaders.\(stableID)"
    }

    @discardableResult
    static func migrateProvenRelayCredentials(
        instanceId: String,
        gatewayStableID: String,
        token: String?,
        password: String?) -> Bool
    {
        let trimmedInstanceID = instanceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let stableID = GatewayStableIdentifier.exact(gatewayStableID),
              !trimmedInstanceID.isEmpty
        else { return false }
        let legacyAccounts = [
            self.gatewayTokenAccount(instanceId: trimmedInstanceID),
            self.gatewayBootstrapTokenAccount(instanceId: trimmedInstanceID),
            self.gatewayPasswordAccount(instanceId: trimmedInstanceID),
        ]
        let hasLegacyCredentials = legacyAccounts.contains { account in
            GenericPasswordKeychainStore.loadString(
                service: self.gatewayService,
                account: account)?.trimmedNonEmpty != nil
        }
        guard hasLegacyCredentials else { return true }

        // A canonical bundle already owns the fields atomically. Never replace it with
        // older relay data merely because legacy per-field entries still exist.
        if self.loadGatewayCredentialBundle(
            instanceId: trimmedInstanceID,
            gatewayStableID: stableID) != nil
        {
            self.deleteLegacyGatewayCredentials(instanceId: trimmedInstanceID)
            return true
        }

        let relayToken = token?.trimmedNonEmpty
        let relayPassword = password?.trimmedNonEmpty
        guard relayToken != nil || relayPassword != nil else {
            self.deleteLegacyGatewayCredentials(instanceId: trimmedInstanceID)
            return true
        }
        // Relay config is written only after a successful connection and therefore proves
        // both the credential values and their gateway owner. Preserve it before cleanup.
        return self.saveGatewayCredentials(
            token: relayToken,
            bootstrapToken: nil,
            password: relayPassword,
            gatewayStableID: stableID,
            suppressStoredDeviceAuth: false,
            instanceId: trimmedInstanceID)
    }

    private struct LegacyLastGatewayConnectionData: Codable {
        var kind: GatewayRegistryEntry.Kind
        var stableID: String
        var useTLS: Bool
        var host: String?
        var port: Int?
    }

    static func loadGatewayRegistry() -> GatewayRegistry {
        guard let json = GenericPasswordKeychainStore.loadString(
            service: self.gatewayService,
            account: self.gatewayRegistryAccount),
            let registry = try? JSONDecoder().decode(GatewayRegistry.self, from: Data(json.utf8)),
            (1...2).contains(registry.version)
        else { return .empty }
        return self.normalizedGatewayRegistry(registry)
    }

    @discardableResult
    static func upsertGatewayRegistryEntry(_ entry: GatewayRegistryEntry, activate: Bool = false) -> Bool {
        guard let normalized = self.normalizedGatewayRegistryEntry(entry) else { return false }
        var registry = self.loadGatewayRegistry()
        if let index = registry.entries.firstIndex(where: {
            GatewayStableIdentifier.matches($0.stableID, normalized.stableID)
        }) {
            var replacement = normalized
            let saved = registry.entries[index]
            // Connection and discovery callbacks supply defaults, not user edits.
            if !saved.hasAutomaticAddressName, saved.name != saved.stableID {
                replacement.name = saved.name
            }
            // Connection/Bonjour updates do not own ingress identity. Retain the
            // last admitted origin until its owner retires or replaces the grant.
            replacement.accessOrigin = replacement.accessOrigin ?? registry.entries[index].accessOrigin
            // Connection updates do not own the user's sign-in choice.
            replacement.personalTailscaleAuthentication = saved.personalTailscaleAuthentication
            if replacement.lastConnectedAtMs == nil {
                replacement.lastConnectedAtMs = registry.entries[index].lastConnectedAtMs
            }
            registry.entries[index] = replacement
        } else {
            registry.entries.append(normalized)
        }
        if activate {
            registry.activate(stableID: normalized.stableID)
        }
        return self.saveGatewayRegistry(registry)
    }

    @discardableResult
    static func saveGatewayAccessOrigin(stableID: String, origin: CloudflareAccessOrigin?) -> Bool {
        var registry = self.loadGatewayRegistry()
        guard let index = registry.entries.firstIndex(where: {
            GatewayStableIdentifier.matches($0.stableID, stableID)
        }) else { return false }
        registry.entries[index].accessOrigin = origin
        return self.saveGatewayRegistry(registry)
    }

    @discardableResult
    static func savePersonalTailscaleAuthentication(stableID: String, enabled: Bool) -> Bool {
        var registry = self.loadGatewayRegistry()
        guard let index = registry.entries.firstIndex(where: {
            GatewayStableIdentifier.matches($0.stableID, stableID)
        }) else { return false }
        registry.entries[index].personalTailscaleAuthentication = enabled ? true : nil
        return self.saveGatewayRegistry(registry)
    }

    static func usesPersonalTailscaleAuthentication(stableID: String) -> Bool {
        self.loadGatewayRegistry().entries.first {
            GatewayStableIdentifier.matches($0.stableID, stableID)
        }?.personalTailscaleAuthentication == true
    }

    @discardableResult
    static func markGatewayConnected(stableID: String, atMs: Int) -> Bool {
        guard let stableID = GatewayStableIdentifier.exact(stableID) else { return false }
        var registry = self.loadGatewayRegistry()
        guard let index = registry.entries.firstIndex(where: {
            GatewayStableIdentifier.matches($0.stableID, stableID)
        }) else { return false }
        registry.entries[index].lastConnectedAtMs = atMs
        return self.saveGatewayRegistry(registry)
    }

    @discardableResult
    static func removeGatewayRegistryEntry(stableID: String) -> Bool {
        guard let stableID = GatewayStableIdentifier.exact(stableID) else { return false }
        var registry = self.loadGatewayRegistry()
        registry.entries.removeAll { GatewayStableIdentifier.matches($0.stableID, stableID) }
        registry.connectedStableIDs.removeAll { GatewayStableIdentifier.matches($0, stableID) }
        if GatewayStableIdentifier.matches(registry.activeStableID, stableID) {
            registry.activeStableID = nil
        }
        return self.saveGatewayRegistry(registry)
    }

    static func activeGatewayEntry() -> GatewayRegistryEntry? {
        self.loadGatewayRegistry().activeEntry
    }

    static func clearLegacyGatewaySelectors(stableID: String) {
        guard let stableID = GatewayStableIdentifier.exact(stableID) else { return }
        let defaults = UserDefaults.standard
        for selector in GatewaySelector.allCases {
            let defaultsKey = selector.defaultsKey
            let account = selector.rawValue
            let defaultsValue = defaults.string(forKey: defaultsKey)
            if GatewayStableIdentifier.matches(defaultsValue, stableID) {
                defaults.removeObject(forKey: defaultsKey)
            }
            let keychainValue = GenericPasswordKeychainStore.loadString(service: self.gatewayService, account: account)
            if GatewayStableIdentifier.matches(keychainValue, stableID) {
                _ = GenericPasswordKeychainStore.delete(service: self.gatewayService, account: account)
            }
        }
    }

    private static func normalizedGatewayRegistry(_ registry: GatewayRegistry) -> GatewayRegistry {
        var seen = Set<GatewayStableIdentifier.Key>()
        let entries = registry.entries
            .compactMap(self.normalizedGatewayRegistryEntry)
            .filter { seen.insert($0.id).inserted }
            .sorted { lhs, rhs in
                if lhs.name != rhs.name { return lhs.name < rhs.name }
                return GatewayStableIdentifier.sortsBefore(lhs.stableID, rhs.stableID)
            }
        let entriesByID = Dictionary(uniqueKeysWithValues: entries.map { ($0.id, $0) })
        let activeStableID = registry.activeStableID.flatMap {
            entriesByID[GatewayStableIdentifier.Key($0)]?.stableID
        }
        var seenConnected = Set<GatewayStableIdentifier.Key>()
        let connectedStableIDs: [String] = registry.connectedStableIDs.compactMap { connectedID in
            guard let entry = entriesByID[GatewayStableIdentifier.Key(connectedID)],
                  seenConnected.insert(entry.id).inserted
            else { return nil }
            return entry.stableID
        }
        return GatewayRegistry(
            version: 1,
            activeStableID: activeStableID,
            connectedStableIDs: connectedStableIDs,
            entries: entries)
    }

    private static func normalizedGatewayRegistryEntry(
        _ entry: GatewayRegistryEntry) -> GatewayRegistryEntry?
    {
        guard let stableID = GatewayStableIdentifier.exact(entry.stableID) else { return nil }
        let name = entry.name.trimmingCharacters(in: .whitespacesAndNewlines)
        var normalized = entry
        normalized.stableID = stableID
        if entry.kind == .manual {
            let host = entry.host?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !host.isEmpty, let port = entry.port, (1...65535).contains(port) else { return nil }
            normalized.name = name.isEmpty ? "\(host):\(port)" : name
            normalized.host = host
            normalized.contextPath = GatewayConnectEndpoint(
                host: host,
                port: port,
                tls: entry.useTLS,
                contextPath: entry.contextPath).contextPath
        } else {
            normalized.name = name.isEmpty ? stableID : name
            normalized.host = nil
            normalized.port = nil
            normalized.contextPath = nil
        }
        return normalized
    }

    private static func migrateGatewayRegistryIfNeeded() {
        if let json = GenericPasswordKeychainStore.loadString(
            service: self.gatewayService,
            account: self.gatewayRegistryAccount)
        {
            guard let registry = try? JSONDecoder().decode(GatewayRegistry.self, from: Data(json.utf8)),
                  (1...2).contains(registry.version)
            else { return }
            _ = self.saveGatewayRegistry(registry, ifChangedFrom: json)
            _ = GenericPasswordKeychainStore.delete(
                service: self.gatewayService,
                account: self.lastGatewayConnectionAccount)
            return
        }

        let legacy = self.loadLegacyLastGatewayConnection()
        guard let entry = legacy.flatMap(self.gatewayRegistryEntry(from:)) else { return }
        let registry = GatewayRegistry(
            activeStableID: entry.stableID,
            connectedStableIDs: [entry.stableID],
            entries: [entry])
        guard self.saveGatewayRegistry(registry) else { return }
        _ = GenericPasswordKeychainStore.delete(
            service: self.gatewayService,
            account: self.lastGatewayConnectionAccount)
    }

    private static func loadLegacyLastGatewayConnection() -> LegacyLastGatewayConnectionData? {
        guard let json = GenericPasswordKeychainStore.loadString(
            service: self.gatewayService,
            account: self.lastGatewayConnectionAccount)
        else { return nil }
        return try? JSONDecoder().decode(LegacyLastGatewayConnectionData.self, from: Data(json.utf8))
    }

    private static func gatewayRegistryEntry(
        from legacy: LegacyLastGatewayConnectionData) -> GatewayRegistryEntry?
    {
        self.normalizedGatewayRegistryEntry(GatewayRegistryEntry(
            stableID: legacy.stableID,
            kind: legacy.kind,
            name: legacy.kind == .manual
                ? "\(legacy.host ?? ""):\(legacy.port ?? 0)"
                : legacy.stableID,
            host: legacy.host,
            port: legacy.port,
            useTLS: legacy.useTLS,
            lastConnectedAtMs: nil))
    }

    static func deleteGatewayCredentials(instanceId: String, stableID: String) {
        let trimmed = instanceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let stableID = GatewayStableIdentifier.exact(stableID), !trimmed.isEmpty else { return }
        _ = GenericPasswordKeychainStore.delete(
            service: self.gatewayService,
            account: self.gatewayCredentialBundleAccount(instanceId: trimmed, stableID: stableID))
        self.deleteLegacyScopedCredentialBundleIfOwned(instanceId: trimmed, stableID: stableID)
    }

    static func deleteAllGatewayCredentials(instanceId: String) {
        let trimmed = instanceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        _ = self.deleteGatewayCredentialAccounts(
            service: self.gatewayService,
            accountPrefix: self.legacyGatewayCredentialBundleAccount(instanceId: trimmed) + ".")
        _ = GenericPasswordKeychainStore.delete(
            service: self.gatewayService,
            account: self.legacyGatewayCredentialBundleAccount(instanceId: trimmed))
        self.deleteLegacyGatewayCredentials(instanceId: trimmed)
    }

    private static func deleteGatewayCredentialAccounts(service: String, accountPrefix: String) -> Bool {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecReturnAttributes as String: true,
            kSecMatchLimit as String: kSecMatchLimitAll,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return true }
        guard status == errSecSuccess else { return false }
        let matches = item as? [[String: Any]] ?? []
        let accounts = matches
            .compactMap { $0[kSecAttrAccount as String] as? String }
            .filter { $0.hasPrefix(accountPrefix) }
        var deletedAll = true
        for account in accounts where !GenericPasswordKeychainStore.delete(service: service, account: account) {
            deletedAll = false
        }
        return deletedAll
    }

    private static func loadGatewayDefault(prefix: String, stableID: String) -> String? {
        guard let stableID = GatewayStableIdentifier.exact(stableID) else { return nil }
        let defaults = UserDefaults.standard
        let key = self.gatewayDefaultsKey(prefix: prefix, stableID: stableID)
        let legacyKey = prefix + stableID
        let value = (defaults.string(forKey: key) ??
            (self.canSafelyReadLegacyRawStorageKey(stableID) ? defaults.string(forKey: legacyKey) : nil))?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if value?.isEmpty == false {
            if defaults.string(forKey: key) == nil {
                defaults.set(value, forKey: key)
                defaults.removeObject(forKey: legacyKey)
            }
            return value
        }
        return nil
    }

    private static func saveGatewayDefault(_ value: String?, prefix: String, stableID: String) {
        guard let stableID = GatewayStableIdentifier.exact(stableID) else { return }
        let key = self.gatewayDefaultsKey(prefix: prefix, stableID: stableID)
        let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if trimmed.isEmpty {
            UserDefaults.standard.removeObject(forKey: key)
        } else {
            UserDefaults.standard.set(trimmed, forKey: key)
        }
        if self.canSafelyReadLegacyRawStorageKey(stableID) {
            UserDefaults.standard.removeObject(forKey: prefix + stableID)
        }
    }

    private static func gatewayDefaultsKey(prefix: String, stableID: String) -> String {
        "\(prefix)v2.\(GatewayStableIdentifier.storageComponent(stableID)!)"
    }

    private static func gatewayTokenAccount(instanceId: String) -> String {
        "gateway-token.\(instanceId)"
    }

    private static func gatewayBootstrapTokenAccount(instanceId: String) -> String {
        "gateway-bootstrap-token.\(instanceId)"
    }

    private static func gatewayPasswordAccount(instanceId: String) -> String {
        "gateway-password.\(instanceId)"
    }

    private static func legacyGatewayCredentialBundleAccount(instanceId: String) -> String {
        "gateway-credentials.\(instanceId)"
    }

    private static func gatewayCredentialBundleAccount(instanceId: String, stableID: String) -> String {
        "gateway-credentials.\(instanceId).v2.\(GatewayStableIdentifier.storageComponent(stableID)!)"
    }

    private static func legacyScopedGatewayCredentialBundleAccount(
        instanceId: String,
        stableID: String) -> String
    {
        "gateway-credentials.\(instanceId).\(stableID)"
    }

    private static func loadGatewayCredentialBundle(
        instanceId: String,
        gatewayStableID: String) -> GatewayCredentialBundle?
    {
        let trimmedInstanceID = instanceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let stableID = GatewayStableIdentifier.exact(gatewayStableID),
              !trimmedInstanceID.isEmpty
        else { return nil }
        let account = self.gatewayCredentialBundleAccount(
            instanceId: trimmedInstanceID,
            stableID: stableID)
        let legacyAccount = self.legacyScopedGatewayCredentialBundleAccount(
            instanceId: trimmedInstanceID,
            stableID: stableID)
        let canonicalJSON = GenericPasswordKeychainStore.loadString(service: self.gatewayService, account: account)
        guard let json = canonicalJSON ?? GenericPasswordKeychainStore.loadString(
            service: self.gatewayService,
            account: legacyAccount),
            var bundle = try? JSONDecoder().decode(GatewayCredentialBundle.self, from: Data(json.utf8))
        else { return nil }
        guard let decodedStableID = GatewayStableIdentifier.exact(bundle.gatewayStableID),
              GatewayStableIdentifier.matches(decodedStableID, stableID)
        else { return nil }
        bundle.token = bundle.token?.trimmedNonEmpty
        bundle.bootstrapToken = bundle.bootstrapToken?.trimmedNonEmpty
        bundle.password = bundle.password?.trimmedNonEmpty
        if canonicalJSON == nil,
           let migratedData = try? JSONEncoder().encode(bundle),
           let migratedJSON = String(data: migratedData, encoding: .utf8),
           GenericPasswordKeychainStore.saveString(migratedJSON, service: self.gatewayService, account: account)
        {
            _ = GenericPasswordKeychainStore.delete(service: self.gatewayService, account: legacyAccount)
        }
        return bundle
    }

    private static func migrateGatewayCredentialBundleIfNeeded(instanceId: String) {
        let instanceID = instanceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !instanceID.isEmpty else { return }
        let legacyAccount = self.legacyGatewayCredentialBundleAccount(instanceId: instanceID)
        guard let json = GenericPasswordKeychainStore.loadString(service: self.gatewayService, account: legacyAccount),
              let legacy = try? JSONDecoder().decode(GatewayCredentialBundle.self, from: Data(json.utf8))
        else { return }
        guard let stableID = GatewayStableIdentifier.exact(legacy.gatewayStableID) else { return }
        let scopedAccount = self.gatewayCredentialBundleAccount(instanceId: instanceID, stableID: stableID)
        let scopedExists = GenericPasswordKeychainStore.loadString(
            service: self.gatewayService,
            account: scopedAccount) != nil
        guard scopedExists || GenericPasswordKeychainStore.saveString(
            json,
            service: self.gatewayService,
            account: scopedAccount)
        else { return }
        _ = GenericPasswordKeychainStore.delete(service: self.gatewayService, account: legacyAccount)
        self.deleteLegacyGatewayCredentials(instanceId: instanceID)
    }

    private static func deleteLegacyScopedCredentialBundleIfOwned(
        instanceId: String,
        stableID: String)
    {
        let account = self.legacyScopedGatewayCredentialBundleAccount(
            instanceId: instanceId,
            stableID: stableID)
        guard let json = GenericPasswordKeychainStore.loadString(service: self.gatewayService, account: account),
              let bundle = try? JSONDecoder().decode(GatewayCredentialBundle.self, from: Data(json.utf8)),
              GatewayStableIdentifier.matches(bundle.gatewayStableID, stableID)
        else { return }
        _ = GenericPasswordKeychainStore.delete(service: self.gatewayService, account: account)
    }

    private static func canSafelyReadLegacyRawStorageKey(_ stableID: String) -> Bool {
        // Legacy header/default records do not embed their owner. Only ASCII keys outside
        // the v2 namespace can be attributed without aliasing another owner's encoded key.
        !stableID.hasPrefix("v2.") && stableID.unicodeScalars.allSatisfy(\.isASCII)
    }

    private static func deleteLegacyGatewayCredentials(instanceId: String) {
        _ = GenericPasswordKeychainStore.delete(
            service: self.gatewayService,
            account: self.gatewayTokenAccount(instanceId: instanceId))
        _ = GenericPasswordKeychainStore.delete(
            service: self.gatewayService,
            account: self.gatewayBootstrapTokenAccount(instanceId: instanceId))
        _ = GenericPasswordKeychainStore.delete(
            service: self.gatewayService,
            account: self.gatewayPasswordAccount(instanceId: instanceId))
        _ = GenericPasswordKeychainStore.delete(
            service: self.gatewayService,
            account: "gateway-credential-metadata.\(instanceId)")
    }

    @discardableResult
    private static func ensureStableInstanceID() -> String {
        let defaults = UserDefaults.standard

        if let existing = defaults.string(forKey: self.instanceIdDefaultsKey)?.trimmedNonEmpty {
            if self.loadStableInstanceID() == nil {
                self.saveStableInstanceID(existing)
            }
            return existing
        }

        if let stored = self.loadStableInstanceID() {
            defaults.set(stored, forKey: self.instanceIdDefaultsKey)
            return stored
        }

        let fresh = UUID().uuidString
        self.saveStableInstanceID(fresh)
        defaults.set(fresh, forKey: self.instanceIdDefaultsKey)
        return fresh
    }

    private static func ensureGatewayStableID(defaultsKey: String, account: String) {
        let defaults = UserDefaults.standard
        let existing = GatewayStableIdentifier.exact(defaults.string(forKey: defaultsKey))
        let stored = GatewayStableIdentifier.exact(GenericPasswordKeychainStore.loadString(
            service: self.gatewayService,
            account: account))
        if let existing {
            if stored == nil {
                _ = GenericPasswordKeychainStore.saveString(existing, service: self.gatewayService, account: account)
            }
            return
        }
        if let stored {
            defaults.set(stored, forKey: defaultsKey)
        }
    }
}

extension GatewaySettingsStore {
    private static let selectedAgentDefaultsPrefix = "gateway.selectedAgentId."
    private static let focusedChatSessionDefaultsPrefix = "gateway.focusedChatSessionKey."

    private static let selectableAgentsPrefix = "gateway.selectableAgents."

    enum SelectableAgentRoster: Codable {
        case confirmed(profileID: String, credentialBinding: String, ids: [String])
        case connectionLocal(profileID: String?, credentialBinding: String?)
        case retired

        var owner: (profileID: String?, credentialBinding: String?)? {
            switch self {
            case let .confirmed(profileID, binding, _): (profileID, binding)
            case let .connectionLocal(profileID, binding): (profileID, binding)
            case .retired: nil
            }
        }
    }

    static func loadSelectableAgentRoster(stableID: String) -> SelectableAgentRoster? {
        guard let id = GatewayStableIdentifier.exact(stableID) else { return nil }
        let key = self.gatewayDefaultsKey(prefix: self.selectableAgentsPrefix, stableID: id)
        guard let value = UserDefaults.standard.object(forKey: key) else { return nil }
        guard let data = value as? Data,
              let roster = try? JSONDecoder().decode(SelectableAgentRoster.self, from: data)
        else {
            self.retireSelectableAgentRoster(stableID: id)
            return .retired
        }
        return roster
    }

    static func saveSelectableAgentRoster(_ roster: SelectableAgentRoster?, stableID: String) {
        guard let id = GatewayStableIdentifier.exact(stableID) else { return }
        let key = self.gatewayDefaultsKey(prefix: self.selectableAgentsPrefix, stableID: id)
        UserDefaults.standard.set(roster.flatMap { try? JSONEncoder().encode($0) }, forKey: key)
    }

    static func retireSelectableAgentRoster(stableID: String, removingOfflineData: Bool = false) {
        self.saveGatewaySelectedAgentId(stableID: stableID, agentId: nil)
        self.saveGatewayFocusedChatSessionKey(stableID: stableID, sessionKey: nil)
        self.saveSelectableAgentRoster(removingOfflineData ? nil : .retired, stableID: stableID)
    }

    static func loadGatewaySelectedAgentId(stableID: String) -> String? {
        self.loadGatewayDefault(prefix: self.selectedAgentDefaultsPrefix, stableID: stableID)
    }

    static func saveGatewaySelectedAgentId(stableID: String, agentId: String?) {
        self.saveGatewayDefault(agentId, prefix: self.selectedAgentDefaultsPrefix, stableID: stableID)
    }

    static func loadGatewayFocusedChatSessionKey(stableID: String) -> String? {
        self.loadGatewayDefault(prefix: self.focusedChatSessionDefaultsPrefix, stableID: stableID)
    }

    static func saveGatewayFocusedChatSessionKey(stableID: String, sessionKey: String?) {
        self.saveGatewayDefault(sessionKey, prefix: self.focusedChatSessionDefaultsPrefix, stableID: stableID)
    }
}

extension GatewaySettingsStore {
    /// Invalidates read-only UI projections after the registry owner commits a mutation.
    /// The notification's object is the committed active stable ID, or nil if there is none.
    static let gatewayRegistryDidChange = Notification.Name("GatewaySettingsStore.gatewayRegistryDidChange")

    static func clearGatewayRegistry() {
        let registryRemoved = GenericPasswordKeychainStore.delete(
            service: self.gatewayService,
            account: self.gatewayRegistryAccount)
        if registryRemoved {
            NotificationCenter.default.post(name: self.gatewayRegistryDidChange, object: nil)
        }
        _ = GenericPasswordKeychainStore.delete(
            service: self.gatewayService,
            account: self.lastGatewayConnectionAccount)
    }

    static func saveGatewayRegistry(_ registry: GatewayRegistry) -> Bool {
        self.saveGatewayRegistry(registry, ifChangedFrom: nil)
    }

    private static func saveGatewayRegistry(_ registry: GatewayRegistry, ifChangedFrom snapshot: String?) -> Bool {
        let normalized = self.normalizedGatewayRegistry(registry)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(normalized) else { return false }
        if let snapshot, snapshot.utf8.elementsEqual(data) { return true }

        let stored = GenericPasswordKeychainStore.loadString(
            service: self.gatewayService,
            account: self.gatewayRegistryAccount)
        if let stored {
            guard let existing = try? JSONDecoder().decode(GatewayRegistry.self, from: Data(stored.utf8)),
                  (1...2).contains(existing.version)
            else { return false }
        }
        if let stored, stored.utf8.elementsEqual(data) { return true }
        guard let json = String(data: data, encoding: .utf8),
              GenericPasswordKeychainStore.saveString(
                  json,
                  service: self.gatewayService,
                  account: self.gatewayRegistryAccount)
        else { return false }
        NotificationCenter.default.post(name: self.gatewayRegistryDidChange, object: normalized.activeStableID)
        return true
    }
}

extension GatewaySettingsStore {
    struct GatewayRegistryEntry: Codable, Equatable, Identifiable, Sendable {
        enum Kind: String, Codable, Sendable {
            case manual
            case discovered
        }

        var stableID: String
        var kind: Kind
        var name: String
        var host: String?
        var port: Int?
        var useTLS: Bool
        var contextPath: String?
        var accessOrigin: CloudflareAccessOrigin?
        /// User choice: operator sessions sign in as the Tailscale person instead of sending
        /// the shared Gateway token or password. Nil (off) keeps rows written by older apps unchanged.
        var personalTailscaleAuthentication: Bool?
        var lastConnectedAtMs: Int?

        init(
            stableID: String,
            kind: Kind,
            name: String,
            host: String?,
            port: Int?,
            useTLS: Bool,
            contextPath: String? = nil,
            accessOrigin: CloudflareAccessOrigin? = nil,
            lastConnectedAtMs: Int?)
        {
            self.stableID = stableID
            self.kind = kind
            self.name = name
            self.host = host
            self.port = port
            self.useTLS = useTLS
            self.contextPath = contextPath
            self.accessOrigin = accessOrigin
            self.lastConnectedAtMs = lastConnectedAtMs
        }

        var id: GatewayStableIdentifier.Key {
            GatewayStableIdentifier.Key(self.stableID)
        }

        static func == (lhs: Self, rhs: Self) -> Bool {
            GatewayStableIdentifier.matches(lhs.stableID, rhs.stableID) &&
                lhs.kind == rhs.kind &&
                lhs.name == rhs.name &&
                lhs.host == rhs.host &&
                lhs.port == rhs.port &&
                lhs.useTLS == rhs.useTLS &&
                lhs.contextPath == rhs.contextPath &&
                lhs.accessOrigin == rhs.accessOrigin &&
                lhs.personalTailscaleAuthentication == rhs.personalTailscaleAuthentication &&
                lhs.lastConnectedAtMs == rhs.lastConnectedAtMs
        }
    }

    @discardableResult
    static func completeGatewayCredentialHandoff(
        instanceId: String,
        gatewayStableID: String,
        deleteCredentialBundle: (String, String) -> Result<
            Void,
            GenericPasswordKeychainStore.MutationError,
        > = { service, account in
            GenericPasswordKeychainStore.deleteResult(service: service, account: account)
        }) throws -> Bool
    {
        let stableID = self.authenticationOwnerID(routeStableID: gatewayStableID)
        guard let bundle = self.loadGatewayCredentialBundle(
            instanceId: instanceId,
            gatewayStableID: stableID),
            bundle.suppressStoredDeviceAuth
        else { return false }
        // Device-token issuance and bootstrap consumption are one durable handoff. A relaunch
        // must never observe a spent bootstrap token while stored device auth remains disabled.
        var completedBundle = bundle
        completedBundle.suppressStoredDeviceAuth = false
        completedBundle.bootstrapToken = nil
        let trimmedInstanceID = instanceId.trimmingCharacters(in: .whitespacesAndNewlines)
        let account = self.gatewayCredentialBundleAccount(
            instanceId: trimmedInstanceID,
            stableID: stableID)
        try self.saveGatewayCredentialBundle(completedBundle, account: account)
        self.deleteLegacyScopedCredentialBundleIfOwned(
            instanceId: trimmedInstanceID,
            stableID: stableID)
        self.deleteLegacyGatewayCredentials(instanceId: trimmedInstanceID)

        guard !completedBundle.hasCredentials else { return true }
        switch deleteCredentialBundle(self.gatewayService, account) {
        case .success:
            return true
        case let .failure(error):
            // Deletion is cleanup after the atomic overwrite. Only continue when readback
            // proves that no bootstrap or shared credential survived in the retained item.
            guard let retained = self.loadGatewayCredentialBundle(
                instanceId: trimmedInstanceID,
                gatewayStableID: stableID),
                !retained.hasCredentials,
                !retained.suppressStoredDeviceAuth
            else {
                throw GatewayCredentialPersistenceError.keychain(error)
            }
            GatewayDiagnostics.log("gateway credential cleanup deferred: \(error.localizedDescription)")
            return true
        }
    }

    private static func persistGatewayCredentials(
        token: String?,
        bootstrapToken: String?,
        password: String?,
        gatewayStableID: String,
        suppressStoredDeviceAuth: Bool,
        instanceId: String) throws
    {
        let stableID = self.authenticationOwnerID(routeStableID: gatewayStableID)
        let trimmedInstanceID = instanceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !stableID.isEmpty, !trimmedInstanceID.isEmpty else {
            throw GatewayCredentialPersistenceError.invalidOwner
        }
        let bundle = GatewayCredentialBundle(
            gatewayStableID: stableID,
            suppressStoredDeviceAuth: suppressStoredDeviceAuth,
            token: token?.trimmedNonEmpty,
            bootstrapToken: bootstrapToken?.trimmedNonEmpty,
            password: password?.trimmedNonEmpty)
        let account = self.gatewayCredentialBundleAccount(
            instanceId: trimmedInstanceID,
            stableID: stableID)
        if bundle.hasCredentials || suppressStoredDeviceAuth {
            try self.saveGatewayCredentialBundle(bundle, account: account)
        } else {
            switch GenericPasswordKeychainStore.deleteResult(service: self.gatewayService, account: account) {
            case .success:
                break
            case let .failure(error):
                guard GenericPasswordKeychainStore.loadString(service: self.gatewayService, account: account) == nil
                else {
                    throw GatewayCredentialPersistenceError.keychain(error)
                }
            }
        }
        self.deleteLegacyScopedCredentialBundleIfOwned(
            instanceId: trimmedInstanceID,
            stableID: stableID)
        self.deleteLegacyGatewayCredentials(instanceId: trimmedInstanceID)
    }

    private static func saveGatewayCredentialBundle(
        _ bundle: GatewayCredentialBundle,
        account: String) throws
    {
        guard let data = try? JSONEncoder().encode(bundle),
              let json = String(data: data, encoding: .utf8)
        else {
            throw GatewayCredentialPersistenceError.encodingFailed
        }
        do {
            try GenericPasswordKeychainStore.saveStringResult(
                json,
                service: self.gatewayService,
                account: account).get()
        } catch {
            throw GatewayCredentialPersistenceError.keychain(error)
        }
    }
}

enum GatewayDiagnostics {
    struct ScopedLogger {
        private let prefix: String

        fileprivate init(prefix: String) {
            self.prefix = prefix
        }

        func stage(_ message: String) {
            GatewayDiagnostics.log("\(self.prefix): \(GatewayDiagnostics.sanitizeScopedMessage(message))")
        }

        func skipped(_ reason: String) {
            self.stage("registration skipped reason=\(reason)")
        }

        func failed(_ stage: String, error: Error) {
            let nsError = error as NSError
            let errorType = String(reflecting: type(of: error))
            self
                .stage(
                    "\(stage) failed errorType=\(errorType) domain=\(nsError.domain) code=\(nsError.code)")
        }
    }

    private static let logger = Logger(subsystem: "ai.openclawfoundation.app", category: "GatewayDiag")
    private static let queue = DispatchQueue(label: "ai.openclawfoundation.app.gateway.diagnostics")
    private static let maxLogBytes: Int64 = 512 * 1024
    private static let keepLogBytes: Int64 = 256 * 1024
    private static let logSizeCheckEveryWrites = 50
    private static let logWritesSinceCheck = OSAllocatedUnfairLock(initialState: 0)
    private static let maxScopedMessageCharacters = 320

    /// Keep relay diagnostics stage-based. Push tokens, relay grants, proofs,
    /// receipts, signed payloads, and handles must never enter this cache log.
    static let pushRelay = ScopedLogger(prefix: "push relay")

    private static func sanitizeScopedMessage(_ value: String) -> String {
        let collapsed = value
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\t", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard collapsed.count > self.maxScopedMessageCharacters else {
            return collapsed
        }
        let end = collapsed.index(collapsed.startIndex, offsetBy: self.maxScopedMessageCharacters)
        return String(collapsed[..<end]) + "..."
    }

    private static func isoTimestamp(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }

    private static var fileURL: URL? {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?
            .appendingPathComponent("openclaw-gateway.log")
    }

    private static func truncateLogIfNeeded(url: URL) {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let sizeNumber = attrs[.size] as? NSNumber
        else { return }
        let size = sizeNumber.int64Value
        guard size > self.maxLogBytes else { return }

        do {
            let handle = try FileHandle(forReadingFrom: url)
            defer { try? handle.close() }

            let start = max(Int64(0), size - self.keepLogBytes)
            try handle.seek(toOffset: UInt64(start))
            var tail = try handle.readToEnd() ?? Data()

            // If we truncated mid-line, drop the first partial line so logs remain readable.
            if start > 0, let nl = tail.firstIndex(of: 10) {
                let next = tail.index(after: nl)
                if next < tail.endIndex {
                    tail = tail.suffix(from: next)
                } else {
                    tail = Data()
                }
            }

            try tail.write(to: url, options: .atomic)
        } catch {
            // Best-effort only.
        }
    }

    private static func appendToLog(url: URL, data: Data) {
        if FileManager.default.fileExists(atPath: url.path) {
            if let handle = try? FileHandle(forWritingTo: url) {
                defer { try? handle.close() }
                _ = try? handle.seekToEnd()
                try? handle.write(contentsOf: data)
            }
        } else {
            try? data.write(to: url, options: .atomic)
        }
    }

    private static func applyFileProtection(url: URL) {
        try? FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: url.path)
    }

    static func bootstrap() {
        let date = Date()
        self.queue.async {
            guard let url = fileURL else { return }
            self.truncateLogIfNeeded(url: url)
            let timestamp = self.isoTimestamp(date)
            let line = "[\(timestamp)] gateway diagnostics started\n"
            self.appendToLog(url: url, data: Data(line.utf8))
            self.applyFileProtection(url: url)
        }
    }

    static func log(_ message: String) {
        // Developer log transport can block; preserve occurrence time without blocking callers.
        let date = Date()
        self.queue.async {
            let line = "[\(self.isoTimestamp(date))] \(message)"
            self.logger.info("\(line, privacy: .public)")
            guard let url = fileURL else { return }
            let shouldTruncate = self.logWritesSinceCheck.withLock { count in
                count += 1
                if count >= self.logSizeCheckEveryWrites {
                    count = 0
                    return true
                }
                return false
            }
            if shouldTruncate {
                self.truncateLogIfNeeded(url: url)
            }
            let entry = line + "\n"
            self.appendToLog(url: url, data: Data(entry.utf8))
        }
    }
}
