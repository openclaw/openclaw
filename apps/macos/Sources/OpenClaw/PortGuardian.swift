import AppKit
import Darwin
import Foundation
import OSLog
import Security

actor PortGuardian {
    static let shared = PortGuardian()
    static let portGuardianStorageVersion = 2

    struct Record: Codable, Equatable, Hashable, Sendable {
        let port: Int
        let pid: Int32
        let command: String
        let mode: String
        let timestamp: TimeInterval
    }

    struct Descriptor {
        let pid: Int32
        let command: String
        let executablePath: String?
    }

    struct SpawnPreparation: Sendable {
        fileprivate let id: UUID
        fileprivate let store: PortGuardianRecordStore
    }

    /// Tunnels spawned by THIS process. SQLite holds the authoritative host-global
    /// union; this map only retains exact teardown receipts for the current process.
    private var ownRecords: [Int32: Record] = [:]
    private var spawnReservations: Set<UUID> = []
    private let logger = Logger(subsystem: "ai.openclaw", category: "portguard")
    private let recordStoreFactory: @Sendable () throws -> PortGuardianRecordStore
    private let postSpawnCompatibilityCheck: @Sendable () throws -> Void
    #if DEBUG
    private var testingDescriptors: [Int: Descriptor] = [:]
    #endif
    private init() {
        self.recordStoreFactory = { try PortGuardian.openRecordStore() }
        self.postSpawnCompatibilityCheck = { try PortGuardian.requirePostSpawnCompatibility() }
    }

    init(
        recordStoreFactory: @escaping @Sendable () throws -> PortGuardianRecordStore,
        postSpawnCompatibilityCheck: @escaping @Sendable () throws -> Void = {})
    {
        self.recordStoreFactory = recordStoreFactory
        self.postSpawnCompatibilityCheck = postSpawnCompatibilityCheck
    }

    /// Finishes legacy reconciliation before SSH starts. The returned store can
    /// persist the child receipt without doing migration work after spawn.
    func prepareForTunnelSpawn() throws -> SpawnPreparation {
        let store = try self.requireRecordStore()
        let preparation = SpawnPreparation(id: UUID(), store: store)
        self.spawnReservations.insert(preparation.id)
        return preparation
    }

    func cancelTunnelSpawn(_ preparation: SpawnPreparation) {
        self.spawnReservations.remove(preparation.id)
    }

    func record(
        port: Int,
        pid: Int32,
        command: String,
        mode: AppState.ConnectionMode,
        preparation: SpawnPreparation) throws -> Record
    {
        guard self.spawnReservations.contains(preparation.id) else {
            throw PortGuardianStoreError("PortGuardian tunnel spawn preparation expired")
        }
        // Fail fast if an old writer appeared after preflight. Never migrate its
        // ledger while a newly spawned SSH child is still unrecorded.
        try self.postSpawnCompatibilityCheck()
        let record = Record(
            port: port,
            pid: pid,
            command: command,
            mode: mode.rawValue,
            timestamp: Date().timeIntervalSince1970)
        try preparation.store.upsert(record)
        self.ownRecords[pid] = record
        self.spawnReservations.remove(preparation.id)
        return record
    }

    func removeRecord(_ receipt: Record) {
        // Callers remove only after the child exited. Even when SQLite needs a retry,
        // this process must stop protecting the receipt from later sweeps.
        defer { self.relinquishRecord(receipt) }
        do {
            let recordStore = try self.requireRecordStore()
            _ = try recordStore.deleteIfMatches(receipt)
        } catch {
            self.logger.error(
                "failed to remove PortGuardian receipt pid \(receipt.pid, privacy: .public): " +
                    "\(error.localizedDescription, privacy: .public)")
        }
    }

    /// Stop treating a durable receipt as actively owned without deleting it.
    /// Deinit/failed teardown uses this so a later sweep can verify and reap.
    func relinquishRecord(_ receipt: Record) {
        if self.ownRecords[receipt.pid] == receipt {
            self.ownRecords.removeValue(forKey: receipt.pid)
        }
    }

    // MARK: - Orphaned tunnel reaping

    /// Live process facts for a recorded tunnel pid; nil means the process is gone.
    struct TunnelProcessInfo {
        let parentPid: Int32
        let startedAt: TimeInterval
        let fullCommand: String?
    }

    struct OrphanedTunnel {
        let record: Record
        let process: TunnelProcessInfo
    }

    enum TunnelRecordAction: Equatable {
        /// Owner still alive (or process unverifiable) — leave process and record alone.
        case keep
        /// Record is stale (process gone or pid reused) — forget it, never kill.
        case drop
        /// Orphaned tunnel this app family spawned — kill it and forget the record.
        case reap
    }

    /// Kill recorded ssh tunnels whose owning app instance died. A crash/force-kill
    /// leaves the tunnel reparented to launchd, holding the remote connection and
    /// squatting the preferred local port so new tunnels drift to ephemeral ports.
    func reapOrphanedTunnels() async {
        guard !Task.isCancelled else { return }
        let recordStore: PortGuardianRecordStore
        do {
            recordStore = try self.requireRecordStore()
        } catch {
            self.logger.error("orphan tunnel reap skipped; shared PortGuardian ledger " +
                "\(PortGuardianRecordStore.liveDatabaseURL.path, privacy: .public) unavailable: " +
                "\(error.localizedDescription, privacy: .public)")
            return
        }
        let canonical: [Record]
        do {
            canonical = try recordStore.records()
        } catch {
            self.logger.error("failed to read PortGuardian records: \(error.localizedDescription, privacy: .public)")
            return
        }
        let plan = Self.planTunnelReap(
            own: Array(self.ownRecords.values),
            disk: canonical,
            processInfo: Self.tunnelProcessInfo(pid:),
            currentAppPID: ProcessInfo.processInfo.processIdentifier)
        var removals = plan.drop
        for orphan in plan.reap {
            let record = orphan.record
            if await self.terminateOrphanedTunnel(orphan) {
                removals.append(record)
            } else {
                // Leave the record in place so the next sweep retries the kill.
                self.logger.error("failed to reap orphaned tunnel pid \(record.pid, privacy: .public)")
            }
        }
        guard !removals.isEmpty else { return }
        do {
            let deleted = try Set(recordStore.deleteIfMatches(removals))
            for record in deleted {
                self.relinquishRecord(record)
                self.logger.info(
                    "retired SSH tunnel receipt (pid \(record.pid, privacy: .public), " +
                        "local port \(record.port, privacy: .public))")
            }
        } catch {
            // Keep every row for the next sweep. Forgetting an unconfirmed record
            // would remove the only durable retry path for a still-running tunnel.
            self.logger.error("failed to retire PortGuardian records: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// Matches only the exact `ssh … -N -L <localPort>:127.0.0.1:<remotePort>` shape spawned by
    /// RemotePortTunnel. First reap gate; the start-time check in classify handles pid reuse
    /// by a look-alike tunnel on the same port.
    static func isTunnelCommand(_ fullCommand: String, localPort: Int) -> Bool {
        let tokens = fullCommand.split(whereSeparator: \.isWhitespace).map(String.init)
        guard let executable = tokens.first,
              executable == "ssh" || executable.hasSuffix("/ssh"),
              tokens.contains("-N")
        else { return false }
        let forwardPrefix = "\(localPort):127.0.0.1:"
        for (index, token) in tokens.enumerated() {
            if token == "-L", index + 1 < tokens.count, tokens[index + 1].hasPrefix(forwardPrefix) {
                return true
            }
            if token.hasPrefix("-L"), token.dropFirst(2).hasPrefix(forwardPrefix) {
                return true
            }
        }
        return false
    }

    static func classifyTunnelRecord(
        _ record: Record,
        process: TunnelProcessInfo?,
        currentAppPID: Int32? = nil,
        expectedProcess: TunnelProcessInfo? = nil) -> TunnelRecordAction
    {
        guard let process else { return .drop }
        if let expectedProcess, process.startedAt != expectedProcess.startedAt { return .drop }
        // No readable command line (e.g. zombie): cannot prove the pid is ours, so
        // never kill; the record drops once the process is truly gone.
        guard let command = process.fullCommand, !command.isEmpty else { return .keep }
        if let expectedProcess, command != expectedProcess.fullCommand { return .drop }
        guard self.isTunnelCommand(command, localPort: record.port) else { return .drop }
        // Records are written right after spawn, so the recorded process always starts
        // before its record. Started-later means the pid was reused — possibly by a
        // user's own look-alike tunnel on the same port. Drop, never kill. Small slack
        // absorbs wall-clock steps between kernel start time and the record write.
        guard process.startedAt <= record.timestamp + 5 else { return .drop }
        // ppid 1 means the owner died. A current-app child is reapable only after
        // its exact receipt was relinquished; planTunnelReap protects active ones.
        if process.parentPid == 1 || process.parentPid == currentAppPID { return .reap }
        // Any other live parent may be a concurrent OpenClaw instance (prod + dev).
        return .keep
    }

    static func planTunnelReap(
        own: [Record],
        disk: [Record],
        processInfo: (Int32) -> TunnelProcessInfo?,
        currentAppPID: Int32? = nil) -> (reap: [OrphanedTunnel], keep: [Record], drop: [Record])
    {
        // SQLite stays authoritative. Only an exact current-process receipt is
        // protected; a newer same-pid row from a sibling must remain eligible.
        var canonical: [Int32: Record] = [:]
        for record in disk {
            canonical[record.pid] = record
        }
        let protected = Set(own.filter { canonical[$0.pid] == $0 })
        let ordered = canonical.values.sorted { ($0.timestamp, $0.pid) < ($1.timestamp, $1.pid) }
        var reap: [OrphanedTunnel] = []
        var keep: [Record] = []
        var drop: [Record] = []
        for record in ordered {
            if protected.contains(record) {
                keep.append(record)
                continue
            }
            guard let process = processInfo(record.pid) else {
                drop.append(record)
                continue
            }
            switch self.classifyTunnelRecord(
                record,
                process: process,
                currentAppPID: currentAppPID)
            {
            case .keep: keep.append(record)
            case .drop: drop.append(record)
            case .reap: reap.append(OrphanedTunnel(record: record, process: process))
            }
        }
        return (reap, keep, drop)
    }

    /// The captured process and current receipt must still authorize every signal.
    /// A wait can outlive the orphan or let another owner reclaim its receipt.
    private func terminateOrphanedTunnel(_ orphan: OrphanedTunnel) async -> Bool {
        let record = orphan.record
        guard record.pid > 0 else { return false }
        for signal in [SIGTERM, SIGKILL] {
            guard !Task.isCancelled else { return false }
            guard self.ownRecords[record.pid] != record,
                  (try? self.requireRecordStore().records().contains(record)) == true
            else { return false }
            switch Self.classifyTunnelRecord(
                record,
                process: Self.tunnelProcessInfo(pid: record.pid),
                currentAppPID: ProcessInfo.processInfo.processIdentifier,
                expectedProcess: orphan.process)
            {
            case .drop: return true
            case .keep: return false
            case .reap: break
            }
            // No suspension separates this ownership check from delivery. Recheck
            // the same captured generation again before escalation after the wait.
            if Darwin.kill(record.pid, signal) != 0 { return errno == ESRCH }
            if await Self.waitForProcessExit(orphan) { return true }
        }
        return false
    }

    private static func waitForProcessExit(_ orphan: OrphanedTunnel) async -> Bool {
        let deadline = Date().addingTimeInterval(1)
        while true {
            switch self.classifyTunnelRecord(
                orphan.record,
                process: self.tunnelProcessInfo(pid: orphan.record.pid),
                currentAppPID: ProcessInfo.processInfo.processIdentifier,
                expectedProcess: orphan.process)
            {
            case .drop: return true
            case .keep: return false
            case .reap: break
            }
            guard !Task.isCancelled, Date() < deadline else { return false }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
    }

    private static func tunnelProcessInfo(pid: Int32) -> TunnelProcessInfo? {
        guard pid > 0 else { return nil }
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        let rc = sysctl(&mib, u_int(mib.count), &info, &size, nil, 0)
        // sysctl "succeeds" with size 0 when the pid does not exist.
        guard rc == 0, size > 0, info.kp_proc.p_pid == pid else { return nil }
        let started = TimeInterval(info.kp_proc.p_starttime.tv_sec)
            + TimeInterval(info.kp_proc.p_starttime.tv_usec) / 1_000_000
        return TunnelProcessInfo(
            parentPid: info.kp_eproc.e_ppid,
            startedAt: started,
            fullCommand: self.readFullCommand(pid: pid))
    }

    struct PortReport: Identifiable {
        enum Status {
            case ok(String)
            case missing(String)
            case interference(String, offenders: [ReportListener])
        }

        let port: Int
        let expected: String
        let status: Status
        let listeners: [ReportListener]

        var id: Int {
            self.port
        }

        var offenders: [ReportListener] {
            if case let .interference(_, offenders) = self.status { return offenders }
            return []
        }

        var summary: String {
            switch self.status {
            case let .ok(text), let .missing(text), let .interference(text, _): text
            }
        }
    }

    private static let systemLsof = "/usr/sbin/lsof"

    enum RecoveryListenerPresence: Equatable, Sendable {
        case present, absent, unknown
    }

    func recoveryListenerPresence(on port: Int, env: [String: String]? = nil) async -> RecoveryListenerPresence {
        #if DEBUG
        if self.testingDescriptors[port] != nil { return .present }
        #endif
        let result = await ShellExecutor.runDetailed(
            command: [Self.systemLsof, "-nP", "-iTCP:\(port)", "-sTCP:LISTEN", "-Fp"],
            cwd: nil,
            env: env,
            timeout: 5)
        return Self.recoveryListenerPresence(from: result)
    }

    nonisolated static func recoveryListenerPresence(from result: ShellExecutor.ShellResult) -> RecoveryListenerPresence {
        guard !result.timedOut, result.preflightError == nil, result.terminationSignal == nil,
              result.stderr.isEmpty, let exitCode = result.exitCode
        else { return .unknown }

        if exitCode == 1 { return result.stdout.isEmpty ? .absent : .unknown }
        guard exitCode == 0, result.success, !result.stdout.isEmpty else { return .unknown }

        var records = result.stdout.split(separator: "\n", omittingEmptySubsequences: false)
        if records.last?.isEmpty == true { records.removeLast() }
        guard !records.isEmpty else { return .unknown }
        var sawPID = false
        for record in records {
            let digits = record.dropFirst()
            guard !digits.isEmpty, digits.utf8.allSatisfy({ (48...57).contains($0) }),
                  let number = Int32(digits)
            else { return .unknown }
            switch record.first {
            case "p" where number > 0: sawPID = true
            // Darwin lsof can include the numeric socket FD even when only PIDs were requested.
            case "f" where sawPID: continue
            default: return .unknown
            }
        }
        return sawPID ? .present : .unknown
    }

    func describe(port: Int) async -> Descriptor? {
        #if DEBUG
        if let descriptor = self.testingDescriptors[port] {
            return descriptor
        }
        #endif
        guard let listener = await self.listeners(on: port).first else { return nil }
        let path = ProcessIdentity.executablePath(pid: listener.pid)
        return Descriptor(pid: listener.pid, command: listener.command, executablePath: path)
    }

    /// Attribute an external route only if the complete socket listing identifies one eligible process.
    func describe(port: Int, host: String) async -> Descriptor? {
        guard (1...65535).contains(port), Self.listenerDestinations(host) != nil else { return nil }
        #if DEBUG
        if let descriptor = self.testingDescriptors[port] { return descriptor }
        #endif
        let result = await ShellExecutor.runDetailed(
            command: [Self.systemLsof, "-nP", "-a", "-iTCP:\(port)", "-sTCP:LISTEN", "-Fpcftn0"],
            cwd: nil,
            env: nil,
            timeout: 5)
        guard let listener = Self.verifiedListener(from: result, host: host, port: port) else { return nil }
        return Descriptor(
            pid: listener.pid,
            command: listener.command,
            executablePath: ProcessIdentity.executablePath(pid: listener.pid))
    }

    /// With -F0, each process or file set ends in NL; each field, including the last, ends in NUL.
    nonisolated static func verifiedListener(
        from result: ShellExecutor.ShellResult, host: String, port: Int) -> (pid: Int32, command: String)?
    {
        guard result.success, result.exitCode == 0, !result.timedOut, result.terminationSignal == nil,
              result.preflightError == nil, result.errorMessage == nil, result.stderr.isEmpty,
              result.stdout.last == "\n", (1...65535).contains(port), let destinations = self.listenerDestinations(host)
        else { return nil }

        var process: (pid: Int32, command: String)?
        var candidate: (pid: Int32, command: String)?
        var hasDefiniteMatch = false
        var processes = Set<Int32>()
        var files: [Int32: Substring] = [:]
        for row in result.stdout.dropLast().split(separator: "\n", omittingEmptySubsequences: false) {
            guard row.last == "\0" else { return nil }
            let fields = row.dropLast().split(separator: "\0", omittingEmptySubsequences: false)
            guard let first = fields.first, let number = self.lsofNumber(first.dropFirst()) else { return nil }
            switch first.first {
            case "p":
                guard process == nil || !files.isEmpty, number > 0, processes.insert(number).inserted,
                      fields.count == 2, fields[1].first == "c"
                else { return nil }
                let command = fields[1].dropFirst()
                guard !command.isEmpty, !command.allSatisfy(\.isWhitespace), !command.contains("\u{FFFD}"),
                      !command.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
                else { return nil }
                process = (number, String(command))
                files.removeAll(keepingCapacity: true)
            case "f":
                guard let process, fields.count == 3,
                      let type = fields.first(where: { $0.first == "t" }),
                      let name = fields.first(where: { $0.first == "n" }),
                      let binding = self.listenerMatches(
                          name: name.dropFirst(), type: type.dropFirst(), port: port, destinations: destinations)
                else { return nil }
                if let previous = files.updateValue(row, forKey: number), previous != row { return nil }
                if binding == .noMatch { continue }
                guard candidate == nil || candidate?.pid == process.pid else { return nil }
                candidate = process
                if binding == .definite { hasDefiniteMatch = true }
            default:
                return nil
            }
        }
        return !files.isEmpty && hasDefiniteMatch ? candidate : nil
    }

    private static func lsofNumber(_ digits: Substring) -> Int32? {
        guard !digits.isEmpty, digits.utf8.allSatisfy({ (48...57).contains($0) }) else { return nil }
        return Int32(digits)
    }

    private static func listenerDestinations(_ host: String) -> [Data]? {
        if ["localhost", "localhost."].contains(host.lowercased()) {
            return [Data([127, 0, 0, 1]), Data(repeating: 0, count: 15) + Data([1])]
        }
        guard let ip = self.listenerIP(host[...]) else { return nil }
        let destination = self.unmappedIP(ip)
        return destination.contains(where: { $0 != 0 }) ? [destination] : nil
    }

    /// Compare numeric addresses in network byte order, never via DNS or display spelling.
    private static func listenerIP(_ text: Substring) -> Data? {
        guard !text.utf8.contains(0) else { return nil }
        let bracketed = text.first == "["
        if bracketed, text.last != "]" { return nil }
        let literal = String(bracketed ? text.dropFirst().dropLast() : text)
        var v4 = in_addr()
        if !bracketed, literal.withCString({ inet_pton(AF_INET, $0, &v4) }) == 1 {
            return withUnsafeBytes(of: &v4) { Data($0) }
        }
        var v6 = in6_addr()
        guard literal.withCString({ inet_pton(AF_INET6, $0, &v6) }) == 1 else { return nil }
        return withUnsafeBytes(of: &v6) { Data($0) }
    }

    private static func unmappedIP(_ ip: Data) -> Data {
        if ip.count == 16, ip.starts(with: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 255]) {
            return Data(ip.suffix(4))
        }
        return ip
    }

    private enum ListenerMatch {
        case definite, noMatch, possibleIPv4
    }

    private static func listenerMatches(
        name: Substring, type: Substring, port: Int, destinations: [Data]) -> ListenerMatch?
    {
        guard type == "IPv4" || type == "IPv6", let colon = name.lastIndex(of: ":"),
              name[name.index(after: colon)...] == String(port)
        else { return nil }
        let host = name[..<colon]
        let size = type == "IPv4" ? 4 : 16
        if host != "*" {
            guard size != 16 || (host.first == "[" && host.last == "]"),
                  let ip = self.listenerIP(host), ip.count == size
            else { return nil }
            if ip.contains(where: { $0 != 0 }) {
                let address = self.unmappedIP(ip)
                guard address.contains(where: { $0 != 0 }) else { return nil }
                return destinations.contains(address) ? .definite : .noMatch
            }
        }
        // lsof does not report IPV6_V6ONLY, so an IPv6 wildcard cannot prove IPv4 ownership.
        if size == 16, destinations.contains(where: { $0.count == 4 }) { return .possibleIPv4 }
        return destinations.contains(where: { $0.count == size }) ? .definite : .noMatch
    }

    // MARK: - Internals

    private struct Listener {
        let pid: Int32
        let command: String
        let fullCommand: String
    }

    struct ReportListener: Identifiable {
        let pid: Int32
        let command: String
        let fullCommand: String
        let expected: Bool

        var id: Int32 {
            self.pid
        }
    }

    func diagnose(
        mode: AppState.ConnectionMode,
        activeTunnelPort: UInt16?,
        hostsLocalGateway: Bool = false) async -> [PortReport]
    {
        guard mode != .unconfigured else { return [] }
        let root = OpenClawConfigFile.loadDict()
        var ports: [(port: Int, mode: AppState.ConnectionMode)] = []
        if mode == .remote, GatewayRemoteConfig.resolveTransport(root: root) == .ssh {
            let tunnelPort = activeTunnelPort.map(Int.init) ?? RemotePortTunnel.localPort(root: root)
            ports.append((tunnelPort, .remote))
        }
        if mode == .local || hostsLocalGateway {
            let localPort = GatewayEnvironment.gatewayPort(root: root)
            if !ports.contains(where: { $0.port == localPort }) {
                ports.append((localPort, .local))
            }
        }
        var reports: [PortReport] = []
        for (port, portMode) in ports {
            let listeners = await self.listeners(on: port)
            let tunnelHealthy = await self.probeGatewayHealthIfNeeded(
                port: port,
                mode: portMode,
                listeners: listeners)
            reports.append(Self.buildReport(
                port: port,
                listeners: listeners,
                mode: portMode,
                tunnelHealthy: tunnelHealthy))
        }
        return reports
    }

    func probeGatewayHealth(port: Int, timeout: TimeInterval = 2.0) async -> Bool {
        let url = URL(string: "http://127.0.0.1:\(port)/")!
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeout
        config.timeoutIntervalForResource = timeout
        let session = URLSession(configuration: config)
        var request = URLRequest(url: url)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = timeout
        do {
            let (_, response) = try await session.data(for: request)
            return response is HTTPURLResponse
        } catch {
            return false
        }
    }

    func isListening(port: Int, pid: Int32? = nil) async -> Bool {
        if let pid {
            guard let port = UInt16(exactly: port) else { return false }
            // Tunnel readiness polls this exact child every 100 ms. Inspect its
            // sockets in-process so each poll does not launch lsof and ps.
            return ProcessSocketListenerInspector.isListening(pid: pid, port: port)
        }
        return await !(self.listeners(on: port)).isEmpty
    }

    private func listeners(on port: Int) async -> [Listener] {
        let res = await ShellExecutor.run(
            command: ["lsof", "-nP", "-iTCP:\(port)", "-sTCP:LISTEN", "-Fpcn"],
            cwd: nil,
            env: nil,
            timeout: 5)
        guard res.ok, let data = res.payload, !data.isEmpty else { return [] }
        let text = String(data: data, encoding: .utf8) ?? ""
        return Self.parseListeners(from: text)
    }

    private static func readFullCommand(pid: Int32) -> String? {
        ProcessArguments.read(pid: pid)?.arguments.prefix(while: { !$0.isEmpty }).joined(separator: " ")
    }

    private static func parseListeners(from text: String) -> [Listener] {
        var listeners: [Listener] = []
        var currentPid: Int32?
        var currentCmd: String?

        func flush() {
            if let pid = currentPid, let cmd = currentCmd {
                let full = Self.readFullCommand(pid: pid) ?? cmd
                listeners.append(Listener(pid: pid, command: cmd, fullCommand: full))
            }
            currentPid = nil
            currentCmd = nil
        }

        for line in text.split(separator: "\n") {
            guard let prefix = line.first else { continue }
            let value = String(line.dropFirst())
            switch prefix {
            case "p":
                flush()
                currentPid = Int32(value) ?? 0
            case "c":
                currentCmd = value
            default:
                continue
            }
        }
        flush()
        return listeners
    }

    private static func buildReport(
        port: Int,
        listeners: [Listener],
        mode: AppState.ConnectionMode,
        tunnelHealthy: Bool?) -> PortReport
    {
        let expectedDesc = switch mode {
        case .remote: "Remote gateway (SSH tunnel, Docker, or direct)"
        case .local: "Gateway websocket (node/tsx)"
        case .unconfigured: "Gateway not configured"
        }
        let expectedCommands = ["node", "openclaw", "tsx", "pnpm", "bun"]

        if listeners.isEmpty {
            let text = "Nothing is listening on \(port) (\(expectedDesc))."
            return .init(port: port, expected: expectedDesc, status: .missing(text), listeners: [])
        }

        let tunnelUnhealthy = mode == .remote && tunnelHealthy == false
        let reportListeners = listeners.map { listener in
            let expected = mode == .remote || mode == .local && expectedCommands.contains {
                listener.command.lowercased().contains($0)
            }
            return ReportListener(
                pid: listener.pid,
                command: listener.command,
                fullCommand: listener.fullCommand,
                expected: expected && !tunnelUnhealthy)
        }

        let offenders = reportListeners.filter { !$0.expected }
        let listed = tunnelUnhealthy || offenders.isEmpty ? reportListeners : offenders
        let list = listed.map { "\($0.command) (\($0.pid))" }.joined(separator: ", ")
        let status: PortReport.Status = if tunnelUnhealthy {
            .interference("Port \(port) is served by \(list), but the SSH tunnel is unhealthy.", offenders: offenders)
        } else if offenders.isEmpty {
            .ok("Port \(port) is served by \(list).")
        } else {
            .interference("Port \(port) is held by \(list), expected \(expectedDesc).", offenders: offenders)
        }
        return .init(
            port: port,
            expected: expectedDesc,
            status: status,
            listeners: reportListeners)
    }

    private func probeGatewayHealthIfNeeded(
        port: Int,
        mode: AppState.ConnectionMode,
        listeners: [Listener]) async -> Bool?
    {
        guard mode == .remote, !listeners.isEmpty else { return nil }
        let hasSsh = listeners.contains { $0.command.lowercased().contains("ssh") }
        guard hasSsh else { return nil }
        return await self.probeGatewayHealth(port: port)
    }

    /// Reopen the gate for every ledger operation. An older app can launch after
    /// startup, so caching a successful mixed-version check would lose its JSON writes.
    private func requireRecordStore() throws -> PortGuardianRecordStore {
        guard self.spawnReservations.isEmpty else {
            throw PortGuardianStoreError(
                "PortGuardian tunnel spawn is awaiting its durable receipt")
        }
        return try self.recordStoreFactory()
    }

    private nonisolated static func openRecordStore() throws -> PortGuardianRecordStore {
        if let application = self.legacyOpenClawAppProcess() {
            throw PortGuardianStoreError(
                "Quit older OpenClaw app copies (pid \(application.processIdentifier), " +
                    "\(application.bundleIdentifier ?? "unknown")) before opening the SQLite PortGuardian ledger")
        }
        let legacyURL = PortGuardianRecordStore.liveLegacyRecordURL
        guard FileManager.default.fileExists(atPath: legacyURL.path) else {
            return try PortGuardianRecordStore(databaseURL: PortGuardianRecordStore.liveDatabaseURL)
        }
        let store = try PortGuardianRecordStore(
            databaseURL: PortGuardianRecordStore.liveDatabaseURL,
            legacyLockURL: PortGuardianRecordStore.liveLegacyLockURL)
        try store.migrateLegacyRecords(recordURL: legacyURL) { existing, legacy in
            try self.resolveLegacyReceipt(
                existing: existing,
                legacy: legacy,
                process: self.tunnelProcessInfo(pid: legacy.pid))
        }
        return store
    }

    private nonisolated static func requirePostSpawnCompatibility() throws {
        if let application = self.legacyOpenClawAppProcess() {
            throw PortGuardianStoreError(
                "Older OpenClaw app (pid \(application.processIdentifier), " +
                    "\(application.bundleIdentifier ?? "unknown")) appeared after tunnel preflight; " +
                    "SSH launch cancelled")
        }
        guard !FileManager.default.fileExists(atPath: PortGuardianRecordStore.liveLegacyRecordURL.path) else {
            throw PortGuardianStoreError(
                "Older OpenClaw storage appeared after tunnel preflight; SSH launch cancelled")
        }
    }

    /// Reconciles a cross-ledger PID collision from live process generation facts.
    /// Nil means both receipts are stale and the canonical row should be retired.
    nonisolated static func resolveLegacyReceipt(
        existing: Record?,
        legacy: Record,
        process: TunnelProcessInfo?) throws -> Record?
    {
        guard existing?.pid == nil || existing?.pid == legacy.pid else {
            throw PortGuardianStoreError("Cannot reconcile different PortGuardian pids")
        }
        guard let process else { return nil }
        guard let command = process.fullCommand, !command.isEmpty else {
            throw PortGuardianStoreError(
                "Could not inspect legacy PortGuardian pid \(legacy.pid); source preserved")
        }
        guard let existing else {
            return self.classifyTunnelRecord(legacy, process: process) == .drop ? nil : legacy
        }
        let existingMatches = self.classifyTunnelRecord(existing, process: process) != .drop
        let legacyMatches = self.classifyTunnelRecord(legacy, process: process) != .drop
        switch (existingMatches, legacyMatches) {
        case (true, false):
            return existing
        case (false, true):
            return legacy
        case (false, false):
            return nil
        case (true, true):
            // Both receipts identify the same live process generation. Prefer the
            // receipt written closest to spawn; ties preserve the SQLite row.
            let existingDistance = abs(existing.timestamp - process.startedAt)
            let legacyDistance = abs(legacy.timestamp - process.startedAt)
            return legacyDistance < existingDistance ? legacy : existing
        }
    }

    /// Old app builds can create the JSON ledger after startup. The signed marker
    /// distinguishes those writers without blocking aligned copies.
    private nonisolated static func legacyOpenClawAppProcess() -> NSRunningApplication? {
        let currentPID = ProcessInfo.processInfo.processIdentifier
        return NSWorkspace.shared.runningApplications.first { application in
            guard application.processIdentifier != currentPID else { return false }
            return self.usesLegacyPortGuardianStorage(
                bundleIdentifier: application.bundleIdentifier,
                storageVersion: self.runningPortGuardianStorageVersion(
                    pid: application.processIdentifier))
        }
    }

    /// Security.framework returns the secured Info.plist for the running guest.
    /// Validity failure is legacy/unknown: an in-place app update must not let the
    /// old mapped executable borrow the replacement bundle's newer marker.
    private nonisolated static func runningPortGuardianStorageVersion(pid: pid_t) -> Int? {
        let attributes = [kSecGuestAttributePid as String: NSNumber(value: pid)] as CFDictionary
        var code: SecCode?
        guard SecCodeCopyGuestWithAttributes(nil, attributes, SecCSFlags(), &code) == errSecSuccess,
              let code,
              SecCodeCheckValidity(code, SecCSFlags(), nil) == errSecSuccess
        else { return nil }
        var staticCode: SecStaticCode?
        var information: CFDictionary?
        guard SecCodeCopyStaticCode(code, SecCSFlags(), &staticCode) == errSecSuccess,
              let staticCode,
              SecCodeCopySigningInformation(
                  staticCode,
                  SecCSFlags(rawValue: kSecCSSigningInformation),
                  &information) == errSecSuccess,
              SecCodeCheckValidity(code, SecCSFlags(), nil) == errSecSuccess,
              let information,
              let runningHash = ProcessIdentity.codeDirectoryHash(pid: pid),
              let signedHash = (information as NSDictionary)[kSecCodeInfoUnique] as? Data,
              self.codeDirectoryHashesMatch(running: runningHash, signed: signedHash),
              let securedInfo = (information as NSDictionary)[kSecCodeInfoPList] as? NSDictionary,
              let version = securedInfo["OpenClawPortGuardianStorageVersion"] as? NSNumber
        else { return nil }
        return version.intValue
    }

    nonisolated static func codeDirectoryHashesMatch(running: Data?, signed: Data?) -> Bool {
        guard let running, let signed, running.count == 20, signed.count == 20 else { return false }
        return running == signed
    }

    nonisolated static func usesLegacyPortGuardianStorage(
        bundleIdentifier: String?,
        storageVersion: Int?) -> Bool
    {
        guard let bundleIdentifier,
              bundleIdentifier == "ai.openclaw.mac" || bundleIdentifier.hasPrefix("ai.openclaw.mac.")
        else { return false }
        return (storageVersion ?? 0) < self.portGuardianStorageVersion
    }
}

#if DEBUG
extension PortGuardian {
    func setTestingDescriptor(_ descriptor: Descriptor?, forPort port: Int) {
        self.testingDescriptors[port] = descriptor
    }

    static func _testTunnelProcessInfo(pid: Int32) -> TunnelProcessInfo? {
        self.tunnelProcessInfo(pid: pid)
    }

    static func _testParseListeners(_ text: String) -> [(
        pid: Int32,
        command: String,
        fullCommand: String)]
    {
        self.parseListeners(from: text).map { ($0.pid, $0.command, $0.fullCommand) }
    }

    static func _testBuildReport(
        port: Int,
        mode: AppState.ConnectionMode,
        listeners: [(pid: Int32, command: String, fullCommand: String)]) -> PortReport
    {
        let mapped = listeners.map { Listener(
            pid: $0.pid,
            command: $0.command,
            fullCommand: $0.fullCommand) }
        return Self.buildReport(port: port, listeners: mapped, mode: mode, tunnelHealthy: nil)
    }
}
#endif
