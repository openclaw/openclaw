import Darwin
import Foundation
import Network
import OpenClawKit
import OSLog
import Subprocess

/// Port forwarding tunnel for remote mode.
///
/// Uses `ssh -N -L` to forward the remote gateway and widget sandbox ports to localhost.
final class RemotePortTunnel: @unchecked Sendable {
    private static let logger = Logger(subsystem: "ai.openclaw", category: "remote.tunnel")

    struct Configuration: Equatable, Sendable {
        let target: CommandResolver.SSHParsedTarget
        let identity: String
        let remotePort: Int
        let hostKeyPolicy: CommandResolver.SSHHostKeyPolicy
        let preferredLocalPort: UInt16?
        let reservedLocalPorts: Set<Int>
    }

    let localPort: UInt16
    var isRunning: Bool {
        self.process.isRunning
    }

    let processIdentifier: pid_t

    private let process: ManagedProcess
    private let stderrReader: PipeReadStream
    private let guardianReceipt: PortGuardian.Record

    private init(
        process: ManagedProcess,
        processIdentifier: pid_t,
        localPort: UInt16,
        stderrReader: PipeReadStream,
        guardianReceipt: PortGuardian.Record)
    {
        self.process = process
        self.processIdentifier = processIdentifier
        self.localPort = localPort
        self.stderrReader = stderrReader
        self.guardianReceipt = guardianReceipt
    }

    deinit {
        self.stderrReader.close()
        let receipt = self.guardianReceipt
        // deinit cannot wait. Leave the receipt durable until a later sweep proves
        // the child exited; deleting it after TERM alone can orphan a resistant SSH.
        Task { await PortGuardian.shared.relinquishRecord(receipt) }
        self.process.requestTermination()
    }

    func terminate() async {
        await self.process.terminate()
        await self.stderrReader.finish()
        // Finish retiring this receipt before a replacement spawn reserves the ledger.
        await PortGuardian.shared.removeRecord(self.guardianReceipt)
    }

    static func localPort(
        root: [String: Any],
        legacyPort: Int? = nil,
        environment: [String: String] = ProcessInfo.processInfo.environment) -> Int
    {
        guard let url = GatewayRemoteConfig.resolveGatewayUrl(root: root),
              let host = url.host, LoopbackHost.isLoopbackHost(host),
              let port = GatewayRemoteConfig.defaultPort(for: url), (1...65535).contains(port)
        else {
            return GatewayEnvironment.resolvedGatewayPort(
                environment: environment,
                configPort: OpenClawConfigFile.gatewayPort(root: root),
                storedPort: legacyPort ?? GatewayEnvironment.gatewayPort(root: root),
                profile: .current)
        }
        return port
    }

    static func ports(
        root: [String: Any],
        sshHost: String,
        legacyPort: Int? = nil,
        environment: [String: String] = ProcessInfo.processInfo.environment) -> (local: Int, remote: Int)
    {
        // Shipped SSH profiles without a URL use the shared port until hosting repair
        // materializes their route. Explicit remote fields own the split configuration.
        let legacyPort = legacyPort ?? GatewayEnvironment.gatewayPort(root: root)
        return (
            self.localPort(root: root, legacyPort: legacyPort, environment: environment),
            self.resolveRemotePortOverride(defaultRemotePort: legacyPort, for: sshHost, root: root) ?? legacyPort)
    }

    static func port(preferred: Int, avoiding reserved: Set<Int>, remotePort: Int? = nil) -> Int {
        var excluded = reserved
        if let remotePort, remotePort < 65535 { excluded.insert(remotePort + 1) }
        var candidate = preferred
        let step = preferred <= 65535 - excluded.count ? 1 : -1
        while excluded.contains(candidate) {
            candidate += step
        }
        return candidate
    }

    static func configuration() throws -> Configuration {
        let root = OpenClawConfigFile.loadDict()
        let settings = CommandResolver.connectionSettings(configRoot: root)
        guard settings.mode == .remote,
              GatewayRemoteConfig.resolveTransportResolution(root: root).transport == .ssh,
              let target = CommandResolver.parseSSHTarget(settings.target)
        else {
            throw NSError(
                domain: "RemotePortTunnel",
                code: 3,
                userInfo: [NSLocalizedDescriptionKey: "Remote mode is not configured"])
        }
        let ports = Self.ports(root: root, sshHost: target.host)
        let local = ConnectionModeResolver.fileMode(root["gateway"] as? [String: Any]) == "local"
        let reserved = Self.reservedLocalPorts(
            root: root,
            hostsLocalGateway: AppDefaults.standard.bool(forKey: hostsLocalGatewayWithRemotePrimaryKey),
            preserveLocalMode: local,
            localGatewayPort: GatewayEnvironment.gatewayPort(root: root))
        let preferred = local && reserved.contains(ports.local)
            ? Self.port(preferred: ports.local, avoiding: reserved, remotePort: ports.remote)
            : ports.local
        return Configuration(
            target: target,
            identity: settings.identity.trimmingCharacters(in: .whitespacesAndNewlines),
            remotePort: ports.remote,
            hostKeyPolicy: settings.sshHostKeyPolicy,
            preferredLocalPort: UInt16(preferred),
            reservedLocalPorts: reserved)
    }

    static func reservedLocalPorts(
        root: [String: Any],
        hostsLocalGateway: Bool,
        preserveLocalMode: Bool = false,
        localGatewayPort: Int) -> Set<Int>
    {
        let apps = (root["mcp"] as? [String: Any])?["apps"] as? [String: Any]
        let sandboxPort = (apps?["sandboxPort"] as? NSNumber)?.intValue
        var reserved: Set<Int> = []
        if preserveLocalMode {
            let configured = OpenClawConfigFile.gatewayPort(root: root) ?? AppProfile.current.defaultGatewayPort
            let service = GatewayLaunchAgentManager.installedGatewayPort() ?? configured
            reserved = [configured, service, sandboxPort ?? service + 1]
        }
        if hostsLocalGateway {
            reserved.formUnion([localGatewayPort, sandboxPort ?? localGatewayPort + 1])
        }
        return reserved
    }

    static func create(configuration: Configuration) async throws -> RemotePortTunnel {
        // Reap orphans from crashed instances before picking a port, otherwise a dead
        // session's tunnel squats the preferred port and forces an ephemeral one.
        await PortGuardian.shared.reapOrphanedTunnels()

        let localPort = try await Self.findPort(preferred: configuration.preferredLocalPort ?? 18789)
        let sshHost = configuration.target.host
        Self.logger.debug(
            "ssh tunnel route host=\(sshHost, privacy: .public) " +
                "remotePort=\(configuration.remotePort, privacy: .public)")
        return try await self.spawn(
            configuration: configuration,
            localPort: localPort,
            options: Self.sshOptions(
                localPort: localPort,
                remotePort: configuration.remotePort,
                hostKeyPolicy: configuration.hostKeyPolicy))
    }

    /// Opens the widget sandbox forward in its own SSH process, so a sandbox port conflict can never take
    /// the Gateway route down with it.
    static func createSandboxForward(configuration: Configuration, port: UInt16) async throws -> RemotePortTunnel {
        try await self.spawn(
            configuration: configuration,
            localPort: port,
            options: self.sandboxForwardOptions(port: port, hostKeyPolicy: configuration.hostKeyPolicy))
    }

    private static func spawn(
        configuration: Configuration,
        localPort: UInt16,
        options: [String]) async throws -> RemotePortTunnel
    {
        let args = CommandResolver.sshArguments(
            target: configuration.target,
            identity: configuration.identity,
            options: options)

        let pipe = Pipe()
        let stderrHandle = pipe.fileHandleForReading
        let stderrWriter = pipe.fileHandleForWriting
        let stderrCapture = PipeTextCapture(characterLimit: 4096, retention: .tail)

        defer { try? stderrHandle.close() }
        let consumeStderr: @Sendable (Data, Bool) -> Void = { data, atEOF in
            let line = stderrCapture.append(data, atEOF: atEOF)
            guard !line.isEmpty else { return }
            Self.logger.error("ssh tunnel stderr: \(line, privacy: .public)")
        }
        let stderrReader = try PipeReadStream(
            handle: stderrHandle,
            onData: { consumeStderr($0, false) },
            onClose: { consumeStderr(Data(), true) })
        let spawnPreparation: PortGuardian.SpawnPreparation
        do {
            // Legacy reconciliation can inspect many live processes. Complete it
            // before spawn so a crash during migration cannot orphan this SSH child.
            spawnPreparation = try await PortGuardian.shared.prepareForTunnelSpawn()
        } catch {
            stderrReader.close()
            throw NSError(
                domain: "RemotePortTunnel",
                code: 5,
                userInfo: [
                    NSLocalizedDescriptionKey: "Could not prepare SSH tunnel ownership: \(error.localizedDescription)",
                    NSUnderlyingErrorKey: error,
                ])
        }

        var platformOptions = PlatformOptions()
        platformOptions.qualityOfService = .userInitiated
        let processConfiguration = Subprocess.Configuration(
            executable: .path(.init("/usr/bin/ssh")),
            arguments: Arguments(args),
            environment: ManagedProcess.environment(from: CommandResolver.sshEnvironment()),
            platformOptions: platformOptions)
        let process = ManagedProcess.launch(
            configuration: processConfiguration,
            input: .none,
            output: .discarded,
            error: .fileDescriptor(
                .init(rawValue: stderrWriter.fileDescriptor),
                closeAfterSpawningProcess: false),
            closeAfterSpawn: [stderrWriter])
        let processIdentifier: pid_t
        do {
            processIdentifier = try await process.waitUntilStarted()
        } catch {
            // Cancellation abandons the waiter, not the detached spawn. Reap the
            // child before releasing its reservation or closing inherited handles.
            await process.terminate(gracefully: false)
            await PortGuardian.shared.cancelTunnelSpawn(spawnPreparation)
            stderrReader.close()
            throw error
        }

        let receipt: PortGuardian.Record
        do {
            // Persist immediately after spawn. Waiting for listener readiness first leaves
            // a crash window where a live SSH process has no durable reap receipt.
            receipt = try await PortGuardian.shared.record(
                port: Int(localPort),
                pid: processIdentifier,
                command: "/usr/bin/ssh",
                mode: .remote,
                preparation: spawnPreparation)
        } catch {
            await process.terminate()
            // Keep the reservation exclusive until this exact child is reaped.
            // Only then may another operation migrate or open the ledger.
            await PortGuardian.shared.cancelTunnelSpawn(spawnPreparation)
            stderrReader.close()
            throw NSError(
                domain: "RemotePortTunnel",
                code: 5,
                userInfo: [
                    NSLocalizedDescriptionKey: "Could not persist SSH tunnel ownership: \(error.localizedDescription)",
                    NSUnderlyingErrorKey: error,
                ])
        }

        do {
            try await Self.waitForListener(
                process: process,
                processIdentifier: processIdentifier,
                localPort: localPort,
                stderrReader: stderrReader,
                stderrCapture: stderrCapture)
        } catch {
            await process.terminate()
            stderrReader.close()
            await PortGuardian.shared.removeRecord(receipt)
            throw error
        }

        return RemotePortTunnel(
            process: process,
            processIdentifier: processIdentifier,
            localPort: localPort,
            stderrReader: stderrReader,
            guardianReceipt: receipt)
    }

    private static func waitForListener(
        process: ManagedProcess,
        processIdentifier: pid_t,
        localPort: UInt16,
        stderrReader: PipeReadStream,
        stderrCapture: PipeTextCapture) async throws
    {
        let deadline = Date().addingTimeInterval(6)
        repeat {
            if !process.isRunning {
                // The reader owns the entire pipe; wait for its final bytes instead
                // of starting a competing read after the child exits.
                await stderrReader.finish()
                let stderr = stderrCapture.snapshot()
                let msg = stderr.isEmpty ? "ssh tunnel exited before listening" : "ssh tunnel failed: \(stderr)"
                throw NSError(domain: "RemotePortTunnel", code: 4, userInfo: [NSLocalizedDescriptionKey: msg])
            }
            if await PortGuardian.shared.isListening(port: Int(localPort), pid: processIdentifier) {
                return
            }
            try await Task.sleep(nanoseconds: 100_000_000)
        } while Date() < deadline

        let stderr = stderrCapture.snapshot()
        let msg = stderr.isEmpty ? "ssh tunnel did not open local port \(localPort)" : "ssh tunnel failed: \(stderr)"
        throw NSError(domain: "RemotePortTunnel", code: 4, userInfo: [NSLocalizedDescriptionKey: msg])
    }

    static func resolveRemotePortOverride(
        defaultRemotePort: Int,
        for sshHost: String,
        root: [String: Any]) -> Int?
    {
        if let port = GatewayRemoteConfig.resolveRemotePort(root: root) {
            return port
        }
        guard let gateway = root["gateway"] as? [String: Any],
              let remote = gateway["remote"] as? [String: Any],
              let raw = (remote["url"] as? String)?.trimmedNonEmpty,
              let url = URL(string: raw), let port = url.port,
              let host = url.host?.trimmedNonEmpty
        else { return nil }
        if LoopbackHost.isLoopbackHost(host) {
            return port == defaultRemotePort ? nil : port
        }
        guard let sshKey = OpenClawConfigFile.canonicalHostForComparison(sshHost),
              let urlKey = OpenClawConfigFile.canonicalHostForComparison(host)
        else {
            return nil
        }
        guard sshKey == urlKey else {
            Self.logger.debug(
                "remote url host mismatch sshHost=\(sshHost, privacy: .public) urlHost=\(host, privacy: .public)")
            return nil
        }
        return port
    }

    static func sshOptions(
        localPort: UInt16,
        remotePort: Int,
        hostKeyPolicy: CommandResolver.SSHHostKeyPolicy) -> [String]
    {
        self.baseOptions(hostKeyPolicy: hostKeyPolicy, exitOnForwardFailure: true)
            + ["-L", "\(localPort):127.0.0.1:\(remotePort)"]
    }

    /// Command-line GatewayPorts=no wins over ssh_config and keeps the listener on loopback. The `-L`
    /// argument keeps the Gateway tunnel's shape without a bind address: v2026.11.1 shares the version 2
    /// PortGuardian ledger and drops receipts whose command it cannot match, even while their app runs.
    ///
    /// ExitOnForwardFailure stays off: this process reads the same ssh alias as the Gateway process, whose
    /// LocalForward/RemoteForward/DynamicForward lines the Gateway already holds, so those copies always
    /// fail here. ClearAllForwardings would also clear this -L. waitForListener decides success from this
    /// pid listening on the sandbox port, so a failed own bind still ends the attempt, after its timeout.
    static func sandboxForwardOptions(port: UInt16, hostKeyPolicy: CommandResolver.SSHHostKeyPolicy) -> [String] {
        self.baseOptions(hostKeyPolicy: hostKeyPolicy, exitOnForwardFailure: false)
            + ["-o", "GatewayPorts=no", "-L", "\(port):127.0.0.1:\(port)"]
    }

    private static func baseOptions(
        hostKeyPolicy: CommandResolver.SSHHostKeyPolicy,
        exitOnForwardFailure: Bool) -> [String]
    {
        ["-o", "BatchMode=yes"] + hostKeyPolicy.commandOptions + [
            "-o", "ExitOnForwardFailure=\(exitOnForwardFailure ? "yes" : "no")",
            "-o", "ServerAliveInterval=15",
            "-o", "ServerAliveCountMax=3",
            "-o", "TCPKeepAlive=yes",
            "-n",
            "-N",
        ]
    }

    /// Widgets load from the remote Gateway's sandbox listener (Gateway port + 1 unless the
    /// remote sets mcp.apps.sandboxPort). The Control UI addresses it as the tunnel host plus
    /// the advertised port, so it must be forwarded to the same local port number.
    static func availableSandboxForwardPort(
        localPort: UInt16,
        remotePort: Int,
        reservedLocalPorts: Set<Int>) -> UInt16?
    {
        guard (1..<65535).contains(remotePort) else { return nil }
        let sandboxPort = UInt16(remotePort + 1)
        guard sandboxPort != localPort, !reservedLocalPorts.contains(Int(sandboxPort)),
              self.sandboxPortIsFree(sandboxPort)
        else { return nil }
        return sandboxPort
    }

    /// ssh binds the forward to 127.0.0.1 with SO_REUSEADDR, which succeeds beside a wildcard listener
    /// and would then take loopback traffic from it. Binding the same address without SO_REUSEADDR
    /// also fails for a wildcard holder, so success here means ssh can bind without shadowing anyone.
    /// ssh also binds ::1 when it can; an IPv6-only wildcard holder of this port could then lose its ::1
    /// traffic. That is accepted: it is rare and the forward ends with the Gateway route.
    static func sandboxPortIsFree(_ port: UInt16) -> Bool {
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        return self.canBind(&addr, family: AF_INET, reuseAddress: false)
    }

    private static func findPort(preferred: UInt16) async throws -> UInt16 {
        if self.portIsFree(preferred) { return preferred }

        return try await withCheckedThrowingContinuation { cont in
            let queue = DispatchQueue(label: "ai.openclaw.remote.tunnel.port", qos: .utility)
            do {
                let listener = try NWListener(using: .tcp, on: .any)
                listener.newConnectionHandler = { connection in connection.cancel() }
                listener.stateUpdateHandler = { state in
                    switch state {
                    case .ready:
                        if let port = listener.port?.rawValue {
                            listener.stateUpdateHandler = nil
                            listener.cancel()
                            cont.resume(returning: port)
                        }
                    case let .failed(error):
                        listener.stateUpdateHandler = nil
                        listener.cancel()
                        cont.resume(throwing: error)
                    default:
                        break
                    }
                }
                listener.start(queue: queue)
            } catch {
                cont.resume(throwing: error)
            }
        }
    }

    static func portIsFree(_ port: UInt16) -> Bool {
        // NWListener can succeed even when only one address family is held. Mirror what ssh needs by checking
        // both 127.0.0.1 and ::1 for availability.
        self.canBindIPv4(port) && self.canBindIPv6(port)
    }

    private static func canBindIPv4(_ port: UInt16) -> Bool {
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

        return self.canBind(&addr, family: AF_INET, reuseAddress: true)
    }

    private static func canBindIPv6(_ port: UInt16) -> Bool {
        var addr = sockaddr_in6()
        addr.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
        addr.sin6_family = sa_family_t(AF_INET6)
        addr.sin6_port = port.bigEndian
        var loopback = in6_addr()
        _ = withUnsafeMutablePointer(to: &loopback) { ptr in
            inet_pton(AF_INET6, "::1", ptr)
        }
        addr.sin6_addr = loopback
        return self.canBind(&addr, family: AF_INET6, reuseAddress: true)
    }

    private static func canBind<Address>(_ address: inout Address, family: Int32, reuseAddress: Bool) -> Bool {
        let fd = socket(family, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { _ = Darwin.close(fd) }

        if reuseAddress {
            var one: Int32 = 1
            _ = setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout.size(ofValue: one)))
        }

        return withUnsafePointer(to: &address) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                Darwin.bind(fd, sa, socklen_t(MemoryLayout<Address>.size)) == 0
            }
        }
    }
}
