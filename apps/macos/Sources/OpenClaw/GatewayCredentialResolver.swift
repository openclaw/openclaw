import Foundation

/// Credential policy over an already captured config/service snapshot. Host state is supplied by the endpoint owner.
enum GatewayCredentialResolver {
    enum Credential: String {
        case token
        case password
    }

    struct Service {
        let environment: [String: String]
        let token: String?
        let password: String?
        let workingDirectory: String?
    }

    struct FileContext {
        let osHome: String
        let workingDirectory: String
    }

    static func localCredentials(
        root: [String: Any],
        env: [String: String],
        service: Service?,
        fileContext: FileContext,
        fileReader: GatewayFileSecret.Reader = { try await GatewayFileSecret.read($0) }) async throws
        -> (token: String?, password: String?)
    {
        let token = try await self.resolveGatewayCredentialWithFile(
            .token,
            isRemote: false,
            root: root,
            env: env,
            launchdSnapshot: service,
            fileContext: fileContext,
            fileReader: fileReader)
        let password = try await self.resolveGatewayCredentialWithFile(
            .password,
            isRemote: false,
            root: root,
            env: env,
            launchdSnapshot: service,
            fileContext: fileContext,
            fileReader: fileReader)
        try Task.checkCancellation()
        return (token, password)
    }

    static func remoteString(_ key: String, root: [String: Any]) -> String? {
        let gateway = root["gateway"] as? [String: Any]
        let remote = gateway?["remote"] as? [String: Any]
        return (remote?[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
    }

    static func resolveGatewayCredential(
        _ kind: Credential,
        isRemote: Bool,
        root: [String: Any],
        env: [String: String],
        launchdSnapshot: Service? = nil,
        warnOverride: (Credential, String, String) -> Void = { _, _, _ in }) -> String?
    {
        let launchdSnapshot = isRemote ? nil : launchdSnapshot
        let serviceEnv = launchdSnapshot?.environment ?? [:]
        if !isRemote,
           self.localAuthSurface(root: root, env: env, launchdSnapshot: launchdSnapshot) != kind.rawValue
        { return nil }

        let gateway = root["gateway"] as? [String: Any]
        let auth = gateway?["auth"] as? [String: Any]
        if !isRemote, let configured = auth?[kind.rawValue], !(configured is String) {
            return self.resolveLocalConfigAuthValue(
                configured,
                root: root,
                env: env,
                serviceEnv: serviceEnv)
        }

        let envVar = "OPENCLAW_GATEWAY_\(kind.rawValue.uppercased())"
        let override = env[envVar]?.nonEmpty
        let configured: String? = if isRemote {
            switch kind {
            case .token: self.remoteString("token", root: root)
            case .password: self.remoteString("password", root: root)
            }
        } else {
            (auth?[kind.rawValue] as? String).flatMap {
                self.resolveLocalConfigAuthString($0, env: env, serviceEnv: serviceEnv)
            }
        }
        // Local clients must match Gateway startup's config-first credential precedence.
        // An inherited app environment must not replace the configured local secret.
        if !isRemote, let configured {
            return configured
        }
        if let override {
            // Password overrides always warn; token overrides warn only when different.
            if let configured, kind == .password || configured != override {
                warnOverride(
                    kind,
                    envVar,
                    "gateway.\(isRemote ? "remote" : "auth").\(kind.rawValue)")
            }
            return override
        }
        if let configured {
            return configured
        }
        guard !isRemote else { return nil }
        let serviceValue = kind == .token ? launchdSnapshot?.token : launchdSnapshot?.password
        if let serviceValue = serviceValue?.nonEmpty {
            return serviceValue
        }
        if kind == .password, self.localAuthMode(root: root) == "trusted-proxy" {
            return nil
        }
        return switch kind {
        case .token: self.remoteString("token", root: root)
        case .password: self.remoteString("password", root: root)
        }
    }

    /// The synchronous resolver is used only for the initial literal/env-only display state.
    /// Every credential-bearing connection awaits this resolver, including local Dashboard routes.
    static func resolveGatewayCredentialWithFile(
        _ kind: Credential,
        isRemote: Bool,
        root: [String: Any],
        env: [String: String],
        launchdSnapshot: Service? = nil,
        fileContext: FileContext,
        warnOverride: (Credential, String, String) -> Void = { _, _, _ in },
        fileReader: GatewayFileSecret.Reader = { try await GatewayFileSecret.read($0) }) async throws -> String?
    {
        try Task.checkCancellation()
        let snapshot = isRemote ? nil : launchdSnapshot
        let gateway = root["gateway"] as? [String: Any]
        let auth = gateway?["auth"] as? [String: Any]
        if !isRemote, let ref = auth?[kind.rawValue] as? [String: Any], ref["source"] as? String == "file" {
            guard self.localAuthSurface(root: root, env: env, launchdSnapshot: snapshot) == kind.rawValue
            else { return nil }
            let secrets = root["secrets"] as? [String: Any]
            // Do not blend the app's HOME into a service environment: it can point at a
            // different credential file. Alternate config/state scopes already exclude the plist.
            let environment = snapshot?.environment ?? env
            guard let request = GatewayFileSecret.request(
                ref: ref,
                providers: secrets?["providers"] as? [String: Any] ?? [:],
                environment: environment,
                osHome: fileContext.osHome,
                workingDirectory: snapshot.map { $0.workingDirectory ?? "/" }
                    ?? fileContext.workingDirectory)
            else { return nil }
            return try await GatewayFileSecret.resolve(request, read: fileReader)
        }
        return self.resolveGatewayCredential(
            kind, isRemote: isRemote, root: root, env: env, launchdSnapshot: snapshot, warnOverride: warnOverride)
    }

    /// Uses the captured resolution outcome; diagnostics must not open the file a second time.
    static func localTokenIsUnreadableSecretRef(
        root: [String: Any],
        env: [String: String],
        launchdSnapshot: Service?,
        tokenResolved: Bool) -> Bool
    {
        guard let gateway = root["gateway"] as? [String: Any],
              let auth = gateway["auth"] as? [String: Any],
              let ref = auth["token"] as? [String: Any], ref.count == 3,
              (ref["provider"] as? String)?.nonEmpty != nil, (ref["id"] as? String)?.nonEmpty != nil,
              let source = ref["source"] as? String, ["file", "exec", "store"].contains(source),
              self.localAuthSurface(root: root, env: env, launchdSnapshot: launchdSnapshot) == "token"
        else { return false }
        return source != "file" || !tokenResolved
    }

    private static func localAuthMode(root: [String: Any]) -> String? {
        let gateway = root["gateway"] as? [String: Any]
        let auth = gateway?["auth"] as? [String: Any]
        return auth?["mode"] as? String
    }

    private static func localAuthSurface(
        root: [String: Any],
        env: [String: String],
        launchdSnapshot: Service?) -> String?
    {
        let mode = self.localAuthMode(root: root)
        if mode == "token" { return "token" }
        if mode == "password" || mode == "trusted-proxy" { return "password" }
        guard mode == nil else { return nil }
        let gateway = root["gateway"] as? [String: Any]
        let auth = gateway?["auth"] as? [String: Any]
        let serviceEnv = launchdSnapshot?.environment ?? [:]
        let modeEnv = launchdSnapshot == nil ? env : serviceEnv
        func configuredInput(_ key: String) -> (configured: Bool, isSecretRef: Bool) {
            guard let value = auth?[key] else { return (false, false) }
            guard let string = value as? String else { return (true, true) }
            let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
            return (!trimmed.isEmpty, self.envSecretRefName(trimmed) != nil)
        }
        func hasAmbientCandidate(_ envKey: String, _ launchdValue: String?) -> Bool {
            [modeEnv[envKey], launchdValue]
                .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
                .contains { !$0.isEmpty }
        }
        let configuredToken = configuredInput("token")
        let configuredPassword = configuredInput("password")
        let remote = gateway?["remote"] as? [String: Any]
        let hasConfiguredRemoteToken = remote?["token"].map { value in
            guard let token = value as? String else { return true }
            return !token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        } ?? false
        guard !(configuredToken.configured && configuredPassword.configured) else { return nil }

        let ambientToken = hasAmbientCandidate("OPENCLAW_GATEWAY_TOKEN", launchdSnapshot?.token)
        let ambientPassword = hasAmbientCandidate("OPENCLAW_GATEWAY_PASSWORD", launchdSnapshot?.password)
        let passwordRefSuppressed = configuredPassword.isSecretRef && ambientToken
        let remotePassword = (remote?["password"] as? String)
            .map { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? false
        let hasConfiguredRemotePassword = !passwordRefSuppressed && remotePassword
        let hasToken = ambientToken || hasConfiguredRemoteToken ||
            (configuredToken.configured && !(configuredToken.isSecretRef && ambientPassword))
        let hasPassword = !passwordRefSuppressed &&
            (ambientPassword || hasConfiguredRemotePassword || configuredPassword.configured)
        if hasPassword { return "password" }
        return hasToken ? "token" : nil
    }

    private static func resolveLocalConfigAuthString(
        _ raw: String,
        env: [String: String],
        serviceEnv: [String: String]) -> String?
    {
        guard let trimmed = raw.nonEmpty else { return nil }
        guard let envName = envSecretRefName(trimmed) else {
            return trimmed
        }
        // Finder-launched apps cannot see gateway-service-only env values.
        return env[envName]?.nonEmpty ?? serviceEnv[envName]?.nonEmpty
    }

    private static func resolveLocalConfigAuthValue(
        _ raw: Any,
        root: [String: Any],
        env: [String: String],
        serviceEnv: [String: String]) -> String?
    {
        guard let ref = raw as? [String: Any],
              Set(ref.keys) == Set(["source", "provider", "id"]),
              ref["source"] as? String == "env",
              let provider = ref["provider"] as? String,
              provider.range(of: #"^[a-z][a-z0-9_-]{0,63}$"#, options: .regularExpression) != nil,
              let envName = ref["id"] as? String,
              self.isValidEnvSecretRefID(envName)
        else { return nil }

        let secrets = root["secrets"] as? [String: Any] ?? [:]
        let providers = secrets["providers"] as? [String: Any] ?? [:]
        let defaults = secrets["defaults"] as? [String: Any]
        let defaultEnvProvider = defaults?["env"] as? String ?? "default"
        let providerConfig = providers[provider] as? [String: Any]
        let configuredSource = providerConfig?["source"] as? String
        let usesBuiltInDefault = provider == defaultEnvProvider && configuredSource != "env"
        if !usesBuiltInDefault {
            guard configuredSource == "env" else { return nil }
            if let configuredAllowlist = providerConfig?["allowlist"] {
                guard let allowlist = configuredAllowlist as? [String], allowlist.contains(envName)
                else { return nil }
            }
        }

        for source in [serviceEnv, env] {
            let value = source[envName]?.trimmingCharacters(in: .whitespacesAndNewlines)
            if let value, !value.isEmpty { return value }
        }
        return nil
    }

    private static func envSecretRefName(_ value: String) -> String? {
        let name: Substring
        if value.hasPrefix("${"), value.hasSuffix("}") {
            name = value.dropFirst(2).dropLast()
        } else if value.hasPrefix("$") {
            name = value.dropFirst()
        } else {
            return nil
        }
        let candidate = String(name)
        return self.isValidEnvSecretRefID(candidate) ? candidate : nil
    }

    private static func isValidEnvSecretRefID(_ value: String) -> Bool {
        value.range(of: #"^[A-Z][A-Z0-9_]{0,127}$"#, options: .regularExpression) != nil
    }
}
