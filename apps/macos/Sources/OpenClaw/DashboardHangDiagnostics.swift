import Foundation
import WebKit

/// What a Dashboard hang capture records. The page URL is reduced to scheme, host,
/// port, and path so Gateway tokens in queries or fragments never reach disk.
struct DashboardHangReport: Equatable {
    let pid: pid_t
    let pageURL: String
    let appVersion: String
    let detectedAt: Date
}

/// Records diagnostics when WebKit reports that the Dashboard's WebContent process
/// stopped responding. Diagnostics only: it never terminates or reloads the page,
/// because a hung page may still recover and the capture is what explains the hang.
@MainActor
final class DashboardHangDiagnostics {
    typealias Collector = @Sendable (DashboardHangReport) async -> URL?

    static let shared = DashboardHangDiagnostics()
    /// One capture per hang episode across all Dashboard windows; a stuck page
    /// re-reports unresponsiveness after every input event.
    nonisolated static let cooldown: TimeInterval = 10 * 60

    private let collect: Collector
    private let now: () -> Date
    private var lastCaptureAt: Date?

    init(collect: @escaping Collector = DashboardHangDiagnostics.capture, now: @escaping () -> Date = Date.init) {
        self.collect = collect
        self.now = now
    }

    /// Starts a background capture unless one ran within the cooldown. Returns whether it started.
    @discardableResult
    func webContentBecameUnresponsive(pid: pid_t, pageURL: URL?) -> Bool {
        let now = self.now()
        if let last = self.lastCaptureAt, now.timeIntervalSince(last) < Self.cooldown {
            dashboardWindowLogger
                .info("dashboard web content unresponsive pid=\(pid, privacy: .public); capture cooling down")
            return false
        }
        self.lastCaptureAt = now
        let report = DashboardHangReport(
            pid: pid,
            pageURL: Self.redactedURLString(pageURL),
            appVersion: Self.appVersion(),
            detectedAt: now)
        dashboardWindowLogger
            .error("dashboard web content unresponsive pid=\(pid, privacy: .public); capturing diagnostics")
        let collect = self.collect
        Task.detached(priority: .utility) {
            let saved = await collect(report)?.path ?? "failed"
            dashboardWindowLogger.error(
                "dashboard hang diagnostics pid=\(pid, privacy: .public) saved=\(saved, privacy: .public)")
        }
        return true
    }

    func webContentBecameResponsive(pid: pid_t) {
        dashboardWindowLogger.info("dashboard web content responsive again pid=\(pid, privacy: .public)")
    }

    nonisolated static func directoryURL() -> URL {
        DiagnosticsFileLog.logDirectoryURL().appendingPathComponent("webview-hangs", isDirectory: true)
    }

    nonisolated static func redactedURLString(_ url: URL?) -> String {
        guard let url, var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return "unknown"
        }
        components.user = nil
        components.password = nil
        components.query = nil
        components.fragment = nil
        return components.url?.absoluteString ?? "unknown"
    }

    /// WebKit exposes the WebContent pid only through this private KVC property, the
    /// same way the app reads `developerExtrasEnabled`. Missing on a future WebKit: no capture.
    static func webContentPID(of webView: WKWebView) -> pid_t? {
        guard webView.responds(to: NSSelectorFromString("_webProcessIdentifier")),
              let pid = (webView.value(forKey: "_webProcessIdentifier") as? NSNumber)?.int32Value,
              pid > 0
        else { return nil }
        return pid
    }

    private nonisolated static func appVersion() -> String {
        let info = Bundle.main.infoDictionary
        let short = info?["CFBundleShortVersionString"] as? String ?? "dev"
        let build = info?["CFBundleVersion"] as? String ?? "?"
        return "\(short) (\(build))"
    }

    /// Writes `report.txt`, `sample.txt`, and `footprint.txt` into a timestamped folder.
    nonisolated static func capture(_ report: DashboardHangReport) async -> URL? {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        let folder = self.directoryURL()
            .appendingPathComponent("\(formatter.string(from: report.detectedAt))-\(report.pid)", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let summary = """
            detectedAt=\(ISO8601DateFormatter().string(from: report.detectedAt))
            webContentPID=\(report.pid)
            pageURL=\(report.pageURL)
            appVersion=\(report.appVersion)
            os=\(ProcessInfo.processInfo.operatingSystemVersionString)

            """
            try summary.write(to: folder.appendingPathComponent("report.txt"), atomically: true, encoding: .utf8)
        } catch {
            return nil
        }
        // Read-only inspection of the hung process; neither tool signals it.
        let sampleStatus = await self.run(
            "/usr/bin/sample",
            ["\(report.pid)", "3"],
            output: folder.appendingPathComponent("sample.txt"))
        let footprintStatus = await self.run(
            "/usr/bin/footprint",
            ["-p", "\(report.pid)"],
            output: folder.appendingPathComponent("footprint.txt"))
        if let handle = try? FileHandle(forWritingTo: folder.appendingPathComponent("report.txt")) {
            handle.seekToEndOfFile()
            handle.write(Data("sampleExit=\(sampleStatus)\nfootprintExit=\(footprintStatus)\n".utf8))
            try? handle.close()
        }
        return folder
    }

    private nonisolated static func run(_ tool: String, _ arguments: [String], output: URL) async -> Int32 {
        guard FileManager.default.createFile(atPath: output.path, contents: nil),
              let handle = try? FileHandle(forWritingTo: output)
        else { return -1 }
        defer { try? handle.close() }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: tool)
        process.arguments = arguments
        process.standardOutput = handle
        process.standardError = handle
        return await withCheckedContinuation { continuation in
            process.terminationHandler = { continuation.resume(returning: $0.terminationStatus) }
            do {
                try process.run()
            } catch {
                process.terminationHandler = nil
                continuation.resume(returning: -1)
            }
        }
    }
}
