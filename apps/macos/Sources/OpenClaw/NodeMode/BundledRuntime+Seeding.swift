import Darwin
import Foundation

extension BundledRuntime {
    enum SeedError: LocalizedError {
        case invalidBuildID
        case invalidCurrent
        case runtimeProbe(String)

        var errorDescription: String? {
            switch self {
            case .invalidBuildID: "The app's runtime build ID is invalid. Reinstall OpenClaw.app."
            case .invalidCurrent: "The seeded runtime link is invalid. Retry OpenClaw setup."
            case let .runtimeProbe(detail): "The bundled Bun runtime could not start: \(detail)"
            }
        }
    }

    static func seed(
        bundle: Bundle = .main,
        profile: AppProfile = .current,
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser,
        environment: [String: String] = ProcessInfo.processInfo.environment) async throws -> Self
    {
        try await BundledRuntimeSeeder.shared.seed(
            bundle: bundle, profile: profile, homeDirectory: homeDirectory, environment: environment)
    }

    /// Read-only resolution never executes Bun or selects a checkout/PATH fallback.
    static func seeded(
        profile: AppProfile = .current,
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser) throws -> Self?
    {
        let directory = profile.stateDirectoryURL(homeDirectory: homeDirectory).appendingPathComponent("runtime")
        guard let buildID = try self.buildLink("current", in: directory) else { return nil }
        let runtime = Self(root: directory.appendingPathComponent(buildID))
        let build = try JSONDecoder().decode(
            BuildInfo.self, from: Data(contentsOf: runtime.packageRoot.appendingPathComponent("dist/build-info.json")))
        guard build.buildId == buildID,
              FileManager.default.isExecutableFile(atPath: runtime.bun.path),
              FileManager.default.isReadableFile(atPath: runtime.sqliteLibrary.path),
              FileManager.default
                  .isReadableFile(atPath: runtime.packageRoot.appendingPathComponent("openclaw.mjs").path)
        else { throw SeedError.invalidCurrent }
        // A newly updated app must still recognize the old seed so PostUpdate can reseed it.
        return runtime
    }

    @concurrent
    fileprivate static func prepareSeed(
        bundle: Bundle, profile: AppProfile, homeDirectory: URL, environment: [String: String]) async throws -> Self
    {
        let source = try self.resolve(bundle: bundle)
        guard let buildID = bundle.infoDictionary?["OpenClawRuntimeBuildID"] as? String,
              self.isBuildDirectoryName(buildID)
        else { throw SeedError.invalidBuildID }
        let directory = profile.stateDirectoryURL(homeDirectory: homeDirectory).appendingPathComponent("runtime")
        let target = directory.appendingPathComponent(buildID)
        let fileManager = FileManager.default
        try fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
        let previous = try self.buildLink("current", in: directory)
        if !fileManager.fileExists(atPath: target.path) {
            let partial = directory.appendingPathComponent("\(buildID).partial-\(UUID().uuidString)")
            defer { try? fileManager.removeItem(at: partial) }
            try self.cloneRuntimeTree(from: source.root, to: partial)
            let staged = try self.resolve(root: partial, bundle: bundle)
            let result = await ShellExecutor.runDetailed(
                command: [staged.bun.path, "--version"],
                cwd: nil,
                env: staged.environment,
                timeout: CommandResolver.versionProbeTimeout)
            guard result.success, !result.stdout.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                throw SeedError.runtimeProbe(result.errorMessage ?? result.stderr)
            }
            try Task.checkCancellation()
            try fileManager.moveItem(at: partial, to: target)
        } else {
            _ = try self.resolve(root: target, bundle: bundle)
        }
        if previous != buildID {
            if let previous {
                try self.replaceBuildLink("previous", target: previous, in: directory)
            } else if try self.buildLink("previous", in: directory) != nil {
                // With current missing, this link cannot identify the immediately previous build.
                try fileManager.removeItem(at: directory.appendingPathComponent("previous"))
            }
            try self.replaceBuildLink("current", target: buildID, in: directory)
        }
        let runtime = Self(root: target)
        let allowsPersistentIntegration = await ApplicationRelocator.currentBundleAllowsPersistentIntegration(
            bundle: bundle)
        runtime.installCLI(
            bundle: bundle,
            profile: profile,
            homeDirectory: homeDirectory,
            allowsPersistentIntegration: allowsPersistentIntegration,
            environment: environment)
        return runtime
    }

    static func cloneRuntimeTree(
        from source: URL,
        to destination: URL,
        clone: (String, String, UInt32) -> Int32 = { clonefile($0, $1, $2) }) throws
    {
        // Clone the directory in one syscall; copyItem clones each file separately.
        guard clone(source.path, destination.path, UInt32(CLONE_NOFOLLOW)) != 0 else { return }
        let fileManager = FileManager.default
        if fileManager.fileExists(atPath: destination.path) {
            try fileManager.removeItem(at: destination)
        }
        try fileManager.copyItem(at: source, to: destination)
    }

    struct PreparedServiceBun: Sendable {
        struct Identity: Equatable, Sendable {
            let device: dev_t
            let inode: ino_t

            static func read(_ url: URL) throws -> Self? {
                var info = stat()
                guard lstat(url.path, &info) == 0 else {
                    if errno == ENOENT { return nil }
                    throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
                }
                return Self(device: info.st_dev, inode: info.st_ino)
            }
        }

        let staged: URL
        let target: URL
        let backup: URL?
        let previous: Identity?
        let replacement: Identity
        let matchesPrevious: Bool

        func discard() {
            try? FileManager.default.removeItem(at: self.staged)
            if let backup { try? FileManager.default.removeItem(at: backup) }
        }

        /// Call synchronously after the installation's live authority checks. All copying is
        /// already finished; a running service keeps its old inode across this atomic replacement.
        func publish() throws -> @Sendable (_ published: Bool) -> Void {
            guard try Identity.read(self.target) == self.previous else {
                throw GatewayHostingError(message: "The Gateway service executable changed before installation; retry.")
            }
            if self.matchesPrevious { return { _ in } }
            guard rename(self.staged.path, self.target.path) == 0 else {
                throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
            }
            return { published in
                // With no previous executable, retain the new one: install may have partially succeeded.
                guard let backup else { return }
                defer { try? FileManager.default.removeItem(at: backup) }
                // Settlement owns only this attempt's executable, never a later replacement.
                guard !published, (try? Identity.read(self.target)) == self.replacement else { return }
                _ = rename(backup.path, self.target.path)
            }
        }
    }

    /// Prepare privately; only the install owner may publish after rechecking live authority.
    @concurrent
    func prepareServiceBun() async throws -> PreparedServiceBun {
        let fileManager = FileManager.default
        let target = self.serviceBun
        let directory = target.deletingLastPathComponent()
        try fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
        let staged = directory.appendingPathComponent(".bun-\(UUID().uuidString)")
        let previous = try PreparedServiceBun.Identity.read(target)
        let backup = previous.map { _ in directory.appendingPathComponent(".bun-previous-\(UUID().uuidString)") }
        do {
            try Self.cloneRuntimeTree(from: self.bun, to: staged)
            if let backup { try Self.cloneRuntimeTree(from: target, to: backup) }
            guard let replacement = try PreparedServiceBun.Identity.read(staged) else {
                throw POSIXError(.ENOENT)
            }
            let matchesPrevious = backup.map {
                fileManager.contentsEqual(atPath: $0.path, andPath: staged.path)
            } ?? false
            return PreparedServiceBun(
                staged: staged,
                target: target,
                backup: backup,
                previous: previous,
                replacement: replacement,
                matchesPrevious: matchesPrevious)
        } catch {
            try? fileManager.removeItem(at: staged)
            if let backup { try? fileManager.removeItem(at: backup) }
            throw error
        }
    }

    /// The launcher runs every release on the stable service Bun, so it follows this build.
    @concurrent
    func publishServiceBun() async throws {
        let bun = try await self.prepareServiceBun()
        defer { bun.discard() }
        try bun.publish()(true)
    }

    /// Call only after readiness confirms the replacement Gateway is healthy.
    @concurrent
    static func garbageCollectAfterHealthy(
        profile: AppProfile = .current,
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser,
        serviceLibrary: String? = GatewayLaunchAgentManager.launchdConfigSnapshot()?
            .environment["OPENCLAW_SQLITE_LIBRARY"]) async throws
    {
        let directory = profile.stateDirectoryURL(homeDirectory: homeDirectory).appendingPathComponent("runtime")
        // A recovered missing current link needs one successful update cycle to reestablish retention.
        guard let current = try self.buildLink("current", in: directory),
              let previous = try self.buildLink("previous", in: directory),
              var liveExecutables = self.liveExecutablePaths(
                  serviceBun: directory.appendingPathComponent("service/bun"))
        else { return }
        // A launcher service keeps the SQLite library it was converted with across releases.
        if let serviceLibrary {
            liveExecutables.append(URL(fileURLWithPath: serviceLibrary).resolvingSymlinksInPath().path)
        }
        let retained = Set([current, previous])
        for entry in try FileManager.default.contentsOfDirectory(
            at: directory, includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey])
        {
            let name = entry.lastPathComponent
            guard self.isBuildDirectoryName(name), !retained.contains(name),
                  let values = try? entry.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
                  values.isDirectory == true, values.isSymbolicLink != true,
                  let data = try? Data(contentsOf: entry
                      .appendingPathComponent("lib/node_modules/openclaw/dist/build-info.json")),
                  let build = try? JSONDecoder().decode(BuildInfo.self, from: data), build.buildId == name
            else { continue }
            let prefix = entry.resolvingSymlinksInPath().path + "/"
            guard !liveExecutables.contains(where: { $0.hasPrefix(prefix) }) else { continue }
            try FileManager.default.removeItem(at: entry)
        }
    }

    private static func isBuildDirectoryName(_ name: String) -> Bool {
        !name.isEmpty && name != "." && name != ".." && name != "current" && name != "previous" && name != "service"
            && !name.contains("/") && !name.contains("\0") && !name.contains(".partial-")
    }

    private static func buildLink(_ name: String, in directory: URL) throws -> String? {
        let url = directory.appendingPathComponent(name)
        let fileManager = FileManager.default
        guard let target = try? fileManager.destinationOfSymbolicLink(atPath: url.path) else {
            if fileManager.fileExists(atPath: url.path) { throw SeedError.invalidCurrent }
            return nil
        }
        guard self.isBuildDirectoryName(target) else { throw SeedError.invalidCurrent }
        return target
    }

    private static func replaceBuildLink(_ name: String, target: String, in directory: URL) throws {
        let temporary = directory.appendingPathComponent(".\(name)-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: temporary) }
        try FileManager.default.createSymbolicLink(atPath: temporary.path, withDestinationPath: target)
        guard rename(temporary.path, directory.appendingPathComponent(name).path) == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
    }

    /// A service on the stable Bun loads its build only through argv, so those paths count as live too.
    private static func liveExecutablePaths(serviceBun: URL) -> [String]? {
        let serviceBun = serviceBun.resolvingSymlinksInPath().path
        let capacity = proc_listpids(UInt32(PROC_UID_ONLY), getuid(), nil, 0)
        guard capacity > 0 else { return nil }
        var pids = [pid_t](repeating: 0, count: Int(capacity) / MemoryLayout<pid_t>.size + 64)
        let bytes = pids.withUnsafeMutableBytes {
            proc_listpids(UInt32(PROC_UID_ONLY), getuid(), $0.baseAddress, Int32($0.count))
        }
        guard bytes > 0, Int(bytes) < pids.count * MemoryLayout<pid_t>.size else { return nil }
        var paths: [String] = []
        for pid in pids.prefix(Int(bytes) / MemoryLayout<pid_t>.size) where pid > 0 {
            // sys/proc_info.h defines the maximum as 4 * MAXPATHLEN; that macro is not imported into Swift.
            var buffer = [CChar](repeating: 0, count: 4 * Int(PATH_MAX))
            let length = proc_pidpath(pid, &buffer, UInt32(buffer.count))
            guard length > 0 else {
                do {
                    guard try ProcessIdentity.birth(pid: pid) != nil else { continue }
                } catch { return nil }
                // An app or package-manager update can unlink a still-running executable.
                // KERN_PROCARGS2 retains its launch path when proc_pidpath reports ENOENT.
                if let process = ProcessArguments.read(pid: pid), process.executablePath.hasPrefix("/") {
                    paths.append(process.executablePath)
                    if Self.isServiceBun(process.executablePath, serviceBun) {
                        paths += process.arguments.filter { $0.hasPrefix("/") }
                    }
                    continue
                }
                // An unreadable live process defers collection.
                return nil
            }
            guard let path = String(bytes: buffer.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, encoding: .utf8)
            else { return nil }
            paths.append(path)
            if Self.isServiceBun(path, serviceBun) {
                guard let arguments = ProcessArguments.read(pid: pid)?.arguments else { return nil }
                paths += arguments.filter { $0.hasPrefix("/") }
            }
        }
        // Foundation canonicalizes /private/var to /var, unlike proc_pidpath. Match both sides identically.
        return paths.map { URL(fileURLWithPath: $0).resolvingSymlinksInPath().path }
    }

    private static func isServiceBun(_ path: String, _ serviceBun: String) -> Bool {
        URL(fileURLWithPath: path).resolvingSymlinksInPath().path == serviceBun
    }
}

private actor BundledRuntimeSeeder {
    static let shared = BundledRuntimeSeeder()
    private var pending: [String: Task<BundledRuntime, Error>] = [:]

    func seed(
        bundle: Bundle,
        profile: AppProfile,
        homeDirectory: URL,
        environment: [String: String]) async throws -> BundledRuntime
    {
        let key = profile.stateDirectoryURL(homeDirectory: homeDirectory).path
        if let task = self.pending[key] { return try await task.value }
        let task = Task { try await BundledRuntime.prepareSeed(
            bundle: bundle, profile: profile, homeDirectory: homeDirectory, environment: environment) }
        self.pending[key] = task
        defer { self.pending[key] = nil }
        return try await task.value
    }
}
