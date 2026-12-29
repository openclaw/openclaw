import CoreFoundation
import CryptoKit
import Darwin
import Foundation
import OpenClawProtocol

enum OpenClawConfigFile {
    private struct ConfigReadIdentity: Equatable {
        let path: String
        let data: Data
        let modificationTimeMs: Double?
        let creationTimeMs: Double?
        let systemNumber: String?
        let fileNumber: String?
        let mode: Int?
        let linkCount: Int?
        let ownerID: Int?
        let groupID: Int?
    }

    private static let logger = Logger(subsystem: "ai.openclaw", category: "config")
    private static let configAuditFileName = "config-audit.jsonl"
    private static let fileLock = NSRecursiveLock()
    private struct ConfigHealthEntry {
        let lastKnownGood: [String: Any]
        var lastObservedSuspiciousSignature: String?
    }

    private nonisolated(unsafe) static var configHealthEntries: [String: ConfigHealthEntry] = [:]
    /// Config reads are serialized by fileLock. Keep only the latest canonical
    /// identity so polling callers do not rebuild the same forensic fingerprint.
    private nonisolated(unsafe) static var lastObservedConfigRead: ConfigReadIdentity?
    #if DEBUG
    private nonisolated(unsafe) static var configObservationCount = 0
    #endif

    #if DEBUG
    static func withTestingFileLock<T>(_ body: () throws -> T) rethrows -> T {
        try self.fileLock.withLock(body)
    }

    static func testingConfigObservationCount() -> Int {
        self.fileLock.withLock { self.configObservationCount }
    }
    #endif

    static func loadDict() -> [String: Any] {
        self.loadDictIfReadable() ?? [:]
    }

    /// A missing file is an empty config; an existing unreadable or invalid file is not.
    static func loadDictIfReadable() -> [String: Any]? {
        self.fileLock.withLock { self.readConfig().root }
    }

    private static func readConfig() -> (root: [String: Any]?, isMissing: Bool) {
        let url = OpenClawPaths.configURL
        var info = stat()
        if lstat(url.path, &info) != 0 {
            return errno == ENOENT ? ([:], true) : (nil, false)
        }
        do {
            let data = try Data(contentsOf: url)
            guard let root = self.parseConfigData(data) else {
                self.observeConfigRead(data: data, root: nil, configURL: url)
                self.logger.warning("config JSON root invalid")
                return (nil, false)
            }
            self.observeConfigRead(data: data, root: root, configURL: url)
            return (root, false)
        } catch {
            self.logger.warning("config read failed: \(error.localizedDescription)")
            return (nil, false)
        }
    }

    @MainActor
    static func restoreMissingConfigFromBackup(
        accepts: @MainActor (URL) async throws -> Bool) async throws -> Bool
    {
        let url = OpenClawPaths.configURL
        let backup = url.appendingPathExtension("bak")
        guard !ProcessInfo.processInfo.isNixMode || ProcessInfo.processInfo.isRunningTests,
              self.fileLock.withLock({ self.readConfig().isMissing }),
              let data = try? Data(contentsOf: backup),
              let gatewayMode = self.gatewayMode(self.parseConfigData(data))
        else { return false }
        guard let candidate = try? self.stageConfig(data, for: url) else { throw self.preparationError }
        defer { try? FileManager.default.removeItem(at: candidate) }
        do {
            guard try await accepts(candidate) else { return false }
        } catch let error as GatewayHostingError {
            throw GatewayHostingError(message: "Could not check the Gateway configuration backup. " +
                "Retry setup, or move \(backup.path) to another folder to start with new settings. " +
                error.localizedDescription)
        }
        return try self.fileLock.withLock {
            guard let isPublished = try? self.publishNewConfig(candidate, at: url) else { throw self.preparationError }
            if isPublished {
                self.appendConfigWriteAudit(
                    fields: [
                        "result": "success",
                        "configPath": url.path,
                        "existsBefore": false,
                        "nextBytes": data.count,
                        "gatewayModeAfter": gatewayMode,
                        "restoredFromBackup": true,
                        "restoredBackupPath": backup.path,
                    ],
                    nextAttributes: try? FileManager().attributesOfItem(atPath: url.path))
            }
            return isPublished
        }
    }

    private static var preparationError: GatewayHostingError {
        GatewayHostingError(message: "Could not prepare the local Gateway configuration. " +
            "Check that \(OpenClawPaths.configURL.path) is writable, then retry setup.")
    }

    static func prepareAppHostedGatewayConfig(
        environment: [String: String],
        initializeLocalGatewayMode: Bool) throws
    {
        try self.fileLock.withLock {
            let (root, isMissing) = self.readConfig()
            let files = AppHostedGatewayAuth.trustedDotEnvURLs(environment: environment)
                .map { $0.map(self.readAuthDotEnv) } ?? [.unreadable]
            let decision = AppHostedGatewayAuth.decision(
                root: root, environment: environment, trustedDotEnvFiles: files)
            let createsLocalGateway = isMissing && initializeLocalGatewayMode
            guard decision == .persist || createsLocalGateway else { return }
            var output = root ?? [:]
            if decision == .persist {
                output = try AppHostedGatewayAuth.persisting(token: AppHostedGatewayAuth.generateToken(), in: output)
            }
            if createsLocalGateway {
                var gateway = output["gateway"] as? [String: Any] ?? [:]
                gateway["mode"] = "local"
                output["gateway"] = gateway
            }
            guard self.saveDict(
                output,
                preserveExistingKeys: true,
                allowGatewayAuthMutation: decision == .persist,
                createOnly: isMissing)
            else { throw self.preparationError }
        }
    }

    private static func readAuthDotEnv(_ url: URL) -> AppHostedGatewayAuth.DotEnvFile {
        var info = stat()
        if lstat(url.path, &info) != 0 { return errno == ENOENT ? .missing : .unreadable }
        guard stat(url.path, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else { return .unreadable }
        do {
            let handle = try FileHandle(forReadingFrom: url)
            defer { try? handle.close() }
            // Match the Gateway's 1 MiB bound; anything we cannot inspect keeps existing auth.
            let data = try handle.read(upToCount: 1024 * 1024 + 1) ?? Data()
            guard data.count <= 1024 * 1024,
                  let contents = String(data: data, encoding: .utf8)
            else { return .unreadable }
            return .contents(contents)
        } catch {
            return .unreadable
        }
    }

    @discardableResult
    static func saveDict(
        _ dict: [String: Any],
        preserveExistingKeys: Bool = false,
        allowGatewayAuthMutation: Bool = false,
        allowGatewayModeRemoval: Bool = false,
        createOnly: Bool = false)
        -> Bool
    {
        self.fileLock.withLock {
            // Nix mode disables config writes in production, but tests rely on saving temp configs.
            if ProcessInfo.processInfo.isNixMode, !ProcessInfo.processInfo.isRunningTests {
                return false
            }
            let url = OpenClawPaths.configURL
            var pathInfo = stat()
            let configMissing: Bool
            if lstat(url.path, &pathInfo) == 0 {
                configMissing = false
            } else {
                guard errno == ENOENT else {
                    self.logger.error("Cannot inspect configuration before saving")
                    return false
                }
                configMissing = true
            }
            if createOnly, !configMissing { return true }
            let previousData: Data?
            if configMissing {
                previousData = nil
            } else {
                do {
                    previousData = try Data(contentsOf: url)
                } catch {
                    self.logger.error("Cannot read existing configuration before saving")
                    return false
                }
            }
            let previousRoot = previousData.flatMap { self.parseConfigData($0) }
            let previousBytes = previousData?.count
            let previousAttributes = try? FileManager().attributesOfItem(atPath: url.path)
            let hadMetaBefore = self.hasMeta(previousRoot)
            let gatewayModeBefore = self.gatewayMode(previousRoot)

            var output = if preserveExistingKeys, let previousRoot {
                self.mergeExistingConfig(previousRoot, overridingWith: dict)
            } else {
                dict
            }
            let preservedGatewayAuth = self.preserveGatewayAuthIfNeeded(
                previousRoot: previousRoot,
                output: &output,
                allowGatewayAuthMutation: allowGatewayAuthMutation)
            // Existing files retain their authored or legacy catalog preferences.
            if configMissing {
                guard self.initializeNativeSessionCatalogPreferences(&output) else { return false }
            }
            self.stampMeta(&output)

            do {
                let data = try JSONSerialization.data(withJSONObject: output, options: [.prettyPrinted, .sortedKeys])
                let nextBytes = data.count
                let gatewayModeAfter = self.gatewayMode(output)
                var suspicious = self.configWriteSuspiciousReasons(
                    previousBytes: previousBytes,
                    nextBytes: nextBytes,
                    hadMetaBefore: hadMetaBefore,
                    gatewayModeBefore: gatewayModeBefore,
                    gatewayModeAfter: gatewayModeAfter)
                if preservedGatewayAuth {
                    suspicious.append("gateway-auth-preserved")
                }
                let blocking = suspicious.filter {
                    $0.hasPrefix("size-drop:") || ($0 == "gateway-mode-removed" && !allowGatewayModeRemoval)
                }
                var auditFields: [String: Any] = [
                    "configPath": url.path,
                    "existsBefore": previousData != nil,
                    "previousBytes": previousBytes ?? NSNull(),
                    "nextBytes": nextBytes,
                    "previousDev": self.fileSystemNumber(previousAttributes?[.systemNumber]) ?? NSNull(),
                    "previousIno": self.fileSystemNumber(previousAttributes?[.systemFileNumber]) ?? NSNull(),
                    "previousMode": self.posixMode(previousAttributes?[.posixPermissions]) ?? NSNull(),
                    "previousNlink": self.fileAttributeInt(previousAttributes?[.referenceCount]) ?? NSNull(),
                    "previousUid": self.fileAttributeInt(previousAttributes?[.ownerAccountID]) ?? NSNull(),
                    "previousGid": self.fileAttributeInt(previousAttributes?[.groupOwnerAccountID]) ?? NSNull(),
                    "hasMetaBefore": hadMetaBefore,
                    "hasMetaAfter": self.hasMeta(output),
                    "gatewayModeBefore": gatewayModeBefore ?? NSNull(),
                    "gatewayModeAfter": gatewayModeAfter ?? NSNull(),
                    "preservedGatewayAuth": preservedGatewayAuth,
                    "suspicious": suspicious,
                ]
                if !blocking.isEmpty {
                    let rejectedPath = self.persistRejectedConfigWrite(data: data, configURL: url)
                    self.logger.warning("config write rejected (\(blocking.joined(separator: ", "))) at \(url.path)")
                    auditFields["result"] = "rejected"
                    auditFields["blocking"] = blocking
                    auditFields["rejectedPath"] = rejectedPath ?? NSNull()
                    self.appendConfigWriteAudit(fields: auditFields, nextAttributes: nil)
                    return false
                }
                try FileManager().createDirectory(
                    at: url.deletingLastPathComponent(),
                    withIntermediateDirectories: true)
                if createOnly {
                    let staged = try self.stageConfig(data, for: url)
                    defer { try? FileManager.default.removeItem(at: staged) }
                    guard try self.publishNewConfig(staged, at: url) else { return true }
                } else {
                    try data.write(to: url, options: [.atomic])
                }
                let nextAttributes = try? FileManager().attributesOfItem(atPath: url.path)
                if !suspicious.isEmpty {
                    self.logger.warning("config write anomaly (\(suspicious.joined(separator: ", "))) at \(url.path)")
                }
                auditFields["result"] = "success"
                self.appendConfigWriteAudit(fields: auditFields, nextAttributes: nextAttributes)
                self.observeConfigRead(data: data, root: output, configURL: url)
                return true
            } catch {
                self.logger.error("config save failed: \(error.localizedDescription)")
                self.appendConfigAudit(event: "config.write", fields: [
                    "result": "failed",
                    "configPath": url.path,
                    "existsBefore": previousData != nil,
                    "previousBytes": previousBytes ?? NSNull(),
                    "nextBytes": NSNull(),
                    "hasMetaBefore": hadMetaBefore,
                    "hasMetaAfter": self.hasMeta(output),
                    "gatewayModeBefore": gatewayModeBefore ?? NSNull(),
                    "gatewayModeAfter": self.gatewayMode(output) ?? NSNull(),
                    "preservedGatewayAuth": preservedGatewayAuth,
                    "suspicious": preservedGatewayAuth ? ["gateway-auth-preserved"] : [],
                    "error": error.localizedDescription,
                ])
                return false
            }
        }
    }

    private static func stageConfig(_ data: Data, for url: URL) throws -> URL {
        let staged = url.deletingLastPathComponent().appendingPathComponent(".openclaw-config-\(UUID())")
        guard FileManager.default.createFile(
            atPath: staged.path, contents: data, attributes: [.posixPermissions: 0o600])
        else { throw CocoaError(.fileWriteUnknown) }
        return staged
    }

    private static func publishNewConfig(_ staged: URL, at url: URL) throws -> Bool {
        if renamex_np(staged.path, url.path, UInt32(RENAME_EXCL)) == 0 { return true }
        let code = errno
        if code == EEXIST { return false }
        guard code == ENOTSUP else { throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO) }
        do {
            try Data(contentsOf: staged).write(to: url, options: [.withoutOverwriting])
            return true
        } catch CocoaError.fileWriteFileExists {
            return false
        }
    }

    static func gatewayUpdateChannel() -> String? {
        let root = self.loadDict()
        let update = root["update"] as? [String: Any]
        return self.normalizedGatewayUpdateChannel(update?["channel"] as? String)
    }

    static func normalizedGatewayUpdateChannel(_ channel: String?) -> String? {
        channel?.nonEmpty?.lowercased()
    }

    /// Beta macOS builds wrote this retired key after core moved it to SQLite.
    /// Repair only that app-owned shape before local Gateway validation can reject it.
    static func migrateRetiredAppMetadataForGatewayStart() -> Bool {
        self.fileLock.withLock {
            let root = self.loadDict()
            guard let meta = root["meta"] as? [String: Any],
                  meta.keys.contains("lastTouchedAt")
            else {
                return true
            }
            self.logger.notice("removing retired app-written config metadata before Gateway start")
            return self.saveDict(root)
        }
    }
}

extension OpenClawConfigFile {
    private static func normalizedPluginConfigId(_ value: Any?) -> String? {
        (value as? String)?.nonEmpty?.lowercased()
    }

    private static func literalBoolean(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber,
              CFGetTypeID(number) == CFBooleanGetTypeID()
        else { return nil }
        return number.boolValue
    }

    static func pluginEntry(_ pluginId: String, root: [String: Any]? = nil) -> [String: Any]? {
        let root = root ?? self.loadDict()
        guard let pluginId = normalizedPluginConfigId(pluginId) else { return nil }
        guard let plugins = root["plugins"] as? [String: Any],
              let entries = plugins["entries"] as? [String: Any]
        else { return nil }
        let matches = entries.filter { key, _ in
            self.normalizedPluginConfigId(key) == pluginId
        }
        // Core merges normalized aliases in source order. JSON dictionaries do not
        // expose a portable source-order contract here, so ambiguous aliases fail closed.
        guard matches.count == 1 else { return nil }
        return matches.first?.value as? [String: Any]
    }

    /// Mirrors configured-root activation for bundled plugins: a declared config path may
    /// activate the plugin unless global policy, an entry opt-out, or deny disables it.
    static func configuredBundledPluginAllowed(
        _ pluginId: String,
        root: [String: Any]? = nil) -> Bool
    {
        let root = root ?? self.loadDict()
        return self.pluginEntry(pluginId, root: root) != nil &&
            self.defaultEnabledBundledPluginAllowed(pluginId, root: root)
    }

    /// Mirrors Gateway startup policy for a bundled plugin that is enabled by default.
    /// An absent entry stays enabled; global policy, deny, allow, or an entry opt-out can block it.
    static func defaultEnabledBundledPluginAllowed(
        _ pluginId: String,
        root: [String: Any]? = nil) -> Bool
    {
        let root = root ?? self.loadDict()
        guard let pluginId = normalizedPluginConfigId(pluginId) else { return false }
        let plugins = root["plugins"] as? [String: Any] ?? [:]
        if let enabled = plugins["enabled"], literalBoolean(enabled) != true {
            return false
        }
        let entries = plugins["entries"] as? [String: Any] ?? [:]
        let matches = entries.filter { key, _ in
            self.normalizedPluginConfigId(key) == pluginId
        }
        // The Gateway normalizes entry ids before merging them. Swift dictionaries do not
        // preserve that source ordering, so aliases and malformed matching entries fail closed.
        guard matches.count <= 1 else { return false }
        if let rawEntry = matches.first?.value {
            guard let entry = rawEntry as? [String: Any] else { return false }
            if let enabled = entry["enabled"], literalBoolean(enabled) != true {
                return false
            }
        }

        let deny = (plugins["deny"] as? [Any] ?? []).compactMap(self.normalizedPluginConfigId)
        if deny.contains(pluginId) {
            return false
        }

        let allow = (plugins["allow"] as? [Any] ?? []).compactMap(self.normalizedPluginConfigId)
        return allow.isEmpty || allow.contains(pluginId)
    }

    static func gatewayPort(root: [String: Any] = OpenClawConfigFile.loadDict()) -> Int? {
        guard let gateway = root["gateway"] as? [String: Any] else { return nil }
        if let number = gateway["port"] as? NSNumber, number.intValue > 0 {
            return number.intValue
        }
        if let raw = gateway["port"] as? String,
           let parsed = Int(raw.trimmingCharacters(in: .whitespacesAndNewlines)),
           parsed > 0
        {
            return parsed
        }
        return nil
    }

    static func canonicalHostForComparison(_ raw: String?) -> String? {
        guard var host = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !host.isEmpty
        else {
            return nil
        }
        host = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        while host.hasSuffix(".") {
            host.removeLast()
        }
        return host.isEmpty ? nil : host
    }

    private static func parseConfigData(_ data: Data) -> [String: Any]? {
        if let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            return root
        }
        let decoder = JSONDecoder()
        decoder.allowsJSON5 = true
        if let decoded = try? decoder.decode([String: AnyCodable].self, from: data) {
            return decoded.mapValues { $0.foundationValue }
        }
        return nil
    }

    private struct NativeSessionCatalog: Decodable {
        let pluginId: String
    }

    private static func initializeNativeSessionCatalogPreferences(_ root: inout [String: Any]) -> Bool {
        let bundle: Bundle? = if Bundle.main.bundleURL.pathExtension == "app" {
            Bundle.main.resourceURL
                .map { $0.appendingPathComponent("OpenClaw_OpenClaw.bundle") }
                .flatMap(Bundle.init(url:))
        } else {
            Bundle.module
        }
        guard let url = bundle?.url(forResource: "NativeSessionCatalogs", withExtension: "json"),
              let data = try? Data(contentsOf: url),
              let catalogs = try? JSONDecoder().decode([NativeSessionCatalog].self, from: data),
              catalogs.allSatisfy({ !$0.pluginId.isEmpty })
        else {
            self.logger.error("Cannot create configuration: native conversation privacy defaults are missing")
            return false
        }
        var plugins = root["plugins"] as? [String: Any] ?? [:]
        var entries = plugins["entries"] as? [String: Any] ?? [:]
        for catalog in catalogs {
            var entry = entries[catalog.pluginId] as? [String: Any] ?? [:]
            var config = entry["config"] as? [String: Any] ?? [:]
            var sessionCatalog = config["sessionCatalog"] as? [String: Any] ?? [:]
            if sessionCatalog["enabled"] == nil {
                sessionCatalog["enabled"] = false
                config["sessionCatalog"] = sessionCatalog
                entry["config"] = config
                entries[catalog.pluginId] = entry
            }
        }
        plugins["entries"] = entries
        root["plugins"] = plugins
        return true
    }

    private static func stampMeta(_ root: inout [String: Any]) {
        var meta = root["meta"] as? [String: Any] ?? [:]
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "macos-app"
        meta["lastTouchedVersion"] = version
        // Machine-state timestamps moved to SQLite. Keeping this retired config key makes the
        // matching CLI reject the app's config before the Gateway can start.
        meta.removeValue(forKey: "lastTouchedAt")
        root["meta"] = meta
    }

    private static func hasMeta(_ root: [String: Any]?) -> Bool {
        root?["meta"] is [String: Any]
    }

    private static func gatewayMode(_ root: [String: Any]?) -> String? {
        guard let gateway = root?["gateway"] as? [String: Any],
              let mode = gateway["mode"] as? String
        else { return nil }
        return mode.nonEmpty
    }

    private static func mergeExistingConfig(
        _ existing: [String: Any],
        overridingWith next: [String: Any]) -> [String: Any]
    {
        var merged = existing
        for (key, value) in next {
            if let nextDict = value as? [String: Any],
               let existingDict = merged[key] as? [String: Any]
            {
                merged[key] = self.mergeExistingConfig(existingDict, overridingWith: nextDict)
            } else {
                merged[key] = value
            }
        }
        return merged
    }

    private static func preserveGatewayAuthIfNeeded(
        previousRoot: [String: Any]?,
        output: inout [String: Any],
        allowGatewayAuthMutation: Bool) -> Bool
    {
        guard !allowGatewayAuthMutation,
              let previousGateway = previousRoot?["gateway"] as? [String: Any],
              let previousAuth = previousGateway["auth"] as? [String: Any]
        else {
            return false
        }
        var gateway = output["gateway"] as? [String: Any] ?? [:]
        let changed = (gateway["auth"] as? [String: Any]).map {
            !NSDictionary(dictionary: $0).isEqual(NSDictionary(dictionary: previousAuth))
        } ?? true
        gateway["auth"] = previousAuth
        output["gateway"] = gateway
        return changed
    }

    private static func configWriteSuspiciousReasons(
        previousBytes: Int?,
        nextBytes: Int,
        hadMetaBefore: Bool,
        gatewayModeBefore: String?,
        gatewayModeAfter: String?) -> [String]
    {
        guard let previousBytes else { return [] }
        var reasons: [String] = []
        if previousBytes >= 512, nextBytes < previousBytes / 2 {
            reasons.append("size-drop:\(previousBytes)->\(nextBytes)")
        }
        if !hadMetaBefore {
            reasons.append("missing-meta-before-write")
        }
        if gatewayModeBefore != nil, gatewayModeAfter == nil {
            reasons.append("gateway-mode-removed")
        }
        return reasons
    }

    private static func isUpdateChannelOnlyRoot(_ root: [String: Any]) -> Bool {
        guard root.count == 1, let update = root["update"] as? [String: Any] else { return false }
        return update.count == 1 && update["channel"] is String
    }

    private static func fileTimestampMs(_ value: Any?) -> Double? {
        guard let date = value as? Date else { return nil }
        return date.timeIntervalSince1970 * 1000
    }

    private static func fileAttributeInt(_ value: Any?) -> Int? {
        (value as? NSNumber)?.intValue
    }

    private static func fileSystemNumber(_ value: Any?) -> String? {
        (value as? NSNumber)?.stringValue
    }

    private static func posixMode(_ value: Any?) -> Int? {
        guard let mode = fileAttributeInt(value) else { return nil }
        return mode & 0o777
    }

    private static func configFingerprint(
        root: [String: Any]?,
        identity: ConfigReadIdentity,
        observedAt: String) -> [String: Any]
    {
        [
            "hash": SHA256.hash(data: identity.data).compactMap { String(format: "%02x", $0) }.joined(),
            "bytes": identity.data.count,
            "mtimeMs": identity.modificationTimeMs ?? NSNull(),
            "ctimeMs": identity.creationTimeMs ?? NSNull(),
            "dev": identity.systemNumber ?? NSNull(),
            "ino": identity.fileNumber ?? NSNull(),
            "mode": identity.mode ?? NSNull(),
            "nlink": identity.linkCount ?? NSNull(),
            "uid": identity.ownerID ?? NSNull(),
            "gid": identity.groupID ?? NSNull(),
            "hasMeta": self.hasMeta(root),
            "gatewayMode": self.gatewayMode(root) ?? NSNull(),
            "observedAt": observedAt,
        ]
    }

    private static func configReadIdentity(data: Data, configURL: URL) -> ConfigReadIdentity {
        let attributes = try? FileManager.default.attributesOfItem(atPath: configURL.path)
        return ConfigReadIdentity(
            path: configURL.path,
            data: data,
            modificationTimeMs: self.fileTimestampMs(attributes?[.modificationDate]),
            creationTimeMs: self.fileTimestampMs(attributes?[.creationDate]),
            systemNumber: self.fileSystemNumber(attributes?[.systemNumber]),
            fileNumber: self.fileSystemNumber(attributes?[.systemFileNumber]),
            mode: self.posixMode(attributes?[.posixPermissions]),
            linkCount: self.fileAttributeInt(attributes?[.referenceCount]),
            ownerID: self.fileAttributeInt(attributes?[.ownerAccountID]),
            groupID: self.fileAttributeInt(attributes?[.groupOwnerAccountID]))
    }

    private static func observeSuspiciousReasons(
        root: [String: Any]?,
        bytes: Int,
        lastKnownGood: [String: Any]?) -> [String]
    {
        guard let lastKnownGood else { return [] }
        var reasons: [String] = []
        if let previousBytes = lastKnownGood["bytes"] as? Int,
           previousBytes >= 512,
           bytes < previousBytes / 2
        {
            reasons.append("size-drop-vs-last-good:\(previousBytes)->\(bytes)")
        }
        if (lastKnownGood["hasMeta"] as? Bool) == true, !self.hasMeta(root) {
            reasons.append("missing-meta-vs-last-good")
        }
        if (lastKnownGood["gatewayMode"] as? String) != nil, self.gatewayMode(root) == nil {
            reasons.append("gateway-mode-missing-vs-last-good")
        }
        if let root, (lastKnownGood["gatewayMode"] as? String) != nil, isUpdateChannelOnlyRoot(root) {
            reasons.append("update-channel-only-root")
        }
        return reasons
    }

    private static func readConfigFingerprint(at url: URL) -> [String: Any]? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        let root = self.parseConfigData(data)
        return self.configFingerprint(
            root: root,
            identity: self.configReadIdentity(data: data, configURL: url),
            observedAt: ISO8601DateFormatter().string(from: Date()))
    }

    private static func configTimestampToken(_ timestamp: String) -> String {
        timestamp.replacingOccurrences(of: ":", with: "-")
            .replacingOccurrences(of: ".", with: "-")
    }

    private static func persistClobberedSnapshot(data: Data, configURL: URL, observedAt: String) -> String? {
        let url = configURL.deletingLastPathComponent()
            .appendingPathComponent("\(configURL.lastPathComponent).clobbered.\(self.configTimestampToken(observedAt))")
        guard !FileManager().fileExists(atPath: url.path) else { return url.path }
        do {
            try data.write(to: url, options: [])
            return url.path
        } catch {
            return nil
        }
    }

    private static func persistRejectedConfigWrite(data: Data, configURL: URL) -> String? {
        let timestamp = ISO8601DateFormatter().string(from: Date())
        let url = configURL.deletingLastPathComponent()
            .appendingPathComponent("\(configURL.lastPathComponent).rejected.\(self.configTimestampToken(timestamp))")
        let fileManager = FileManager()
        let privatePermissions: NSNumber = 0o600
        if fileManager.fileExists(atPath: url.path) {
            try? fileManager.setAttributes([.posixPermissions: privatePermissions], ofItemAtPath: url.path)
            return url.path
        }
        guard fileManager.createFile(
            atPath: url.path,
            contents: data,
            attributes: [.posixPermissions: privatePermissions])
        else {
            return nil
        }
        return url.path
    }

    private static func observeConfigRead(data: Data, root: [String: Any]?, configURL: URL) {
        let identity = self.configReadIdentity(data: data, configURL: configURL)
        guard identity != self.lastObservedConfigRead else { return }
        self.lastObservedConfigRead = identity
        #if DEBUG
        self.configObservationCount += 1
        #endif
        let observedAt = ISO8601DateFormatter().string(from: Date())
        let current = self.configFingerprint(root: root, identity: identity, observedAt: observedAt)
        let entry = self.configHealthEntries[configURL.path]
        let lastKnownGood = entry?.lastKnownGood
        let suspicious = self.observeSuspiciousReasons(
            root: root,
            bytes: data.count,
            lastKnownGood: lastKnownGood)

        if suspicious.isEmpty {
            guard root != nil else { return }
            self.configHealthEntries[configURL.path] = ConfigHealthEntry(lastKnownGood: current)
            return
        }

        let signature = "\((current["hash"] as? String) ?? ""):\(suspicious.joined(separator: ","))"
        if entry?.lastObservedSuspiciousSignature == signature {
            return
        }

        let backup = self.readConfigFingerprint(
            at: configURL.deletingLastPathComponent().appendingPathComponent("\(configURL.lastPathComponent).bak"))
        let clobberedPath = self.persistClobberedSnapshot(
            data: data,
            configURL: configURL,
            observedAt: observedAt)
        self.logger.warning("config observe anomaly (\(suspicious.joined(separator: ", "))) at \(configURL.path)")
        var fields = current.filter { $0.key != "observedAt" }
        fields.merge([
            "phase": "read",
            "configPath": configURL.path,
            "exists": true,
            "valid": root != nil,
            "suspicious": suspicious,
            "clobberedPath": clobberedPath ?? NSNull(),
        ], uniquingKeysWith: { _, new in new })
        for (prefix, fingerprint) in [("lastKnownGood", lastKnownGood), ("backup", backup)] {
            for key in [
                "hash", "bytes", "mtimeMs", "ctimeMs", "dev", "ino", "mode", "nlink", "uid", "gid", "gatewayMode",
            ] {
                fields[prefix + key.prefix(1).uppercased() + key.dropFirst()] = fingerprint?[key] ?? NSNull()
            }
        }
        self.appendConfigAudit(event: "config.observe", fields: fields)
        self.configHealthEntries[configURL.path]?.lastObservedSuspiciousSignature = signature
    }

    private static func appendConfigWriteAudit(
        fields: [String: Any],
        nextAttributes: [FileAttributeKey: Any]?)
    {
        var fields = fields
        fields["nextDev"] = self.fileSystemNumber(nextAttributes?[.systemNumber]) ?? NSNull()
        fields["nextIno"] = self.fileSystemNumber(nextAttributes?[.systemFileNumber]) ?? NSNull()
        fields["nextMode"] = self.posixMode(nextAttributes?[.posixPermissions]) ?? NSNull()
        fields["nextNlink"] = self.fileAttributeInt(nextAttributes?[.referenceCount]) ?? NSNull()
        fields["nextUid"] = self.fileAttributeInt(nextAttributes?[.ownerAccountID]) ?? NSNull()
        fields["nextGid"] = self.fileAttributeInt(nextAttributes?[.groupOwnerAccountID]) ?? NSNull()
        self.appendConfigAudit(event: "config.write", fields: fields)
    }

    private static func appendConfigAudit(event: String, fields: [String: Any]) {
        var record: [String: Any] = [
            "ts": ISO8601DateFormatter().string(from: Date()),
            "source": "macos-openclaw-config-file",
            "event": event,
            "pid": ProcessInfo.processInfo.processIdentifier,
            "argv": Array(ProcessInfo.processInfo.arguments.prefix(8)),
        ]
        record.merge(fields) { _, new in new }
        guard JSONSerialization.isValidJSONObject(record),
              let data = try? JSONSerialization.data(withJSONObject: record)
        else {
            return
        }
        var line = Data()
        line.append(data)
        line.append(0x0A)
        let logURL = OpenClawPaths.stateDirURL
            .appendingPathComponent("logs", isDirectory: true)
            .appendingPathComponent(self.configAuditFileName, isDirectory: false)
        do {
            try FileManager().createDirectory(
                at: logURL.deletingLastPathComponent(),
                withIntermediateDirectories: true)
            if !FileManager().fileExists(atPath: logURL.path) {
                FileManager().createFile(atPath: logURL.path, contents: nil)
            }
            let handle = try FileHandle(forWritingTo: logURL)
            defer { try? handle.close() }
            try handle.seekToEnd()
            try handle.write(contentsOf: line)
        } catch {
            // best-effort
        }
    }
}
