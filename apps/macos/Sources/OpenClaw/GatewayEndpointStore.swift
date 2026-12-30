import ConcurrencyExtras
import Foundation
import Network
import OpenClawDiscovery
import OpenClawKit
import OSLog

enum GatewayEndpointState: Equatable {
    case ready(
        mode: AppState.ConnectionMode,
        url: URL,
        token: String?,
        password: String?,
        routeRevision: UInt64 = 0)
    case connecting(mode: AppState.ConnectionMode, detail: String, routeRevision: UInt64 = 0)
    case unavailable(mode: AppState.ConnectionMode, reason: String, routeRevision: UInt64 = 0)

    var routeRevision: UInt64 {
        switch self {
        case let .ready(_, _, _, _, revision),
             let .connecting(_, _, revision),
             let .unavailable(_, _, revision): revision
        }
    }
}

/// Single place to resolve (and publish) the effective gateway control endpoint.
///
/// This is intentionally separate from `GatewayConnection`:
/// - `GatewayConnection` consumes the resolved endpoint (no tunnel side-effects).
/// - The endpoint store owns observation + explicit "ensure tunnel" actions.
actor GatewayEndpointStore {
    struct LocalEndpointUnavailable: LocalizedError {
        let message: String
        var errorDescription: String? {
            self.message
        }
    }

    static let shared = GatewayEndpointStore()
    private static let supportedBindModes: Set<String> = [
        "loopback",
        "tailnet",
        "lan",
        "auto",
        "custom",
    ]
    private static let remoteConnectingDetail = "Connecting to remote gateway…"
    private static let staticLogger = Logger(subsystem: "ai.openclaw", category: "gateway-endpoint")
    enum ClientRole {
        case `operator`
        case node
    }

    enum Credential: String {
        case token
        case password
    }

    struct LocalPortConflict: LocalizedError {
        let message: String

        var errorDescription: String? {
            self.message
        }
    }

    private static let envOverrideWarnings = LockIsolated<Set<Credential>>([])

    struct SSHRouteIdentity: Equatable, Sendable {
        let target: String
        let identity: String
        let hostKeyPolicy: String
        let effectiveRemotePort: Int?
        let configuredRemotePort: Int?
        let configuredRemoteURL: String?
    }

    struct SSHConfigurationFailure: Error, Equatable, Sendable {
        let underlyingError: NSError

        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.underlyingError.domain == rhs.underlyingError.domain &&
                lhs.underlyingError.code == rhs.underlyingError.code
        }
    }

    struct SourceSnapshot: Equatable, Sendable {
        /// MainActor selection generation captured before reading canonical config.
        let routingGeneration: UInt64?
        let mode: AppState.ConnectionMode
        let token: String?
        let password: String?
        /// Non-secret route owner for device-scoped credentials.
        let deviceAuthGatewayID: String?
        let localPort: Int
        let localHost: String
        let scheme: String
        let bindMode: String?
        let remoteTransport: AppState.RemoteTransport
        let directRemoteURL: URL?
        let remoteTLSFingerprint: String?
        /// Invalidates a suspended SSH lookup when its desired route changes.
        let sshRouteIdentity: SSHRouteIdentity?
        var remoteSecretInputs: Data?
        var sshConfigurationResult: Result<RemotePortTunnel.Configuration, SSHConfigurationFailure>?
        var sshConfiguration: RemotePortTunnel.Configuration? {
            guard case let .success(configuration)? = self.sshConfigurationResult else { return nil }
            return configuration
        }
    }

    struct Deps {
        let token: @Sendable () -> String?
        let password: @Sendable () -> String?
        let localPort: @Sendable () -> Int
        let localUnavailableReason: @Sendable () -> String?
        let remoteRouteIfRunning: @Sendable (
            RemotePortTunnel.Configuration?, @escaping @Sendable () async -> Bool) async throws -> RemoteTunnelManager
            .Route?
        let remoteRouteIsCurrent: @Sendable (
            RemoteTunnelManager.Route, RemotePortTunnel.Configuration?, @escaping @Sendable () async -> Bool) async
            -> Bool
        let canStartRemoteTunnel: @Sendable () -> Bool
        let ensureRemoteTunnel: @Sendable (@escaping @Sendable () async -> Bool) async throws -> RemoteTunnelManager
            .Route
        var stopRemoteTunnel: @Sendable (UInt64?, @escaping @Sendable () async -> Bool) async -> Void = {
            await RemoteTunnelManager.shared.stopAll(matching: $0, ifCurrent: $1)
        }

        var retireStaleRemoteTunnel: @Sendable (@escaping @Sendable () async -> Bool) async -> Void = {
            await RemoteTunnelManager.shared.retireStaleControlTunnel(ifCurrent: $0)
        }

        var preparePrimaryGateway: @MainActor @Sendable (SourceSnapshot) async -> Bool = { _ in true }
        let liveSourceIsCurrent: @Sendable (SourceSnapshot) async -> Bool
        let sourceSnapshot: @Sendable () async throws -> SourceSnapshot

        static let live = Deps(
            token: { GatewayEndpointStore.resolveGatewayCredential(.token) },
            password: { GatewayEndpointStore.resolveGatewayCredential(.password) },
            localPort: { GatewayEnvironment.gatewayPort() },
            localUnavailableReason: { GatewayEnvironment.profileGatewayPortConflict() },
            remoteRouteIfRunning: { configuration, admitted in
                guard let configuration else { throw CancellationError() }
                return try await RemoteTunnelManager.shared.controlTunnelRouteIfRunning(
                    matching: configuration, ifCurrent: admitted)
            },
            remoteRouteIsCurrent: { route, configuration, admitted in
                guard let configuration else { return false }
                return await RemoteTunnelManager.shared.isCurrentRoute(
                    route, matching: configuration, ifCurrent: admitted)
            },
            canStartRemoteTunnel: { GatewayEndpointStore.primaryAppLaunchAdmitted.withValue { $0 } },
            ensureRemoteTunnel: { try await RemoteTunnelManager.shared.ensureControlTunnelRoute(ifCurrent: $0) },
            preparePrimaryGateway: { source in
                let gatewayID = GatewayDiscoveryPreferences.deviceAuthGatewayID(root: OpenClawConfigFile.loadDict())
                guard AppStateStore.shared.gatewayRoutingGeneration == source.routingGeneration,
                      gatewayID == source.deviceAuthGatewayID
                else { return false }
                WebChatManager.shared.preparePrimaryGateway(gatewayID: gatewayID)
                return true
            },
            liveSourceIsCurrent: { source in
                await MainActor.run {
                    let currentTailnetIP: String? = if source.mode == .local,
                                                       source.bindMode == "tailnet"
                    {
                        TailscaleService.shared.tailscaleIP ?? TailscaleNetwork.detectTailnetIPv4()
                    } else {
                        nil
                    }
                    return GatewayEndpointStore.liveSourceIsCurrent(
                        source,
                        currentRoutingGeneration: AppStateStore.shared.gatewayRoutingGeneration,
                        currentTailnetIP: currentTailnetIP)
                }
            },
            sourceSnapshot: { try await GatewayEndpointStore.liveSourceSnapshot() })
    }

    private static let primaryAppLaunchAdmitted = LockIsolated(false)

    static func admitPrimaryAppLaunch() {
        self.primaryAppLaunchAdmitted.withValue { $0 = true }
    }

    private static func resolveGatewayCredential(_ kind: Credential) -> String? {
        let root = OpenClawConfigFile.loadDict()
        return self.resolveGatewayCredential(
            kind,
            isRemote: ConnectionModeResolver.resolve(root: root).mode == .remote,
            root: root,
            env: ProcessInfo.processInfo.environment,
            launchdSnapshot: GatewayLaunchAgentManager.launchdConfigSnapshot())
    }

    static func resolveGatewayCredential(
        _ kind: Credential,
        isRemote: Bool,
        root: [String: Any],
        env: [String: String],
        launchdSnapshot: LaunchAgentPlistSnapshot? = nil) -> String?
    {
        let launchdSnapshot = isRemote ? nil : self.localServiceCredentialSource(launchdSnapshot, environment: env)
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
            case .token: GatewayRemoteConfig.resolveTokenString(root: root)
            case .password: GatewayRemoteConfig.resolvePasswordString(root: root)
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
                self.warnEnvOverrideOnce(
                    kind: kind,
                    envVar: envVar,
                    configKey: "gateway.\(isRemote ? "remote" : "auth").\(kind.rawValue)")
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
        case .token: GatewayRemoteConfig.resolveTokenString(root: root)
        case .password: GatewayRemoteConfig.resolvePasswordString(root: root)
        }
    }

    static func localTokenIsUnreadableSecretRef(
        root: [String: Any], env: [String: String], launchdSnapshot: LaunchAgentPlistSnapshot?) -> Bool
    {
        guard let gateway = root["gateway"] as? [String: Any],
              let auth = gateway["auth"] as? [String: Any],
              let ref = auth["token"] as? [String: Any], ref.count == 3,
              (ref["provider"] as? String)?.nonEmpty != nil, (ref["id"] as? String)?.nonEmpty != nil,
              let source = ref["source"] as? String, ["file", "exec", "store"].contains(source)
        else { return false }
        let service = self.localServiceCredentialSource(launchdSnapshot, environment: env)
        return self.localAuthSurface(root: root, env: env, launchdSnapshot: service) == "token"
    }

    private static func localServiceCredentialSource(
        _ snapshot: LaunchAgentPlistSnapshot?, environment: [String: String]) -> LaunchAgentPlistSnapshot?
    {
        guard let snapshot else { return nil }
        guard environment["OPENCLAW_CONFIG_PATH"]?.nonEmpty != nil ||
            environment["OPENCLAW_STATE_DIR"]?.nonEmpty != nil else { return snapshot }
        let profile = AppProfile(environment: environment)
        let paths = OpenClawPaths(profile: profile, environment: environment)
        // A saved launchd definition does not establish who serves an alternate config.
        return paths.usesServicePaths(for: profile) ? snapshot : nil
    }

    private static func localAuthMode(root: [String: Any]) -> String? {
        let gateway = root["gateway"] as? [String: Any]
        let auth = gateway?["auth"] as? [String: Any]
        return auth?["mode"] as? String
    }

    private static func localAuthSurface(
        root: [String: Any],
        env: [String: String],
        launchdSnapshot: LaunchAgentPlistSnapshot?) -> String?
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

    private static func warnEnvOverrideOnce(
        kind: Credential,
        envVar: String,
        configKey: String)
    {
        let shouldWarn = Self.envOverrideWarnings.withValue { $0.insert(kind).inserted }
        guard shouldWarn else { return }
        Self.staticLogger.warning(
            "\(envVar, privacy: .public) is set and overrides \(configKey, privacy: .public). " +
                "If this is unintentional, clear it with: launchctl unsetenv \(envVar, privacy: .public)")
    }

    private let deps: Deps
    private let logger = Logger(subsystem: "ai.openclaw", category: "gateway-endpoint")

    private var state: GatewayEndpointState
    private var subscribers: [UUID: AsyncStream<GatewayEndpointState>.Continuation] = [:]
    private var remoteEnsure: (token: UUID, task: Task<GatewayConnection.EndpointSnapshot, Error>)?
    private var resolvedEndpoint: GatewayConnection.EndpointSnapshot?
    private nonisolated let endpointRevision = LockIsolated<UInt64>(1)
    private var resolutionGeneration: UInt64 = 0
    private var activeSource: SourceSnapshot?
    private var remoteCredentialTask: Task<BundledRuntime.RemoteCredentials?, Never>?
    private var remoteCredentials: Result<BundledRuntime.RemoteCredentials, ControlChannelError>?
    private var localUnavailableReason: String?

    nonisolated var routeRevision: UInt64 {
        self.endpointRevision.value
    }

    init(deps: Deps = .live) {
        self.deps = deps
        let modeRaw = AppDefaults.standard.string(forKey: connectionModeKey)
        let initialMode: AppState.ConnectionMode
        if let modeRaw {
            initialMode = AppState.ConnectionMode(rawValue: modeRaw) ?? .local
        } else {
            let seen = AppDefaults.standard.bool(forKey: "openclaw.onboardingSeen")
            initialMode = seen ? .local : .unconfigured
        }

        let port = deps.localPort()
        self.localUnavailableReason = deps.localUnavailableReason()
        let token = deps.token()
        let password = deps.password()
        let deviceAuthGatewayID = GatewayDiscoveryPreferences.deviceAuthGatewayID(
            connectionMode: initialMode,
            remoteTransport: .ssh,
            remoteURL: "",
            remoteTarget: "")
        switch initialMode {
        case .local:
            if let reason = self.localUnavailableReason {
                self.state = .unavailable(mode: .local, reason: reason, routeRevision: self.endpointRevision.value)
                return
            }
            do {
                let url = try Self.localConfig(
                    root: OpenClawConfigFile.loadDict(),
                    env: ProcessInfo.processInfo.environment,
                    launchdSnapshot: nil,
                    tailscaleIP: nil,
                    port: port).url
                self.state = .ready(
                    mode: .local,
                    url: url,
                    token: token,
                    password: password,
                    routeRevision: self.endpointRevision.value)
                self.resolvedEndpoint = Self.localEndpoint(
                    config: (url, token, password),
                    deviceAuthGatewayID: deviceAuthGatewayID,
                    revision: self.endpointRevision.value)
            } catch {
                self.state = .unavailable(
                    mode: .local,
                    reason: error.localizedDescription,
                    routeRevision: self.endpointRevision.value)
            }
        case .remote:
            self.state = .connecting(
                mode: .remote, detail: Self.remoteConnectingDetail, routeRevision: self.endpointRevision.value)
            Task { await self.refresh() }
        case .unconfigured:
            self.state = .unavailable(
                mode: .unconfigured, reason: "Gateway not configured", routeRevision: self.endpointRevision.value)
        }
    }

    func subscribe(bufferingNewest: Int = 1) -> AsyncStream<GatewayEndpointState> {
        let id = UUID()
        let initial = self.state
        let store = self
        return AsyncStream(bufferingPolicy: .bufferingNewest(bufferingNewest)) { continuation in
            continuation.yield(initial)
            self.subscribers[id] = continuation
            continuation.onTermination = { @Sendable _ in
                Task { await store.removeSubscriber(id) }
            }
        }
    }

    func currentState() async -> GatewayEndpointState {
        self.state
    }

    func setLocalUnavailableReason(_ reason: String?) async {
        self.localUnavailableReason = reason
        await self.refresh()
    }

    func refresh() async {
        _ = await self.refreshIfCurrent()
    }

    func retryRemoteSignIn() {
        self.remoteCredentials = nil
    }

    private func refreshIfCurrent(
        expectedSource: SourceSnapshot? = nil) async -> (source: SourceSnapshot, generation: UInt64)?
    {
        guard let source = try? await currentSourceSnapshot() else { return nil }
        if let expectedSource, !expectedSource.hasSameConnectionIdentity(as: source) { return nil }
        let generation = self.adoptSource(source)
        do {
            if try await self.publishSSHConfigurationFailure(source, generation: generation) != nil {
                return (source, generation)
            }
        } catch {
            return nil
        }
        if let inputs = source.remoteSecretInputs, self.remoteCredentials == nil {
            let task = self.remoteCredentialTask ?? Task { try? await BundledRuntime.remoteCredentials(for: inputs) }
            self.remoteCredentialTask = task
            let credentials = await task.value
            guard await self.sourceIsCurrent(source, generation: generation) else { return nil }
            self.remoteCredentials = credentials.map { .success($0) } ?? .failure(.unreadableRemoteSignIn)
            self.remoteCredentialTask = nil
        }
        do {
            try await self.resolveSource(source, generation: generation)
        } catch {
            return nil
        }
        guard await self.sourceIsCurrent(source, generation: generation),
              self.sourceMatchesCurrentState(source, generation: generation)
        else { return nil }
        return (source, generation)
    }

    private func adoptSource(_ source: SourceSnapshot) -> UInt64 {
        if self.activeSource != source {
            self.cancelRemoteEnsure()
            self.remoteCredentialTask?.cancel()
            self.remoteCredentialTask = nil
            self.remoteCredentials = nil
            if let activeSource, !activeSource.hasSameConnectionIdentity(as: source) {
                // Retire authority before resolution suspends, even when the new
                // route never becomes ready. Config bookkeeping alone is not a route change.
                self.endpointRevision.withValue { $0 &+= 1 }
                self.resolvedEndpoint = nil
            }
            self.activeSource = source
            self.resolutionGeneration &+= 1
        }
        return self.resolutionGeneration
    }

    private func sourceMatchesCurrentState(_ source: SourceSnapshot, generation: UInt64) -> Bool {
        !Task.isCancelled && generation == self.resolutionGeneration && self.activeSource == source
    }

    private func sourceIsCurrent(_ source: SourceSnapshot, generation: UInt64) async -> Bool {
        guard self.sourceMatchesCurrentState(source, generation: generation) else { return false }
        let matches: Bool = if source.routingGeneration != nil {
            // Live snapshots are anchored to the MainActor routing generation plus
            // volatile route facts. Re-reading config here would multiply disk work.
            await self.deps.liveSourceIsCurrent(source)
        } else {
            await (try? self.deps.sourceSnapshot()) == source
        }
        return matches && self.sourceMatchesCurrentState(source, generation: generation)
    }

    private func sourceAdmitsTunnel(_ source: SourceSnapshot, generation: UInt64) async -> Bool {
        guard await self.sourceIsCurrent(source, generation: generation),
              let canonical = try? await self.deps.sourceSnapshot(),
              source.hasSameConnectionIdentity(as: canonical),
              source.sshConfigurationResult == canonical.sshConfigurationResult
        else { return false }
        return await self.sourceIsCurrent(source, generation: generation)
    }

    private func publishSSHConfigurationFailure(
        _ source: SourceSnapshot, generation: UInt64) async throws -> NSError?
    {
        guard case let .failure(failure)? = source.sshConfigurationResult else { return nil }
        guard await self.sourceAdmitsTunnel(source, generation: generation) else { throw CancellationError() }
        self.cancelRemoteEnsure()
        let message = "Remote control tunnel failed (\(failure.underlyingError.localizedDescription)). " +
            "Check the SSH target in Connection settings."
        self.setState(.unavailable(mode: .remote, reason: message))
        let failureRevision = self.routeRevision
        await self.deps.retireStaleRemoteTunnel {
            await self.sourceAdmitsTunnel(source, generation: generation) && self.routeRevision == failureRevision
        }
        guard await self.sourceAdmitsTunnel(source, generation: generation),
              self.routeRevision == failureRevision
        else {
            throw CancellationError()
        }
        return Self.endpointError(message)
    }

    private func resolveSource(_ source: SourceSnapshot, generation: UInt64) async throws {
        guard self.sourceMatchesCurrentState(source, generation: generation) else { return }
        switch source.mode {
        case .local:
            self.cancelRemoteEnsure()
            guard await self.sourceIsCurrent(source, generation: generation) else { return }
            if let reason = self.localUnavailableReason {
                self.setState(.unavailable(mode: .local, reason: reason))
                return
            }
            do {
                let url = try Self.localGatewayURL(
                    scheme: source.scheme, host: source.localHost, port: source.localPort, bindMode: source.bindMode)
                _ = try await self.publishReadyEndpoint(source: source, url: url, generation: generation)
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                self.setState(.unavailable(mode: .local, reason: error.localizedDescription))
            }
        case .remote:
            if source.remoteTransport == .direct {
                guard let url = source.directRemoteURL else {
                    self.cancelRemoteEnsure()
                    self.setState(.unavailable(
                        mode: .remote,
                        reason: "gateway.remote.url missing or invalid for direct transport"))
                    return
                }
                self.cancelRemoteEnsure()
                do {
                    guard try await self.publishDirectEndpoint(source: source, url: url, generation: generation) != nil
                    else { throw CancellationError() }
                } catch is CancellationError {
                    throw CancellationError()
                } catch {
                    guard await self.sourceIsCurrent(source, generation: generation) else { return }
                    let issue = await MainActor.run { MacOpenClawIDConnectionIssue.current(error) }
                    self.setState(.unavailable(
                        mode: .remote,
                        reason: issue?.message ??
                            "This Mac can’t reach its claw over OpenClaw ID yet. Check that the claw is online " +
                            "and that this Mac is still allowed on its Access page."))
                }
                return
            }
            let endpointBeforeLookup = self.resolvedEndpoint
            let route = try await deps.remoteRouteIfRunning(source.sshConfiguration) {
                await self.sourceAdmitsTunnel(source, generation: generation)
            }
            guard await self.sourceIsCurrent(source, generation: generation) else { return }
            // An overlapping ensure owns completion. Its new endpoint also wins
            // over a lookup that captured the previous tunnel before suspending.
            guard self.remoteEnsure == nil,
                  self.resolvedEndpoint?.revision == endpointBeforeLookup?.revision,
                  self.resolvedEndpoint?.routeAuthority == endpointBeforeLookup?.routeAuthority
            else { return }
            guard let route else {
                self.kickRemoteEnsureIfNeeded(source: source, generation: generation)
                return
            }
            let url = URL(string: "\(source.scheme)://127.0.0.1:\(Int(route.localPort))")!
            guard try await self.publishReadyEndpoint(
                source: source, url: url, generation: generation, tunnelRoute: route) != nil
            else { throw CancellationError() }
        case .unconfigured:
            self.cancelRemoteEnsure()
            self.setState(.unavailable(mode: .unconfigured, reason: "Gateway not configured"))
        }
    }

    func recoverRemoteControlTunnel(expectedSource: SourceSnapshot, failedRouteAuthority: UInt64?) async throws {
        let source = try await self.currentSourceSnapshot()
        guard source.mode == .remote, expectedSource.hasSameConnectionIdentity(as: source) else {
            throw CancellationError()
        }
        let generation = self.adoptSource(source)
        guard await self.sourceIsCurrent(source, generation: generation) else { throw CancellationError() }
        guard source.remoteTransport == .ssh else { return }
        guard let failedRouteAuthority else { throw CancellationError() }
        if let error = try await self.publishSSHConfigurationFailure(source, generation: generation) { throw error }
        if let endpoint = self.resolvedEndpoint, endpoint.routeAuthority != failedRouteAuthority,
           let route = try await self.deps.remoteRouteIfRunning(source.sshConfiguration, {
               await self.sourceAdmitsTunnel(source, generation: generation)
           }), route.generation != failedRouteAuthority
        {
            let url = URL(string: "\(source.scheme)://127.0.0.1:\(Int(route.localPort))")!
            let candidateRevision = self.routeRevision
            do {
                if try await self.publishReadyEndpoint(
                    source: source, url: url, generation: generation, tunnelRoute: route) != nil
                {
                    return
                }
            } catch is CancellationError {
                guard self.routeRevision != candidateRevision else { throw CancellationError() }
            }
            guard await self.sourceAdmitsTunnel(source, generation: generation) else { throw CancellationError() }
            if case .ready = self.state, let endpoint = self.resolvedEndpoint,
               endpoint.routeAuthority != route.generation
            {
                return
            }
            _ = try await self.ensureRemoteEndpoint(source: source, generation: generation)
            return
        }
        let admittedRevision = self.routeRevision
        await self.deps.stopRemoteTunnel(failedRouteAuthority) {
            await self.sourceAdmitsTunnel(source, generation: generation) && self.routeRevision == admittedRevision
        }
        guard await self.sourceAdmitsTunnel(source, generation: generation) else { throw CancellationError() }
        guard self.routeRevision == admittedRevision else {
            guard case .ready = self.state, self.resolvedEndpoint != nil else { throw CancellationError() }
            return
        }
        _ = try await self.ensureRemoteEndpoint(source: source, generation: generation)
    }

    /// Explicit action: ensure the remote control tunnel is established and publish the resolved endpoint.
    func ensureRemoteControlTunnel() async throws -> UInt16 {
        guard let context = await refreshIfCurrent() else { throw CancellationError() }
        guard context.source.mode == .remote else {
            throw NSError(
                domain: "RemoteTunnel",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "Remote mode is not enabled"])
        }
        if context.source.remoteTransport == .direct {
            guard await self.sourceIsCurrent(context.source, generation: context.generation) else {
                throw CancellationError()
            }
            guard let url = context.source.directRemoteURL else {
                throw Self.endpointError("gateway.remote.url missing or invalid")
            }
            guard let port = GatewayRemoteConfig.defaultPort(for: url),
                  let portInt = UInt16(exactly: port)
            else {
                throw Self.endpointError("Invalid gateway.remote.url port")
            }
            self.logger.info("remote transport direct; skipping SSH tunnel")
            return portInt
        }
        // Refresh already validated a running route. Re-ensuring it would publish
        // a false endpoint loss and retire otherwise unchanged connection authority.
        let endpoint: GatewayConnection.EndpointSnapshot = if context.generation == self.resolutionGeneration,
                                                              context.source == self.activeSource,
                                                              case .ready = self.state, let resolvedEndpoint
        {
            resolvedEndpoint
        } else {
            try await self.ensureRemoteEndpoint(
                source: context.source,
                generation: context.generation)
        }
        guard let portInt = endpoint.config.url.port, let port = UInt16(exactly: portInt) else {
            throw Self.endpointError("Missing tunnel port")
        }
        return port
    }

    /// Returns endpoint credentials and tunnel authority from the same actor
    /// snapshot. Callers must never stitch these values together across awaits.
    func requireEndpoint(
        for role: ClientRole = .operator,
        ifSameSourceAs expectedSource: SourceSnapshot? = nil) async throws -> GatewayConnection.EndpointSnapshot
    {
        // A newer resolution owns the endpoint after it increments the generation.
        // Never let this request fall through to the previously-ready route.
        guard let context = await refreshIfCurrent(expectedSource: expectedSource),
              self.sourceMatchesCurrentState(context.source, generation: context.generation)
        else {
            throw CancellationError()
        }
        if role == .operator, case let .failure(error) = self.remoteCredentials { throw error }
        switch self.state {
        case .ready:
            guard await self.sourceIsCurrent(context.source, generation: context.generation) else {
                throw CancellationError()
            }
            guard let resolvedEndpoint else {
                throw Self.endpointError("Gateway endpoint changed while resolving")
            }
            return resolvedEndpoint
        case .connecting:
            return try await self.ensureRemoteEndpoint(
                source: context.source,
                generation: context.generation)
        case let .unavailable(mode, reason, _):
            guard mode == .remote else {
                throw LocalEndpointUnavailable(message: reason)
            }

            if case .failure? = context.source.sshConfigurationResult { throw Self.endpointError(reason) }
            // Auto-recover for remote mode: if the SSH control tunnel died (or hasn't been created yet),
            // recreate it on demand so callers can recover without a manual reconnect.
            self.logger.info(
                "endpoint unavailable; ensuring remote control tunnel reason=\(reason, privacy: .public)")
            return try await self.ensureRemoteEndpoint(
                source: context.source,
                generation: context.generation)
        }
    }

    private func cancelRemoteEnsure() {
        self.remoteEnsure?.task.cancel()
        self.remoteEnsure = nil
    }

    @discardableResult
    private func kickRemoteEnsureIfNeeded(
        source: SourceSnapshot,
        generation: UInt64) -> Task<GatewayConnection.EndpointSnapshot, Error>?
    {
        if let ensure = self.remoteEnsure { return ensure.task }
        self.setState(.connecting(mode: .remote, detail: Self.remoteConnectingDetail))
        guard self.deps.canStartRemoteTunnel() else { return nil }

        let token = UUID()
        // The endpoint owner publishes completion even if every requester leaves.
        // Canceling a waiter must not strand a successfully recreated SSH tunnel.
        let task = Task(priority: .utility) {
            try await self.runRemoteEnsure(source: source, generation: generation, token: token)
        }
        self.remoteEnsure = (token: token, task: task)
        return task
    }

    private func ensureRemoteEndpoint(
        source: SourceSnapshot,
        generation: UInt64) async throws -> GatewayConnection.EndpointSnapshot
    {
        try Task.checkCancellation()
        guard source.mode == .remote,
              generation == self.resolutionGeneration,
              self.activeSource == source
        else { throw CancellationError() }

        if source.remoteTransport == .direct {
            guard await self.sourceIsCurrent(source, generation: generation) else {
                throw CancellationError()
            }
            guard let url = source.directRemoteURL else {
                throw Self.endpointError("gateway.remote.url missing or invalid")
            }
            self.cancelRemoteEnsure()
            guard let endpoint = try await self.publishDirectEndpoint(
                source: source, url: url, generation: generation)
            else { throw CancellationError() }
            return endpoint
        }

        if let error = try await self.publishSSHConfigurationFailure(source, generation: generation) { throw error }
        guard let task = self.kickRemoteEnsureIfNeeded(source: source, generation: generation) else {
            throw CancellationError()
        }
        do {
            let endpoint = try await task.value
            guard await self.sourceIsCurrent(source, generation: generation),
                  self.resolvedEndpoint?.revision == endpoint.revision
            else { throw CancellationError() }
            return endpoint
        } catch {
            guard await self.sourceIsCurrent(source, generation: generation) else { throw CancellationError() }
            throw error
        }
    }

    private func runRemoteEnsure(
        source: SourceSnapshot,
        generation: UInt64,
        token: UUID) async throws -> GatewayConnection.EndpointSnapshot
    {
        defer {
            if self.remoteEnsure?.token == token { self.remoteEnsure = nil }
        }
        do {
            while true {
                guard self.remoteEnsure?.token == token,
                      await self.sourceIsCurrent(source, generation: generation)
                else { throw CancellationError() }
                let route = try await self.deps.ensureRemoteTunnel {
                    await self.sourceAdmitsTunnel(source, generation: generation)
                }
                try Task.checkCancellation()
                let url = URL(string: "\(source.scheme)://127.0.0.1:\(Int(route.localPort))")!
                if let endpoint = try await self.publishReadyEndpoint(
                    source: source, url: url, generation: generation, tunnelRoute: route)
                {
                    return endpoint
                }
            }
        } catch {
            guard await self.sourceIsCurrent(source, generation: generation),
                  self.remoteEnsure?.token == token
            else { throw CancellationError() }
            if error is CancellationError { throw error }
            let message = "Remote control tunnel failed (\(error.localizedDescription))"
            self.setState(.unavailable(mode: .remote, reason: message))
            self.logger.error("remote control tunnel ensure failed \(message, privacy: .public)")
            throw Self.endpointError(message)
        }
    }

    private static func endpointError(_ message: String) -> NSError {
        NSError(domain: "GatewayEndpoint", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }

    private func removeSubscriber(_ id: UUID) {
        self.subscribers[id] = nil
    }

    private func setState(_ candidate: GatewayEndpointState) {
        if case .ready = candidate {
            // Ready state and its route authority are published together.
        } else if self.resolvedEndpoint != nil {
            self.endpointRevision.withValue { $0 &+= 1 }
            self.resolvedEndpoint = nil
        }
        let next: GatewayEndpointState = switch candidate {
        case let .connecting(mode, detail, _):
            .connecting(mode: mode, detail: detail, routeRevision: self.routeRevision)
        case let .unavailable(mode, reason, _):
            .unavailable(mode: mode, reason: reason, routeRevision: self.routeRevision)
        case .ready: candidate
        }
        guard next != self.state else { return }
        self.state = next
        for (_, continuation) in self.subscribers {
            continuation.yield(next)
        }
        switch next {
        case let .ready(mode, url, _, _, _):
            let modeDesc = String(describing: mode)
            let urlDesc = Self.diagnosticURLString(for: url)
            self.logger
                .debug(
                    "resolved endpoint mode=\(modeDesc, privacy: .public) url=\(urlDesc, privacy: .public)")
        case let .connecting(mode, detail, _):
            let modeDesc = String(describing: mode)
            self.logger
                .debug(
                    "endpoint connecting mode=\(modeDesc, privacy: .public) detail=\(detail, privacy: .public)")
        case let .unavailable(mode, reason, _):
            let modeDesc = String(describing: mode)
            self.logger
                .debug(
                    "endpoint unavailable mode=\(modeDesc, privacy: .public) reason=\(reason, privacy: .public)")
        }
    }

    /// A direct URL naming this Mac's OpenClaw ID claw is served by its operator tunnel; the
    /// route generation is the endpoint's authority, so a replaced tunnel reconnects chat.
    private func publishDirectEndpoint(
        source: SourceSnapshot,
        url: URL,
        generation: UInt64) async throws -> GatewayConnection.EndpointSnapshot?
    {
        let operatorRoute: MacOpenClawIDOperatorLive? = if await MainActor.run(body: {
            MacOpenClawIDOperatorRoute.shared.serves(url)
        }) {
            try await MacOpenClawIDOperatorRoute.shared.current()
        } else {
            nil
        }
        guard await self.sourceIsCurrent(source, generation: generation) else { return nil }
        guard let operatorRoute else {
            return try await self.publishReadyEndpoint(source: source, url: url, generation: generation)
        }
        return try await self.publishReadyEndpoint(
            source: source,
            url: operatorRoute.logicalOrigin,
            generation: generation,
            routeAuthority: operatorRoute.generation,
            openClawIDTransport: operatorRoute.transport)
    }

    @discardableResult
    private func publishReadyEndpoint(
        source: SourceSnapshot,
        url: URL,
        generation: UInt64,
        routeAuthority: UInt64? = nil,
        tunnelRoute: RemoteTunnelManager.Route? = nil,
        openClawIDTransport: GatewayConnection.OpenClawIDTransport? = nil) async throws -> GatewayConnection
        .EndpointSnapshot?
    {
        let publicationRevision = self.routeRevision
        let publicationEnsureToken = self.remoteEnsure?.token
        guard await self.sourceIsCurrent(source, generation: generation),
              self.routeRevision == publicationRevision,
              self.remoteEnsure?.token == publicationEnsureToken,
              source.mode != .local || self.localUnavailableReason == nil
        else { throw CancellationError() }
        if let tunnelRoute {
            guard await self.deps.remoteRouteIsCurrent(tunnelRoute, source.sshConfiguration, {
                await self.sourceAdmitsTunnel(source, generation: generation)
            }) else { return nil }
        }
        guard await self.sourceIsCurrent(source, generation: generation),
              self.routeRevision == publicationRevision,
              self.remoteEnsure?.token == publicationEnsureToken,
              source.mode != .local || self.localUnavailableReason == nil,
              await self.deps.preparePrimaryGateway(source),
              await self.sourceIsCurrent(source, generation: generation),
              self.routeRevision == publicationRevision,
              self.remoteEnsure?.token == publicationEnsureToken,
              source.mode != .local || self.localUnavailableReason == nil
        else { throw CancellationError() }
        if let tunnelRoute {
            guard await self.deps.remoteRouteIsCurrent(tunnelRoute, source.sshConfiguration, {
                await self.sourceAdmitsTunnel(source, generation: generation)
            }) else { return nil }
        }
        guard await self.sourceIsCurrent(source, generation: generation),
              self.routeRevision == publicationRevision,
              self.remoteEnsure?.token == publicationEnsureToken,
              source.mode != .local || self.localUnavailableReason == nil
        else { throw CancellationError() }
        let routeAuthority = tunnelRoute?.generation ?? routeAuthority
        // SourceSnapshot owns route credentials and identity. Publish every ready
        // path through one derivation so local, direct, and tunnel routes cannot drift.
        // The OpenClaw ID tunnel key is the credential; configured shared secrets belong
        // to whatever Gateway they were saved for and never travel to the claw.
        let credentials = try? self.remoteCredentials?.get()
        let token = openClawIDTransport == nil ? source.token ?? credentials?.token : nil
        let password = openClawIDTransport == nil ? source.password ?? credentials?.password : nil
        let mode: AppState.ConnectionMode = source.mode == .local ? .local : .remote
        let tls = GatewayTLSRoute.resolve(
            url: url,
            connectionMode: mode,
            configuredFingerprint: mode == .local ? nil : source.remoteTLSFingerprint)
        let changed = self.resolvedEndpoint.map { endpoint in
            endpoint.config.url != url ||
                endpoint.config.token != token ||
                endpoint.config.password != password ||
                !GatewayTLSRoute.hasSameConnectionIdentity(endpoint.tls, tls) ||
                endpoint.deviceAuthGatewayID != source.deviceAuthGatewayID ||
                endpoint.routeAuthority != routeAuthority
        } ?? false
        if changed {
            self.endpointRevision.withValue { $0 &+= 1 }
        }
        // First readiness keeps its admitted authority; source replacement and
        // endpoint loss already retired it. Do not discard the first handshake result.
        let endpoint = GatewayConnection.EndpointSnapshot(
            config: (url, token, password),
            tls: tls,
            routeAuthority: routeAuthority,
            deviceAuthGatewayID: source.deviceAuthGatewayID,
            revision: self.routeRevision,
            openClawIDTransport: openClawIDTransport,
            sourceSelection: source)
        self.resolvedEndpoint = endpoint
        self.setState(.ready(
            mode: mode,
            url: url,
            token: token,
            password: password,
            routeRevision: self.routeRevision))
        return endpoint
    }
}

extension GatewayEndpointStore.SourceSnapshot {
    func hasSameConnectionIdentity(as other: Self) -> Bool {
        guard self.mode == other.mode else { return false }
        if self.mode == .unconfigured { return true }
        guard self.token == other.token, self.password == other.password,
              self.remoteSecretInputs == other.remoteSecretInputs,
              self.deviceAuthGatewayID == other.deviceAuthGatewayID
        else { return false }
        if self.mode == .local {
            return self.localHost == other.localHost && self.localPort == other.localPort &&
                self.scheme == other.scheme
        }
        guard self.remoteTransport == other.remoteTransport,
              self.remoteTLSFingerprint == other.remoteTLSFingerprint
        else { return false }
        return self.remoteTransport == .direct
            ? self.directRemoteURL == other.directRemoteURL
            : self.sshRouteIdentity == other.sshRouteIdentity && self.scheme == other.scheme
    }
}

extension GatewayEndpointStore {
    private func currentSourceSnapshot() async throws -> SourceSnapshot {
        try Task.checkCancellation()
        var generation = self.resolutionGeneration
        let source = try await deps.sourceSnapshot()
        try Task.checkCancellation()
        // An overlapping adoption may be older or newer than this read. Revalidate
        // the original source without retargeting it; identical reads share authority.
        while self.resolutionGeneration != generation, self.activeSource != source {
            generation = self.resolutionGeneration
            let current = try await deps.sourceSnapshot()
            try Task.checkCancellation()
            guard current == source else { throw CancellationError() }
        }
        return source
    }

    func maybeFallbackToTailnet(from currentURL: URL) async -> GatewayConnection.EndpointSnapshot? {
        guard let expectedEndpoint = resolvedEndpoint,
              expectedEndpoint.config.url == currentURL
        else { return nil }
        let currentHost = currentURL.host?.lowercased() ?? ""
        guard currentHost == "127.0.0.1" || currentHost == "localhost",
              let source = try? await self.currentSourceSnapshot() else { return nil }
        let fallbackHost = source.localHost.lowercased()
        guard !Task.isCancelled,
              source.mode == .local,
              source.bindMode == "tailnet",
              fallbackHost != "127.0.0.1",
              fallbackHost != "localhost",
              self.resolvedEndpoint?.revision == expectedEndpoint.revision,
              self.resolvedEndpoint?.config.url == currentURL
        else { return nil }
        // Validate the captured endpoint before adopting its intentional replacement.
        let generation = self.adoptSource(source)
        guard let url = try? Self.localGatewayURL(
            scheme: source.scheme, host: source.localHost, port: source.localPort, bindMode: source.bindMode),
            await self.sourceIsCurrent(
                source,
                generation: generation) else { return nil }
        self.logger.info("auto bind fallback to tailnet host=\(source.localHost, privacy: .public)")
        return try? await self.publishReadyEndpoint(source: source, url: url, generation: generation)
    }
}

extension GatewayEndpointStore {
    private struct LiveAppSnapshot: Sendable {
        let mode: AppState.ConnectionMode
        let configIsCurrent: Bool
        let generation: UInt64
        let tailscaleIP: String?
    }

    private static func liveSourceSnapshot() async throws -> SourceSnapshot {
        try await self.liveSourceSnapshot(
            appSnapshot: {
                LiveAppSnapshot(
                    mode: AppStateStore.shared.connectionMode,
                    configIsCurrent: AppStateStore.shared.gatewayConfigIsCurrentForRouting,
                    generation: AppStateStore.shared.gatewayRoutingGeneration,
                    tailscaleIP: TailscaleService.shared.tailscaleIP)
            },
            acceptSource: { source in
                AppStateStore.shared.gatewayRoutingGeneration == source.routingGeneration
            },
            profile: .current,
            beforeConfigRead: {})
    }

    static func liveSourceIsCurrent(
        _ source: SourceSnapshot,
        currentRoutingGeneration: UInt64,
        currentTailnetIP: String?) -> Bool
    {
        guard source.routingGeneration == currentRoutingGeneration else { return false }
        guard source.mode == .local, source.bindMode == "tailnet" else { return true }
        return source.localHost == self.resolveLocalGatewayHost(
            bindMode: source.bindMode,
            customBindHost: nil,
            tailscaleIP: currentTailnetIP)
    }

    private static func liveSourceSnapshot(
        appSnapshot: @escaping @MainActor @Sendable () -> LiveAppSnapshot,
        acceptSource: @escaping @MainActor @Sendable (SourceSnapshot) -> Bool,
        profile: AppProfile,
        beforeConfigRead: @escaping @Sendable () async -> Void) async throws -> SourceSnapshot
    {
        // Capture MainActor-owned selection facts before reading config. The
        // post-build generation check rejects any interleaving route edit.
        let app = await appSnapshot()
        await beforeConfigRead()
        let root = OpenClawConfigFile.loadDict()
        let env = ProcessInfo.processInfo.environment
        let configMode = ConnectionModeResolver.resolve(root: root).mode
        // App selection is persisted asynchronously. Refuse to resolve either
        // side while the MainActor selection and canonical config disagree.
        let mode = self.effectiveSourceMode(
            appMode: app.mode,
            configMode: configMode,
            configIsCurrent: app.configIsCurrent)
        let isRemote = mode == .remote
        let launchdSnapshot = mode == .local ? GatewayLaunchAgentManager.launchdConfigSnapshot() : nil
        let bindMode = self.resolveGatewayBindMode(root: root, env: env)
        let customBindHost = self.resolveGatewayCustomBindHost(root: root)
        let tailscaleIP = bindMode == "tailnet"
            ? app.tailscaleIP ?? TailscaleNetwork.detectTailnetIPv4()
            : nil
        let localPort = self.resolveGatewayPort(root: root, env: env, profile: profile)
        let remoteResolution = GatewayRemoteConfig.resolveTransportResolution(root: root)
        let sshRouteIdentity: SSHRouteIdentity?
        if mode == .remote, remoteResolution.transport == .ssh {
            let sshSettings = CommandResolver.connectionSettings(configRoot: root)
            sshRouteIdentity = SSHRouteIdentity(
                target: sshSettings.target,
                identity: sshSettings.identity.trimmingCharacters(in: .whitespacesAndNewlines),
                hostKeyPolicy: sshSettings.sshHostKeyPolicy.rawValue,
                effectiveRemotePort: CommandResolver.parseSSHTarget(sshSettings.target).map {
                    RemotePortTunnel.ports(root: root, sshHost: $0.host).remote
                },
                configuredRemotePort: GatewayRemoteConfig.resolveRemotePort(root: root),
                configuredRemoteURL: GatewayRemoteConfig.resolveUrlString(root: root))
        } else {
            sshRouteIdentity = nil
        }
        let deviceAuthGatewayID = GatewayDiscoveryPreferences.deviceAuthGatewayID(root: root, connectionMode: mode)
        func credential(_ kind: Credential) -> String? {
            guard mode != .unconfigured else { return nil }
            return self.resolveGatewayCredential(
                kind,
                isRemote: isRemote,
                root: root,
                env: env,
                launchdSnapshot: launchdSnapshot)
        }

        var source = SourceSnapshot(
            routingGeneration: app.generation,
            mode: mode,
            token: credential(.token),
            password: credential(.password),
            deviceAuthGatewayID: deviceAuthGatewayID,
            localPort: localPort,
            localHost: self.resolveLocalGatewayHost(
                bindMode: bindMode,
                customBindHost: customBindHost,
                tailscaleIP: tailscaleIP),
            scheme: self.resolveGatewayScheme(root: root, env: env),
            bindMode: bindMode,
            remoteTransport: remoteResolution.transport,
            directRemoteURL: remoteResolution.directURL,
            remoteTLSFingerprint: isRemote ? GatewayRemoteConfig.resolveTLSFingerprint(root: root) : nil,
            sshRouteIdentity: sshRouteIdentity)
        if isRemote, remoteResolution.transport == .ssh {
            source.sshConfigurationResult = Result {
                try RemotePortTunnel.configuration(root: root)
            }.mapError { SSHConfigurationFailure(underlyingError: $0 as NSError) }
        }
        if isRemote, source.token == nil, source.password == nil,
           let gateway = root["gateway"] as? [String: Any],
           let remote = gateway["remote"] as? [String: Any],
           !GatewayRemoteConfig.credentialReferences(in: remote).isEmpty
        {
            let usesOperatorRoute = await MainActor.run {
                remoteResolution.directURL.map { MacOpenClawIDOperatorRoute.shared.serves($0) } ?? false
            }
            if !usesOperatorRoute {
                let inputs: [Any] = [remote, root["secrets"] ?? NSNull(), root["database"] ?? NSNull()]
                source.remoteSecretInputs = try JSONSerialization.data(withJSONObject: inputs, options: [.sortedKeys])
            }
        }
        let selectionIsCurrent = await acceptSource(source)
        guard selectionIsCurrent, !Task.isCancelled else {
            // An obsolete read is not an unconfigured selection. Do not publish
            // a fabricated route that can retire the newer selection's authority.
            throw CancellationError()
        }
        return source
    }

    static func effectiveSourceMode(
        appMode: AppState.ConnectionMode,
        configMode: AppState.ConnectionMode,
        configIsCurrent: Bool) -> AppState.ConnectionMode
    {
        guard configIsCurrent, configMode == appMode else { return .unconfigured }
        return appMode
    }

    private static func resolveGatewayPort(
        root: [String: Any],
        env: [String: String],
        defaults: UserDefaults = AppDefaults.standard,
        profile: AppProfile) -> Int
    {
        GatewayEnvironment.resolvedGatewayPort(
            environment: env,
            configPort: OpenClawConfigFile.gatewayPort(root: root),
            storedPort: defaults.integer(forKey: "gatewayPort"),
            profile: profile)
    }

    private static func resolveGatewayBindMode(
        root: [String: Any],
        env: [String: String]) -> String?
    {
        let gateway = root["gateway"] as? [String: Any]
        for candidate in [env["OPENCLAW_GATEWAY_BIND"], gateway?["bind"] as? String] {
            guard let candidate else { continue }
            let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if self.supportedBindModes.contains(trimmed) {
                return trimmed
            }
        }
        return nil
    }

    private static func resolveGatewayCustomBindHost(root: [String: Any]) -> String? {
        let gateway = root["gateway"] as? [String: Any]
        return (gateway?["customBindHost"] as? String)?.nonEmpty
    }

    private static func resolveGatewayScheme(
        root: [String: Any],
        env: [String: String]) -> String
    {
        if let envValue = env["OPENCLAW_GATEWAY_TLS"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !envValue.isEmpty
        {
            return (envValue == "1" || envValue.lowercased() == "true") ? "wss" : "ws"
        }
        if let gateway = root["gateway"] as? [String: Any],
           let tls = gateway["tls"] as? [String: Any],
           let enabled = tls["enabled"] as? Bool
        {
            return enabled ? "wss" : "ws"
        }
        return "ws"
    }

    private static func resolveLocalGatewayHost(
        bindMode: String?,
        customBindHost: String?,
        tailscaleIP: String?) -> String
    {
        switch bindMode {
        case "tailnet":
            tailscaleIP ?? "127.0.0.1"
        case "custom":
            customBindHost ?? ""
        default:
            "127.0.0.1"
        }
    }
}

extension GatewayEndpointStore {
    static func localEndpoint(
        hostingBesideRemotePrimary: Bool,
        root: [String: Any] = OpenClawConfigFile.loadDict()) throws -> GatewayConnection.EndpointSnapshot
    {
        let port = GatewayEnvironment.gatewayPort(root: root)
        var conflict = GatewayEnvironment.profileGatewayPortConflict()
        let remoteURL = GatewayRemoteConfig.resolveGatewayUrl(root: root)
        let primaryUsesLoopback = GatewayRemoteConfig.resolveTransport(root: root) == .ssh ||
            remoteURL?.host.map(LoopbackHost.isLoopbackHost) == true
        if conflict == nil, hostingBesideRemotePrimary,
           primaryUsesLoopback, port == RemotePortTunnel.localPort(root: root)
        {
            conflict = "Local Gateway port \(port) is also used by the remote primary connection. " +
                "Use distinct ports for gateway.port and gateway.remote.url, then retry."
        }
        if let conflict {
            throw LocalPortConflict(message: conflict)
        }
        return try self.localEndpoint(
            config: self.localConfig(
                root: root,
                env: ProcessInfo.processInfo.environment,
                launchdSnapshot: GatewayLaunchAgentManager.launchdConfigSnapshot(),
                tailscaleIP: TailscaleNetwork.detectTailnetIPv4(),
                port: port),
            deviceAuthGatewayID: GatewayDiscoveryPreferences.deviceAuthGatewayID(root: root, connectionMode: .local))
    }

    private static func localEndpoint(
        config: GatewayConnection.Config,
        deviceAuthGatewayID: String?,
        revision: UInt64? = nil) -> GatewayConnection.EndpointSnapshot
    {
        GatewayConnection.EndpointSnapshot(
            config: config,
            tls: GatewayTLSRoute.resolve(
                url: config.url,
                connectionMode: .local,
                configuredFingerprint: nil),
            routeAuthority: nil,
            deviceAuthGatewayID: deviceAuthGatewayID,
            revision: revision)
    }

    private static func localConfig(
        root: [String: Any],
        env: [String: String],
        launchdSnapshot: LaunchAgentPlistSnapshot?,
        tailscaleIP: String?,
        port: Int) throws -> GatewayConnection.Config
    {
        let bind = self.resolveGatewayBindMode(root: root, env: env)
        let customBindHost = self.resolveGatewayCustomBindHost(root: root)
        let scheme = self.resolveGatewayScheme(root: root, env: env)
        let host = self.resolveLocalGatewayHost(
            bindMode: bind,
            customBindHost: customBindHost,
            tailscaleIP: tailscaleIP)
        func credential(_ kind: Credential) -> String? {
            self.resolveGatewayCredential(
                kind,
                isRemote: false,
                root: root,
                env: env,
                launchdSnapshot: launchdSnapshot)
        }
        let token = credential(.token)
        let password = credential(.password)
        return try (
            url: self.localGatewayURL(scheme: scheme, host: host, port: port, bindMode: bind),
            token: token,
            password: password)
    }

    private static func localGatewayURL(scheme: String, host: String, port: Int, bindMode: String?) throws -> URL {
        // Match Gateway custom-bind validation; bracketing IPv6 would advertise an unsupported route.
        if bindMode == "custom", IPv4Address(host) == nil {
            throw LocalEndpointUnavailable(message:
                "gateway.customBindHost must be a valid IPv4 address when gateway.bind=custom. " +
                    "Correct the configuration and retry.")
        }
        var components = URLComponents()
        components.scheme = scheme
        components.host = host
        components.port = port
        guard let url = components.url else {
            throw LocalEndpointUnavailable(
                message: "Invalid local Gateway endpoint. Correct the Gateway configuration and retry.")
        }
        return url
    }

    private static func normalizeDashboardPath(_ rawPath: String?) -> String {
        let trimmed = (rawPath ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "/" }
        let withLeadingSlash = trimmed.hasPrefix("/") ? trimmed : "/" + trimmed
        return withLeadingSlash.hasSuffix("/") ? withLeadingSlash : withLeadingSlash + "/"
    }

    private static func localControlUiBasePath() -> String {
        let root = OpenClawConfigFile.loadDict()
        let gateway = root["gateway"] as? [String: Any]
        let controlUi = gateway?["controlUi"] as? [String: Any]
        return self.normalizeDashboardPath(controlUi?["basePath"] as? String)
    }

    /// Dashboard fragments and Gateway URL userinfo can contain credentials.
    /// Redact diagnostic output without changing the endpoint used for navigation.
    static func diagnosticURLString(for url: URL) -> String {
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return "<unparseable-url>"
        }
        components.user = nil
        components.password = nil
        components.fragment = nil
        return components.url?.absoluteString ?? "<unparseable-url>"
    }

    static func dashboardURL(
        for config: GatewayConnection.Config,
        mode: AppState.ConnectionMode,
        localBasePath: String? = nil,
        remoteBasePath: String? = nil,
        authToken: String? = nil) throws -> URL
    {
        // The OpenClaw ID claw hostname is a browser-loader site; this Mac reaches its Control UI
        // through the operator tunnel's cookie-gated loopback proxy instead.
        let gatewayURL = MacOpenClawIDOperatorRoute.dashboardRoute(for: config.url).map {
            URL(string: "ws://\($0.url.host ?? "127.0.0.1"):\($0.url.port ?? 0)/") ?? config.url
        } ?? config.url
        guard var components = URLComponents(url: gatewayURL, resolvingAgainstBaseURL: false) else {
            throw NSError(domain: "Dashboard", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Invalid gateway URL",
            ])
        }
        switch components.scheme?.lowercased() {
        case "ws":
            components.scheme = "http"
        case "wss":
            components.scheme = "https"
        default:
            components.scheme = "http"
        }

        let urlPath = self.normalizeDashboardPath(components.path)
        if urlPath != "/" {
            components.path = urlPath
        } else if mode == .local {
            let fallbackPath = localBasePath ?? self.localControlUiBasePath()
            components.path = self.normalizeDashboardPath(fallbackPath)
        } else {
            // Tunnels and bare host:port URLs carry no mount; the connected Gateway advertises it.
            components.path = self.normalizeDashboardPath(remoteBasePath)
        }

        let tokenCandidate = authToken ?? config.token
        components.queryItems = nil
        if let token = tokenCandidate?.nonEmpty {
            var fragment = URLComponents()
            fragment.queryItems = [URLQueryItem(name: "token", value: token)]
            components.fragment = fragment.percentEncodedQuery
        } else {
            components.fragment = nil
        }
        guard let url = components.url else {
            throw NSError(domain: "Dashboard", code: 2, userInfo: [
                NSLocalizedDescriptionKey: "Failed to build the Gateway URL",
            ])
        }
        return url
    }
}

#if DEBUG
extension GatewayEndpointStore {
    @MainActor
    static func _testLiveSourceSnapshot(
        state: AppState,
        profile: AppProfile = .current,
        beforeConfigRead: @escaping @Sendable () async -> Void) async throws -> SourceSnapshot
    {
        try await self.liveSourceSnapshot(
            appSnapshot: {
                LiveAppSnapshot(
                    mode: state.connectionMode,
                    configIsCurrent: state.gatewayConfigIsCurrentForRouting,
                    generation: state.gatewayRoutingGeneration,
                    tailscaleIP: nil)
            },
            acceptSource: { source in
                state.gatewayRoutingGeneration == source.routingGeneration
            },
            profile: profile,
            beforeConfigRead: beforeConfigRead)
    }

    static func _testResolveLocalGatewayHost(
        bindMode: String?,
        tailscaleIP: String?,
        customBindHost: String? = nil) -> String
    {
        self.resolveLocalGatewayHost(
            bindMode: bindMode,
            customBindHost: customBindHost,
            tailscaleIP: tailscaleIP)
    }

    static func _testLocalConfig(
        root: [String: Any],
        env: [String: String],
        launchdSnapshot: LaunchAgentPlistSnapshot? = nil,
        tailscaleIP: String? = nil) throws -> GatewayConnection.Config
    {
        try self.localConfig(
            root: root,
            env: env,
            launchdSnapshot: launchdSnapshot,
            tailscaleIP: tailscaleIP,
            port: GatewayEnvironment.gatewayPort())
    }
}
#endif
