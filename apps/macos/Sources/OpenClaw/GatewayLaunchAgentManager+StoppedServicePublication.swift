import Darwin
import Foundation

extension GatewayLaunchAgentManager {
    static func publishPreparedServiceBun(
        _ prepared: BundledRuntime.PreparedServiceBun?,
        replacingStoppedService: InstalledServiceCLI?,
        registrationHome: URL?,
        checkCurrent: (@MainActor @Sendable () async throws -> Void)?,
        beforeSpawn: (@Sendable () -> String?)?) async throws -> (@Sendable (Bool) -> Void)?
    {
        // Preparation and runtime-intent inspection can suspend. No live executable changes
        // until cancellation, update selection, and the originally captured custody agree.
        guard let prepared else { return nil }
        if let replacingStoppedService {
            guard let registrationHome else {
                throw GatewayHostingError(message: "The stopped Gateway registration is unavailable.")
            }
            return try await self.publishStoppedServiceBun(
                prepared,
                replacing: replacingStoppedService,
                home: registrationHome,
                checkCurrent: checkCurrent,
                beforeSpawn: beforeSpawn)
        }
        try await checkCurrent?()
        try Task.checkCancellation()
        if let error = beforeSpawn?() { throw GatewayHostingError(message: error) }
        return try prepared.publish()
    }

    static func publishStoppedServiceBun(
        _ prepared: BundledRuntime.PreparedServiceBun,
        replacing previous: InstalledServiceCLI,
        home: URL,
        profile: AppProfile = .current,
        checkCurrent: (@MainActor @Sendable () async throws -> Void)?,
        beforeSpawn: (@Sendable () -> String?)?,
        requireAbsent: @Sendable (String) async throws -> Void = Self.requireStoppedServiceAbsent) async throws
        -> @Sendable (Bool) -> Void
    {
        guard let label = previous.launchAgentLabel, label == profile.gatewayLaunchAgentLabel else {
            throw GatewayHostingError(message: "The stopped Gateway service label changed before installation.")
        }
        try await requireAbsent(label)
        try await checkCurrent?()
        try Task.checkCancellation()
        if let error = beforeSpawn?() { throw GatewayHostingError(message: error) }
        if let error = StaleGatewayServiceReplacement.previousInstallationError(
            for: previous, home: home, profile: profile)
        {
            throw GatewayHostingError(message: error)
        }
        let directory = prepared.target.deletingLastPathComponent().resolvingSymlinksInPath()
        guard let entry = previous.prefix.last, let old = BundledRuntime(serviceEntrypoint: entry),
              directory.appendingPathComponent(prepared.target.lastPathComponent).path == old.serviceBun.path,
              prepared.previous == nil || previous.prefix.first == old.serviceBun.path
        else { throw GatewayHostingError(message: "The stopped Gateway does not own the service Bun being replaced.") }
        try Task.checkCancellation()
        return try prepared.publish()
    }

    private static func requireStoppedServiceAbsent(label: String) async throws {
        #if DEBUG
        guard !ProcessInfo.processInfo.isRunningTests else {
            throw GatewayHostingError(message: "Stopped Gateway inspection requires explicit test probes.")
        }
        #endif
        let systemPlists = URL(fileURLWithPath: "/Library/LaunchDaemons")
        try await self.requireStoppedServiceAbsent(label: label, uid: getuid(), systemPlists: systemPlists) { target in
            try await BoundedProcess.runCapturingError(
                path: "/bin/launchctl",
                arguments: ["print", target],
                environment: ["LC_ALL": "C"],
                input: Data(),
                outputLimit: 64 * 1024,
                timeout: 2)
        }
    }

    static func requireStoppedServiceAbsent(
        label: String,
        uid: uid_t,
        systemPlists: URL,
        inspect: @Sendable (String) async throws -> BoundedProcessResult) async throws
    {
        let entries: [URL]
        do {
            entries = try FileManager.default.contentsOfDirectory(at: systemPlists, includingPropertiesForKeys: nil)
        } catch let error as CocoaError where [.fileNoSuchFile, .fileReadNoSuchFile].contains(error.code) {
            entries = []
        }
        for entry in entries where entry.pathExtension == "plist" {
            let descriptor = open(entry.path, O_RDONLY | O_NONBLOCK | O_CLOEXEC)
            if descriptor < 0 {
                let error = errno
                if [EACCES, EPERM, ENOENT, ENOTDIR].contains(error) { continue }
                throw POSIXError(POSIXErrorCode(rawValue: error) ?? .EIO)
            }
            let file = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
            defer { try? file.close() }
            var info = stat()
            let limit = 1024 * 1024
            guard fstat(descriptor, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_size <= limit,
                  let data = try file.read(upToCount: limit + 1), data.count == info.st_size,
                  let plist = try PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
                  let owner = plist["Label"] as? String, owner != label
            else {
                throw GatewayHostingError(message: "Cannot rule out system LaunchDaemon ownership at \(entry.path).")
            }
        }
        for (domain, description) in [("system", "system"), ("gui/\(uid)", "user gui: \(uid)")] {
            let target = "\(domain)/\(label)"
            let result = try await inspect(target)
            let absent = "Could not find service \"\(label)\" in domain for \(description)"
            guard result.terminationStatus == 113,
                  result.errorOutput.split(separator: 0x0A).contains(where: { $0.elementsEqual(absent.utf8) })
            else {
                throw GatewayHostingError(message: "Cannot confirm that \(target) is unloaded; its Bun was preserved.")
            }
        }
    }
}
