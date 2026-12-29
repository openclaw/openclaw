import Foundation
import Network
import Observation
import OpenClawKit

struct DiscoveryTimeouts: Sendable {
    var milliseconds: @Sendable (String) -> Int? = { NativeTimeouts.overrideMilliseconds($0) }

    func seconds(_ key: String, default fallback: TimeInterval) -> TimeInterval {
        self.milliseconds(key).map { Double($0) / 1000 } ?? fallback
    }

    struct ProbeWindow: Sendable {
        let seconds: TimeInterval
        let includesStatus: Bool
    }

    func probeWindow(_ key: String, default fallback: TimeInterval) -> ProbeWindow {
        guard let ms = self.milliseconds(key) else { return ProbeWindow(seconds: fallback, includesStatus: false) }
        return ProbeWindow(seconds: Double(ms) / 1000, includesStatus: true)
    }
}

@MainActor
@Observable
public final class GatewayDiscoveryModel {
    public struct LocalIdentity: Equatable, Sendable {
        public var hostTokens: Set<String>
        public var displayTokens: Set<String>

        public init(hostTokens: Set<String>, displayTokens: Set<String>) {
            self.hostTokens = hostTokens
            self.displayTokens = displayTokens
        }
    }

    public struct DiscoveredGateway: Identifiable, Equatable, Encodable, Sendable {
        public var id: String {
            self.stableID
        }

        public var displayName: String
        // Resolved service endpoint (SRV + A/AAAA). Used for routing; do not trust TXT for routing.
        public var serviceHost: String?
        public var servicePort: Int?
        public var lanHost: String?
        public var tailnetDns: String?
        public var sshPort: Int
        public var gatewayPort: Int?
        public var gatewayTls: Bool
        public var gatewayDirectReachable: Bool
        public var cliPath: String?
        public var stableID: String
        public var debugID: String
        public var isLocal: Bool

        private enum CodingKeys: String, CodingKey {
            case displayName, lanHost, tailnetDns, sshPort, gatewayPort, gatewayTls
            case gatewayDirectReachable, cliPath, stableID, debugID, isLocal
        }

        public init(
            displayName: String,
            serviceHost: String? = nil,
            servicePort: Int? = nil,
            lanHost: String? = nil,
            tailnetDns: String? = nil,
            sshPort: Int,
            gatewayPort: Int? = nil,
            gatewayTls: Bool = false,
            gatewayDirectReachable: Bool = false,
            cliPath: String? = nil,
            stableID: String,
            debugID: String,
            isLocal: Bool)
        {
            self.displayName = displayName
            self.serviceHost = serviceHost
            self.servicePort = servicePort
            self.lanHost = lanHost
            self.tailnetDns = tailnetDns
            self.sshPort = sshPort
            self.gatewayPort = gatewayPort
            self.gatewayTls = gatewayTls
            self.gatewayDirectReachable = gatewayDirectReachable
            self.cliPath = cliPath
            self.stableID = stableID
            self.debugID = debugID
            self.isLocal = isLocal
        }
    }

    public var gateways: [DiscoveredGateway] = []
    public var statusText: String = GatewayDiscoveryStatusText.idle

    private let browserSession = GatewayDiscoveryBrowserSession()
    private var generation: UInt64 = 0
    private var resultsByDomain: [String: Set<NWBrowser.Result>] = [:]
    private var gatewaysByDomain: [String: [DiscoveredGateway]] = [:]
    private var localIdentity: LocalIdentity
    private let localDisplayName: @Sendable () -> String?
    @ObservationIgnored private var localIdentityTask: Task<Void, Never>?
    private let timeouts: DiscoveryTimeouts
    let filterLocalGateways: Bool
    private var resolvedServiceByID: [String: ResolvedGatewayService] = [:]
    private var pendingServiceResolvers: [String: BonjourServiceResolver<ResolvedGatewayService>] = [:]
    private var wideAreaFallbackTask: Task<Void, Never>?
    private var wideAreaFallback: (domain: String, beacons: [WideAreaGatewayBeacon])?
    private var tailscaleServeFallbackTask: Task<Void, Never>?
    private var tailscaleServeFallbackBeacons: [TailscaleServeGatewayBeacon] = []

    public convenience init(
        localDisplayName: @autoclosure @escaping @Sendable () -> String? = nil,
        filterLocalGateways: Bool = true)
    {
        self.init(
            localDisplayName: localDisplayName(),
            filterLocalGateways: filterLocalGateways,
            timeoutOverride: { NativeTimeouts.overrideMilliseconds($0) })
    }

    public init(
        localDisplayName: @autoclosure @escaping @Sendable () -> String? = nil,
        filterLocalGateways: Bool = true,
        timeoutOverride: @escaping @Sendable (String) -> Int?)
    {
        self.timeouts = DiscoveryTimeouts(milliseconds: timeoutOverride)
        self.filterLocalGateways = filterLocalGateways
        self.localDisplayName = localDisplayName
        // ProcessInfo.hostName can perform DNS and prompt for Local Network access.
        // Defer it and the caller's display-name expression until discovery is requested.
        self.localIdentity = LocalIdentity(hostTokens: [], displayTokens: [])
    }

    deinit {
        // Cancellation is thread-safe; isolated deinit can crash when SwiftUI discards a model outside a task.
        self.localIdentityTask?.cancel()
    }

    public func start() {
        if self.browserSession.isRunning { return }
        // Host resolution belongs to active discovery, not discarded SwiftUI models.
        self.refreshLocalIdentity()

        self.browserSession.start(
            queueLabelPrefix: "ai.openclaw.macos.gateway-discovery",
            onState: { [weak self] _, _, status in
                self?.statusText = status
            },
            onResults: { [weak self] domain, results in
                guard let self else { return }
                self.resultsByDomain[domain] = results
                self.updateGateways(for: domain, results: results)
                self.recomputeGateways()
            })

        self.scheduleWideAreaFallback()
        self.scheduleTailscaleServeFallback()
    }

    @_disfavoredOverload
    public func refreshWideAreaFallbackNow() {
        self.refreshWideAreaFallbackNow(timeoutSeconds: self.timeouts.seconds("macos.discovery.refresh", default: 5))
    }

    public func refreshWideAreaFallbackNow(timeoutSeconds: TimeInterval) {
        guard let domain = OpenClawBonjour.wideAreaGatewayServiceDomain else { return }
        self.refreshLocalIdentity()
        self.wideAreaFallbackTask?.cancel()
        let generation = self.generation
        self.wideAreaFallbackTask = Task.detached(priority: .utility) { [weak self, timeouts] in
            guard !Task.isCancelled else { return }
            let beacons = await WideAreaGatewayDiscovery.discover(
                timeoutSeconds: timeoutSeconds,
                timeouts: timeouts)
            await MainActor.run { [weak self] in
                guard let self, self.generation == generation, !Task.isCancelled else { return }
                self.wideAreaFallback = (domain, beacons)
                self.recomputeGateways()
            }
        }
    }

    @_disfavoredOverload
    public func refreshTailscaleServeFallbackNow() {
        self.refreshTailscaleServeFallbackNow(probeWindow: self.timeouts.probeWindow(
            "macos.discovery.refresh",
            default: 5))
    }

    public func refreshTailscaleServeFallbackNow(timeoutSeconds: TimeInterval) {
        self.refreshTailscaleServeFallbackNow(probeWindow: .init(seconds: timeoutSeconds, includesStatus: false))
    }

    private func refreshTailscaleServeFallbackNow(probeWindow: DiscoveryTimeouts.ProbeWindow) {
        self.refreshLocalIdentity()
        self.tailscaleServeFallbackTask?.cancel()
        let generation = self.generation
        self.tailscaleServeFallbackTask = Task.detached(priority: .utility) { [weak self, timeouts] in
            guard !Task.isCancelled else { return }
            let beacons = await TailscaleServeGatewayDiscovery.discover(
                probeWindow: probeWindow,
                timeouts: timeouts)
            await MainActor.run { [weak self] in
                guard let self, self.generation == generation, !Task.isCancelled else { return }
                self.tailscaleServeFallbackBeacons = beacons
                self.recomputeGateways()
            }
        }
    }

    @_disfavoredOverload
    public func refreshRemoteFallbackNow() {
        self.refreshWideAreaFallbackNow()
        self.refreshTailscaleServeFallbackNow()
    }

    public func refreshRemoteFallbackNow(timeoutSeconds: TimeInterval) {
        self.refreshWideAreaFallbackNow(timeoutSeconds: timeoutSeconds)
        self.refreshTailscaleServeFallbackNow(timeoutSeconds: timeoutSeconds)
    }

    public func stop() {
        self.generation &+= 1
        self.localIdentityTask?.cancel()
        self.localIdentityTask = nil
        self.browserSession.stop()
        self.resultsByDomain = [:]
        self.gatewaysByDomain = [:]
        self.resolvedServiceByID = [:]
        self.pendingServiceResolvers.values.forEach { $0.cancel() }
        self.pendingServiceResolvers = [:]
        self.wideAreaFallbackTask?.cancel()
        self.wideAreaFallbackTask = nil
        self.wideAreaFallback = nil
        self.tailscaleServeFallbackTask?.cancel()
        self.tailscaleServeFallbackTask = nil
        self.tailscaleServeFallbackBeacons = []
        self.gateways = []
        self.statusText = GatewayDiscoveryStatusText.stopped
    }

    private var wideAreaFallbackGateways: [DiscoveredGateway] {
        guard let fallback = self.wideAreaFallback else { return [] }
        return fallback.beacons.map { beacon in
            let stableID = "wide-area|\(fallback.domain)|\(beacon.instanceName)"
            let isLocal = Self.isLocalGateway(
                lanHost: beacon.lanHost,
                tailnetDns: beacon.tailnetDns,
                displayName: beacon.displayName,
                serviceName: beacon.instanceName,
                local: self.localIdentity)
            return DiscoveredGateway(
                displayName: beacon.displayName,
                serviceHost: beacon.host,
                servicePort: beacon.port,
                lanHost: beacon.lanHost,
                tailnetDns: beacon.tailnetDns,
                sshPort: beacon.sshPort ?? 22,
                gatewayPort: beacon.gatewayPort,
                gatewayTls: beacon.gatewayTls,
                gatewayDirectReachable: beacon.gatewayDirectReachable,
                cliPath: beacon.cliPath,
                stableID: stableID,
                debugID: "\(beacon.instanceName)@\(beacon.host):\(beacon.port)",
                isLocal: isLocal)
        }
    }

    private var tailscaleServeFallbackGateways: [DiscoveredGateway] {
        self.tailscaleServeFallbackBeacons.map { beacon in
            let stableID = "tailscale-serve|\(beacon.tailnetDns.lowercased())"
            let isLocal = Self.isLocalGateway(
                lanHost: nil,
                tailnetDns: beacon.tailnetDns,
                displayName: beacon.displayName,
                serviceName: nil,
                local: self.localIdentity)
            return DiscoveredGateway(
                displayName: beacon.displayName,
                serviceHost: beacon.host,
                servicePort: beacon.port,
                lanHost: nil,
                tailnetDns: beacon.tailnetDns,
                sshPort: 22,
                gatewayPort: beacon.port,
                gatewayTls: true,
                gatewayDirectReachable: true,
                cliPath: nil,
                stableID: stableID,
                debugID: "\(beacon.host):\(beacon.port)",
                isLocal: isLocal)
        }
    }

    private func recomputeGateways() {
        let primary = self.sortedDeduped(gateways: self.gatewaysByDomain.values.flatMap(\.self))
        // Bonjour can return only "local" results for the wide-area domain (or no results at all),
        // and cross-network setups may rely on Tailscale Serve without DNS-SD.
        let fallback = self.wideAreaFallbackGateways + self.tailscaleServeFallbackGateways
        let combined = fallback.isEmpty ? primary : self.sortedDeduped(gateways: primary + fallback)
        self.gateways = self.filterLocalGateways ? combined.filter { !$0.isLocal } : combined
    }

    private func updateGateways(for domain: String, results: Set<NWBrowser.Result>) {
        self.gatewaysByDomain[domain] = results.compactMap { result -> DiscoveredGateway? in
            guard case let .service(name, type, resultDomain, _) = result.endpoint else { return nil }

            let decodedName = BonjourEscapes.decode(name)
            let stableID = GatewayEndpointID.stableID(result.endpoint)
            let resolved = self.resolvedServiceByID[stableID]
            let resolvedTXT = resolved?.txt ?? [:]
            let txt = Self.txtDictionary(from: result).merging(
                resolvedTXT,
                uniquingKeysWith: { _, new in new })

            let advertisedName = txt["displayName"]
                .map(GatewayDiscoveryText.prettifyInstanceName)
                .flatMap { $0.isEmpty ? nil : $0 }
            let prettyName =
                advertisedName ?? Self.prettifyServiceName(decodedName)

            let parsedTXT = Self.parseGatewayTXT(txt)

            // Always attempt NetService resolution for the endpoint (host/port and TXT).
            // TXT is unauthenticated; do not use it for routing.
            if resolved == nil {
                self.ensureServiceResolution(
                    stableID: stableID,
                    serviceName: name,
                    type: type,
                    domain: resultDomain)
            }

            let isLocal = Self.isLocalGateway(
                lanHost: parsedTXT.lanHost,
                tailnetDns: parsedTXT.tailnetDns,
                displayName: prettyName,
                serviceName: decodedName,
                local: self.localIdentity)
            return DiscoveredGateway(
                displayName: prettyName,
                serviceHost: resolved?.host,
                servicePort: resolved?.port,
                lanHost: parsedTXT.lanHost,
                tailnetDns: parsedTXT.tailnetDns,
                sshPort: parsedTXT.sshPort,
                gatewayPort: parsedTXT.gatewayPort,
                gatewayTls: parsedTXT.gatewayTls,
                gatewayDirectReachable: parsedTXT.gatewayDirectReachable,
                cliPath: parsedTXT.cliPath,
                stableID: stableID,
                debugID: GatewayEndpointID.prettyDescription(result.endpoint),
                isLocal: isLocal)
        }
        .sorted { $0.displayName.localizedCaseInsensitiveCompare($1.displayName) == .orderedAscending }

        if let wideAreaDomain = OpenClawBonjour.wideAreaGatewayServiceDomain,
           domain == wideAreaDomain,
           self.hasUsableWideAreaResults
        {
            self.wideAreaFallback = nil
        }
    }

    private func scheduleWideAreaFallback() {
        guard let domain = OpenClawBonjour.wideAreaGatewayServiceDomain else { return }
        if OpenClawProcessInfo.isRunningTests { return }
        guard self.wideAreaFallbackTask == nil else { return }
        self.wideAreaFallbackTask = self.scheduleFallback(
            discover: { [timeouts] in
                await WideAreaGatewayDiscovery.discover(
                    timeoutSeconds: timeouts.seconds("macos.discovery.wideArea", default: 2.0),
                    timeouts: timeouts)
            },
            shouldContinue: { !$0.hasUsableWideAreaResults },
            backoff: { min(8.0, 0.6 + (Double($0) * 0.7)) },
            publish: { $0.wideAreaFallback = (domain, $1) })
    }

    private func scheduleTailscaleServeFallback() {
        if OpenClawProcessInfo.isRunningTests { return }
        guard self.tailscaleServeFallbackTask == nil else { return }
        self.tailscaleServeFallbackTask = self.scheduleFallback(
            discover: { [timeouts] in
                await TailscaleServeGatewayDiscovery.discover(
                    probeWindow: timeouts.probeWindow("macos.discovery.serve", default: 2.4),
                    timeouts: timeouts)
            },
            shouldContinue: {
                Self.shouldContinueTailscaleServeDiscovery(
                    currentGateways: $0.gateways,
                    tailscaleServeGateways: $0.tailscaleServeFallbackGateways)
            },
            backoff: { min(8.0, 0.8 + (Double($0) * 0.8)) },
            publish: { $0.tailscaleServeFallbackBeacons = $1 })
    }

    private func scheduleFallback<Beacon: Sendable>(
        discover: @escaping @Sendable () async -> [Beacon],
        shouldContinue: @escaping @MainActor @Sendable (GatewayDiscoveryModel) -> Bool,
        backoff: @escaping @Sendable (Int) -> TimeInterval,
        publish: @escaping @MainActor @Sendable (GatewayDiscoveryModel, [Beacon]) -> Void) -> Task<Void, Never>
    {
        let generation = self.generation
        return Task.detached(priority: .utility) { [weak self] in
            guard let self else { return }
            var attempt = 0
            let startedAt = Date()
            while !Task.isCancelled, Date().timeIntervalSince(startedAt) < 35.0 {
                guard await shouldContinue(self) else { return }

                // Remote discovery can race Tailscale startup or DNS publication.
                let beacons = await discover()
                if !beacons.isEmpty {
                    await MainActor.run { [weak self] in
                        guard let self, self.generation == generation, !Task.isCancelled else { return }
                        publish(self, beacons)
                        self.recomputeGateways()
                    }
                    return
                }

                attempt += 1
                try? await Task.sleep(nanoseconds: UInt64(backoff(attempt) * 1_000_000_000))
            }
        }
    }

    static func shouldContinueTailscaleServeDiscovery(
        currentGateways _: [DiscoveredGateway],
        tailscaleServeGateways: [DiscoveredGateway]) -> Bool
    {
        // Tailscale Serve is a parallel discovery source. DNS-SD results should not suppress the
        // probe, otherwise Serve-only gateways disappear as soon as any other remote gateway is found.
        tailscaleServeGateways.isEmpty
    }

    private var hasUsableWideAreaResults: Bool {
        guard let domain = OpenClawBonjour.wideAreaGatewayServiceDomain else { return false }
        guard let gateways = self.gatewaysByDomain[domain], !gateways.isEmpty else { return false }
        if !self.filterLocalGateways { return true }
        return gateways.contains(where: { !$0.isLocal })
    }

    static func dedupeKey(for gateway: DiscoveredGateway) -> String {
        if let host = gateway.serviceHost?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased(),
            !host.isEmpty,
            let port = gateway.servicePort,
            port > 0
        {
            return "endpoint|\(host):\(port)"
        }
        return "stable|\(gateway.stableID)"
    }

    private func sortedDeduped(gateways: [DiscoveredGateway]) -> [DiscoveredGateway] {
        var seen = Set<String>()
        let deduped = gateways.filter { gateway in
            let key = Self.dedupeKey(for: gateway)
            return seen.insert(key).inserted
        }
        return deduped.sorted {
            $0.displayName.localizedCaseInsensitiveCompare($1.displayName) == .orderedAscending
        }
    }

    private func updateGatewaysForAllDomains() {
        for (domain, results) in self.resultsByDomain {
            self.updateGateways(for: domain, results: results)
        }
    }

    private static func txtDictionary(from result: NWBrowser.Result) -> [String: String] {
        var merged: [String: String] = [:]

        if case let .bonjour(txt) = result.metadata {
            merged.merge(txt.dictionary, uniquingKeysWith: { _, new in new })
        }

        if let endpointTxt = result.endpoint.txtRecord?.dictionary {
            merged.merge(endpointTxt, uniquingKeysWith: { _, new in new })
        }

        return merged
    }

    public struct GatewayTXT: Equatable {
        public var lanHost: String?
        public var tailnetDns: String?
        public var sshPort: Int
        public var gatewayPort: Int?
        public var gatewayTls: Bool
        public var gatewayDirectReachable: Bool
        public var cliPath: String?
    }

    public static func parseGatewayTXT(_ txt: [String: String]) -> GatewayTXT {
        func positiveInteger(_ key: String) -> Int? {
            guard let value = GatewayDiscoveryText.txtValue(txt, key: key), let parsed = Int(value),
                  parsed > 0 else { return nil }
            return parsed
        }

        return GatewayTXT(
            lanHost: GatewayDiscoveryText.txtValue(txt, key: "lanHost"),
            tailnetDns: GatewayDiscoveryText.txtValue(txt, key: "tailnetDns"),
            sshPort: positiveInteger("sshPort") ?? 22,
            gatewayPort: positiveInteger("gatewayPort"),
            gatewayTls: GatewayDiscoveryText.txtBoolValue(txt, key: "gatewayTls"),
            gatewayDirectReachable: GatewayDiscoveryText.txtBoolValue(txt, key: "gatewayDirectReachable"),
            cliPath: GatewayDiscoveryText.txtValue(txt, key: "cliPath"))
    }

    public nonisolated static func buildSSHTarget(user: String, host: String, port: Int) -> String {
        var target = "\(user)@\(host)"
        if port != 22 {
            target += ":\(port)"
        }
        return target
    }

    private func ensureServiceResolution(
        stableID: String,
        serviceName: String,
        type: String,
        domain: String)
    {
        guard self.pendingServiceResolvers[stableID] == nil else { return }
        let generation = self.generation

        let resolver = BonjourServiceResolver(
            name: serviceName,
            type: type,
            domain: domain,
            resolve: { service in
                let txt = service.txtRecordData().map {
                    NetService.dictionary(fromTXTRecord: $0).compactMapValues { String(data: $0, encoding: .utf8) }
                } ?? [:]
                let host = BonjourServiceResolverSupport.normalizeHost(service.hostName)
                let port = service.port > 0 ? service.port : nil
                return ResolvedGatewayService(txt: txt, host: host, port: port)
            },
            completion: { [weak self] resolved in
                Task { @MainActor in
                    guard let self, self.generation == generation else { return }
                    self.pendingServiceResolvers[stableID] = nil
                    guard let resolved else { return }
                    self.resolvedServiceByID[stableID] = resolved
                    self.updateGatewaysForAllDomains()
                    self.recomputeGateways()
                }
            })

        self.pendingServiceResolvers[stableID] = resolver
        resolver.start()
    }

    private nonisolated static func prettifyServiceName(_ decodedName: String) -> String {
        let normalized = GatewayDiscoveryText.prettifyInstanceName(decodedName)
        var cleaned = normalized.replacingOccurrences(of: #"\s*-?gateway$"#, with: "", options: .regularExpression)
        cleaned = cleaned
            .replacingOccurrences(of: "_", with: " ")
            .replacingOccurrences(of: "-", with: " ")
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.isEmpty {
            cleaned = normalized
        }
        let words = cleaned.split(separator: " ")
        let titled = words.map { word -> String in
            let lower = word.lowercased()
            return lower.prefix(1).uppercased() + lower.dropFirst()
        }.joined(separator: " ")
        return titled.isEmpty ? normalized : titled
    }

    public nonisolated static func isLocalGateway(
        lanHost: String?,
        tailnetDns: String?,
        displayName: String?,
        serviceName: String?,
        local: LocalIdentity) -> Bool
    {
        self.normalizeHostToken(lanHost).map(local.hostTokens.contains) == true ||
            self.normalizeHostToken(tailnetDns).map(local.hostTokens.contains) == true ||
            self.normalizeDisplayToken(displayName).map(local.displayTokens.contains) == true ||
            self.normalizeServiceHostToken(serviceName).map(local.hostTokens.contains) == true
    }

    private func refreshLocalIdentity() {
        guard self.localIdentityTask == nil else { return }
        let knownIdentity = self.localIdentity
        let localDisplayName = self.localDisplayName
        self.localIdentityTask = Task.detached(priority: .utility) { [weak self] in
            guard !Task.isCancelled else { return }
            let processIdentity = Self.localIdentity(
                hostName: ProcessInfo.processInfo.hostName, displayName: localDisplayName())
            let resolvedIdentity = Self.localIdentity(
                hostName: Host.current().name,
                displayName: Host.current().localizedName)
            let merged = LocalIdentity(
                hostTokens: knownIdentity.hostTokens.union(processIdentity.hostTokens)
                    .union(resolvedIdentity.hostTokens),
                displayTokens: knownIdentity.displayTokens.union(processIdentity.displayTokens)
                    .union(resolvedIdentity.displayTokens))
            await MainActor.run { [weak self] in
                guard !Task.isCancelled, let self else { return }
                guard self.localIdentity != merged else { return }
                self.localIdentity = merged
                self.updateGatewaysForAllDomains()
                self.recomputeGateways()
            }
        }
    }

    private nonisolated static func localIdentity(hostName: String?, displayName: String?) -> LocalIdentity {
        LocalIdentity(
            hostTokens: Set(self.normalizeHostToken(hostName).map { [$0] } ?? []),
            displayTokens: Set(self.normalizeDisplayToken(displayName).map { [$0] } ?? []))
    }

    private nonisolated static func normalizeHostToken(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return nil }
        let lower = trimmed.lowercased()
        let strippedTrailingDot = lower.hasSuffix(".")
            ? String(lower.dropLast())
            : lower
        let withoutLocal = strippedTrailingDot.hasSuffix(".local")
            ? String(strippedTrailingDot.dropLast(6))
            : strippedTrailingDot
        let firstLabel = withoutLocal.split(separator: ".").first.map(String.init)
        let token = (firstLabel ?? withoutLocal).trimmingCharacters(in: .whitespacesAndNewlines)
        return token.isEmpty ? nil : token
    }

    private nonisolated static func normalizeDisplayToken(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let prettified = GatewayDiscoveryText.prettifyInstanceName(raw)
        let trimmed = prettified.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return nil }
        return trimmed.lowercased()
    }

    private nonisolated static func normalizeServiceHostToken(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let prettified = GatewayDiscoveryText.prettifyInstanceName(raw)
        let strippedGateway = prettified.replacingOccurrences(
            of: #"\s*-?\s*gateway$"#,
            with: "",
            options: .regularExpression)
        return self.normalizeHostToken(strippedGateway)
    }
}

struct ResolvedGatewayService: Equatable {
    var txt: [String: String]
    var host: String?
    var port: Int?
}
