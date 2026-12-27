import AppKit
import Darwin
import Foundation
import OpenClawIPC

enum GatewayDesktopHost {
    static let bundleIdentifier = "ai.openclaw.gateway-desktop"
    static let argument = "--gateway-desktop-host"
    static let required: [Capability] = [.accessibility, .screenRecording, .eventPosting]

    static func runIfRequested(arguments: [String], bundle: Bundle) -> Int32? {
        let dedicated = bundle.bundleIdentifier == self.bundleIdentifier
        guard dedicated || arguments.dropFirst().contains(self.argument) else { return nil }
        guard dedicated, arguments.count == 3, arguments[1] == self.argument,
              arguments[2] == "check" || self.required.contains(where: { $0.rawValue == arguments[2] }),
              getuid() != 0, geteuid() == getuid(), getppid() > 1,
              isatty(STDIN_FILENO) == 0, CuaDriverArtifact.bundledExecutableURL != nil
        else { return 2 }
        MainActor.assumeIsolated {
            NSApplication.shared.setActivationPolicy(.prohibited)
            let task = Task { @MainActor in
                do {
                    try await self.run(request: Capability(rawValue: arguments[2]))
                    Darwin.exit(0)
                } catch {
                    Darwin.exit(1)
                }
            }
            FileHandle.standardInput.readabilityHandler = { handle in
                handle.readabilityHandler = nil
                task.cancel()
            }
            NSApplication.shared.run()
        }
        return 1
    }

    static func missing(_ grants: [Capability: Bool]) -> Capability? {
        self.required.first { grants[$0] != true }
    }

    private static func send(_ value: String) throws {
        try Task.checkCancellation()
        try FileHandle.standardOutput.write(contentsOf: Data((value + "\n").utf8))
    }

    @MainActor private static func run(request: Capability?) async throws {
        let desktop = LiveMacDesktopAvailabilityPlatform()
        guard desktop.consoleState() == .unlocked else { return try self.send("console") }
        let grants = await PermissionManager.grantedStatus(self.required)
        try Task.checkCancellation()
        if let missing = self.missing(grants) {
            if request == missing, desktop.consoleState() == .unlocked {
                _ = await PermissionManager.ensure([missing], interactive: true) {
                    !Task.isCancelled && desktop.consoleState() == .unlocked
                }
                if missing != .eventPosting, !Task.isCancelled, desktop.consoleState() == .unlocked,
                   await PermissionManager.grantedStatus([missing])[missing] != true,
                   !Task.isCancelled, desktop.consoleState() == .unlocked
                {
                    SystemSettingsURLSupport.openFirst(SystemSettingsURLSupport.settingsCandidates(for: missing))
                }
            }
            return try self.send(missing.rawValue)
        }
        guard desktop.consoleState() == .unlocked else { return try self.send("console") }
        let files = FileManager.default
        let root = files.homeDirectoryForCurrentUser.appendingPathComponent(
            ".oc-" + String(UUID().uuidString.prefix(16)), isDirectory: true)
        guard Darwin.mkdir(root.path, 0o700) == 0 else { throw POSIXError(.EIO) }
        defer {
            _ = Darwin.rmdir(root.appendingPathComponent("OpenClaw/cua").path)
            _ = Darwin.rmdir(root.appendingPathComponent("OpenClaw").path)
            _ = Darwin.rmdir(root.path)
        }
        try Task.checkCancellation()
        let child = GatewayDesktopDriver()
        let driver = CuaDriverHostCoordinator(
            notificationCenter: NotificationCenter(),
            applicationSupportURL: { root },
            processLauncher: { launch, onTermination in
                guard desktop.consoleState() == .unlocked else { throw POSIXError(.EACCES) }
                return try child.launch(launch, onTermination: onTermination)
            },
            enablementAllowed: { desktop.consoleState() == .unlocked })
        await driver.setEnabled(true)
        do {
            guard let endpoint = driver.workerEndpoint else { throw POSIXError(.ENOTCONN) }
            var published = false
            while !Task.isCancelled, driver.workerEndpoint == endpoint, desktop.consoleState() == .unlocked {
                let current = await PermissionManager.grantedStatus(self.required)
                guard self.missing(current) == nil, driver.workerEndpoint == endpoint,
                      desktop.consoleState() == .unlocked else { break }
                if !published {
                    try self.send(endpoint.environmentValue())
                    published = true
                }
                try? await Task.sleep(for: .seconds(1))
            }
        } catch {
            await driver.shutdown()
            throw error
        }
        await driver.shutdown()
        guard Task.isCancelled, child.stoppedCleanly else { throw POSIXError(.EIO) }
    }
}

@MainActor
final class GatewayDesktopDriver: CuaDriverProcessControlling {
    private var child: FoundationCuaDriverProcess?
    private var requestedStop = false
    private var escalated = false

    func launch(
        _ launch: CuaDriverProcessLaunch,
        onTermination: @escaping @Sendable (Int32) -> Void) throws -> any CuaDriverProcessControlling
    {
        guard self.child == nil else { throw POSIXError(.EALREADY) }
        let process = Process()
        let pipe = try CuaDriverHostCoordinator.makeLivenessPipe()
        process.executableURL = launch.executableURL
        process.arguments = launch.arguments
        process.environment = launch.environment
        process.standardInput = pipe.fileHandleForReading
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        process.terminationHandler = { onTermination($0.terminationStatus) }
        try process.run()
        self.child = FoundationCuaDriverProcess(process: process, livenessPipe: pipe)
        return self
    }

    var isRunning: Bool {
        self.child?.isRunning == true
    }

    var processIdentifier: pid_t {
        self.child?.processIdentifier ?? -1
    }

    var stoppedCleanly: Bool {
        guard self.requestedStop, !self.escalated, let process = self.child?.process,
              !process.isRunning else { return false }
        return process.terminationReason == .exit && process.terminationStatus == 0
    }

    func closeLiveness() {
        if self.isRunning { self.requestedStop = true }
        self.child?.closeLiveness()
    }

    func terminate() {
        self.escalated = true
        self.child?.terminate()
    }

    func forceKill() {
        self.escalated = true
        self.child?.forceKill()
    }
}
