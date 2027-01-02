import Foundation

public struct HookJob: Sendable {
    public let text: String
    public let timestamp: Date

    public init(text: String, timestamp: Date) {
        self.text = text
        self.timestamp = timestamp
    }
}

public actor HookExecutor {
    private let config: SwabbleConfig
    private var lastRun: Date?
    private let hostname: String

    public init(config: SwabbleConfig) {
        self.config = config
        self.hostname = Host.current().localizedName ?? "host"
    }

    public func shouldRun() -> Bool {
        guard self.config.hook.cooldownSeconds > 0 else { return true }
        if let lastRun, Date().timeIntervalSince(lastRun) < config.hook.cooldownSeconds {
            return false
        }
        return true
    }

    public func run(job: HookJob) async throws {
        guard self.shouldRun() else { return }
        guard !self.config.hook.command.isEmpty else { throw NSError(
            domain: "Hook",
            code: 1,
            userInfo: [NSLocalizedDescriptionKey: "hook command not set"]) }

        let prefix = self.config.hook.prefix.replacingOccurrences(of: "${hostname}", with: self.hostname)
        let payload = prefix + job.text

        let process = Process()
        process.executableURL = URL(fileURLWithPath: self.config.hook.command)
        process.arguments = self.config.hook.args + [payload]

        var env = ProcessInfo.processInfo.environment
        env["SWABBLE_TEXT"] = job.text
        env["SWABBLE_PREFIX"] = prefix
        for (k, v) in self.config.hook.env {
            env[k] = v
        }
        process.environment = env

        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice

        let timeoutNanos = UInt64(max(config.hook.timeoutSeconds, 0.1) * 1_000_000_000)
        var timeout: Task<Void, any Error>?
        defer { timeout?.cancel() }
        try await withCheckedThrowingContinuation { (exit: CheckedContinuation<Void, any Error>) in
            process.terminationHandler = { _ in exit.resume() }
            do {
                try process.run()
            } catch {
                exit.resume(throwing: error)
                return
            }
            timeout = Task {
                try await Task.sleep(nanoseconds: timeoutNanos)
                if process.isRunning {
                    process.terminate()
                }
            }
        }
        self.lastRun = Date()
    }
}
