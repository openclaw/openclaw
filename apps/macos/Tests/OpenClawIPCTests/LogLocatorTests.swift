import Foundation
import Testing
@testable import OpenClaw

struct LogLocatorTests {
    @Test func `structured logs follow the selected state directory`() async throws {
        let fm = FileManager()
        let root = fm.temporaryDirectory.appendingPathComponent("openclaw-log-locator-\(UUID().uuidString)")
        defer { try? fm.removeItem(at: root) }

        for directory in ["production/logs", "test/logs", "fallback/tmp/openclaw-\(getuid())"] {
            let logDir = root.appendingPathComponent(directory)
            try fm.createDirectory(at: logDir, withIntermediateDirectories: true)
            let log = logDir.appendingPathComponent("openclaw-2026-11-12.log")
            try Data("{}\n".utf8).write(to: log)
            let stateDir = root.appendingPathComponent(String(directory.split(separator: "/")[0]))
            await TestIsolation.withEnvValues([
                "OPENCLAW_STATE_DIR": stateDir.path,
                "OPENCLAW_LOG_DIR": nil,
            ]) {
                #expect(LogLocator.bestLogFile()?.resolvingSymlinksInPath() == log.resolvingSymlinksInPath())
            }
        }
    }

    @Test func `log lookup respects directory priority and file modification dates`() async throws {
        let root = try makeTempDirForTests()
        let fm = FileManager()
        defer { try? fm.removeItem(at: root) }
        let structured = root.appendingPathComponent("logs")
        let legacy = root.appendingPathComponent("tmp/openclaw-\(getuid())")
        let override = root.appendingPathComponent("override")
        for directory in [structured, legacy, override] {
            try fm.createDirectory(at: directory, withIntermediateDirectories: true)
        }

        func write(_ name: String, in directory: URL, modified: TimeInterval) throws -> URL {
            let file = directory.appendingPathComponent(name)
            try Data().write(to: file)
            try fm.setAttributes([.modificationDate: Date(timeIntervalSince1970: modified)], ofItemAtPath: file.path)
            return file
        }

        func selectedLog(override: URL? = nil) async -> URL? {
            await TestIsolation.withEnvValues(["OPENCLAW_STATE_DIR": root.path, "OPENCLAW_LOG_DIR": override?.path]) {
                LogLocator.bestLogFile()?.resolvingSymlinksInPath()
            }
        }

        let fallback = try write("openclaw.log", in: legacy, modified: 50)
        _ = try write("unrelated.log", in: structured, modified: 30)
        _ = try write("openclaw.txt", in: structured, modified: 40)
        #expect(await selectedLog() == fallback)

        let logZ = try write("openclaw-z.log", in: structured, modified: 10)
        let newest = try write("openclaw-a.log", in: structured, modified: 20)
        #expect(await selectedLog() == newest)
        try fm.setAttributes([.modificationDate: Date(timeIntervalSince1970: 25)], ofItemAtPath: logZ.path)
        #expect(await selectedLog() == logZ)

        #expect(await selectedLog(override: override) == nil)
        let explicit = try write("openclaw.log", in: override, modified: 1)
        #expect(await selectedLog(override: override) == explicit)
    }

    @Test(arguments: [false, true])
    func `launchd log paths create their directory`(gateway: Bool) async {
        let fm = FileManager()
        let baseDir = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
        let logDir = baseDir.appendingPathComponent("openclaw-tests-\(UUID().uuidString)")
        defer { try? fm.removeItem(at: logDir) }

        // Env mutation must hold TestIsolationLock; raw setenv races parallel
        // tests scanning environ (e.g. OPENCLAW_CONFIG_PATH readers).
        await TestIsolation.withEnvValues(["OPENCLAW_LOG_DIR": logDir.path]) {
            let path = gateway ? LogLocator.launchdGatewayLogPath : LogLocator.launchdLogPath
            let suffix = AppProfile.current.name.map { "-\($0)" } ?? ""
            let filename = gateway ? "openclaw-gateway\(suffix).log" : "openclaw-stdout.log"
            #expect(path == logDir.appendingPathComponent(filename).path)
        }

        var isDir: ObjCBool = false
        #expect(fm.fileExists(atPath: logDir.path, isDirectory: &isDir))
        #expect(isDir.boolValue == true)
    }
}
