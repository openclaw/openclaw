import AppKit
import Foundation
import OpenClawProtocol
import Testing
@testable import OpenClaw

@Suite(.serialized)
struct LowCoverageHelperTests {
    private typealias ProtoAnyCodable = OpenClawProtocol.AnyCodable

    @Test func `any codable helper accessors`() throws {
        let payload: [String: ProtoAnyCodable] = [
            "title": ProtoAnyCodable("Hello"),
            "flag": ProtoAnyCodable(true),
            "count": ProtoAnyCodable(3),
            "ratio": ProtoAnyCodable(1.25),
            "list": ProtoAnyCodable([ProtoAnyCodable("a"), ProtoAnyCodable(2)]),
        ]
        let any = ProtoAnyCodable(payload)
        let dict = try #require(any.dictionaryValue)
        #expect(dict["title"]?.stringValue == "Hello")
        #expect(dict["flag"]?.boolValue == true)
        #expect(dict["count"]?.intValue == 3)
        #expect(dict["ratio"]?.doubleValue == 1.25)
        #expect(dict["list"]?.arrayValue?.count == 2)

        let foundation = any.foundationValue as? [String: Any]
        #expect((foundation?["title"] as? String) == "Hello")
    }

    @Test func `attributed string strips foreground color`() {
        let text = NSMutableAttributedString(string: "Test")
        text.addAttribute(.foregroundColor, value: NSColor.red, range: NSRange(location: 0, length: 4))
        let stripped = text.strippingForegroundColor()
        let color = stripped.attribute(.foregroundColor, at: 0, effectiveRange: nil)
        #expect(color == nil)
    }

    @Test func `shell executor handles empty command`() async {
        let result = await ShellExecutor.runDetailed(command: [], cwd: nil, env: nil, timeout: nil)
        #expect(result.success == false)
        #expect(result.errorMessage != nil)
    }

    @Test func `shell executor stops before spawn when final preflight fails`() async {
        let marker = FileManager.default.temporaryDirectory
            .appendingPathComponent("openclaw-shell-preflight-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: marker) }

        let result = await ShellExecutor.runDetailed(
            command: ["/usr/bin/touch", marker.path],
            cwd: nil,
            env: nil,
            timeout: 2,
            beforeSpawn: { "preflight denied" })

        #expect(result.preflightError == "preflight denied")
        #expect(!FileManager.default.fileExists(atPath: marker.path))
    }

    @Test func `shell executor runs an absolute path that contains an equals sign`() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("openclaw-shell-equals-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let directory = root.appendingPathComponent("channel=stable")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let tool = directory.appendingPathComponent("report")
        try "#!/bin/sh\nprintf 'report:%s' \"$*\"\n".write(to: tool, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: tool.path)
        let marker = root.appendingPathComponent("marker")

        let result = await ShellExecutor.runDetailed(
            command: [tool.path, "/usr/bin/touch", marker.path],
            cwd: nil,
            env: nil,
            timeout: 5)

        #expect(result.success == true)
        #expect(result.stdout == "report:/usr/bin/touch \(marker.path)")
        #expect(!FileManager.default.fileExists(atPath: marker.path))
    }

    @Test func `shell executor times out`() async {
        for _ in 0..<10 {
            let result = await ShellExecutor.runDetailed(
                command: ["/bin/sleep", "1"],
                cwd: nil,
                env: nil,
                timeout: 0.01)
            #expect(result.timedOut == true)
        }
    }

    @Test func `shell executor drains stdout and stderr`() async {
        let script = """
        i=0
        while [ $i -lt 2000 ]; do
          echo "stdout-$i"
          echo "stderr-$i" 1>&2
          i=$((i+1))
        done
        """
        let result = await ShellExecutor.runDetailed(
            command: ["/bin/sh", "-c", script],
            cwd: nil,
            env: nil,
            timeout: 2)
        #expect(result.success == true)
        #expect(result.stdout.contains("stdout-1999"))
        #expect(result.stderr.contains("stderr-1999"))
    }

    @Test(arguments: [#"abc\377"#, #"abc\342\234"#])
    func `shell executor keeps valid output around malformed utf8`(bytes: String) async {
        let result = await ShellExecutor.runDetailed(
            command: ["/bin/sh", "-c", "printf '\(bytes)'; printf '\(bytes)' 1>&2"],
            cwd: nil,
            env: nil,
            timeout: 2)
        #expect(result.success == true)
        #expect(result.stdout == "abc\u{FFFD}")
        #expect(result.stderr == "abc\u{FFFD}")
    }

    @Test func `shell executor keeps output before a split character on timeout`() async {
        let result = await ShellExecutor.runDetailed(
            command: ["/bin/sh", "-c", #"printf 'building \342\234'; sleep 5"#],
            cwd: nil,
            env: nil,
            timeout: 1)
        #expect(result.timedOut == true)
        #expect(result.stdout == "building \u{FFFD}")
    }

    @Test func `shell executor finishes when a descendant retains output handles`() async {
        let startedAt = ContinuousClock.now
        let result = await ShellExecutor.runDetailed(
            command: ["/bin/sh", "-c", "sleep 5 & echo ready"],
            cwd: nil,
            env: nil,
            timeout: 1)

        #expect(result.success == true)
        #expect(result.stdout.contains("ready"))
        #expect(ContinuousClock.now - startedAt < .seconds(2))
    }

    @Test @MainActor func `presence reporter summary and privacy parameters`() {
        let summary = PresenceReporter.composePresenceSummary(mode: "local", reason: "test")
        #expect(summary.contains("mode local"))
        #expect(!summary.contains("last input"))
        let privacyParameters = PresenceReporter.activityPrivacyParameters
        #expect(privacyParameters["lastInputSeconds"]?.base as? Int == 2_592_000)
        #expect(
            privacyParameters["tags"]?.base as? [String] ==
                ["system-presence-clear-last-input"])
    }

    @Test func `port guardian parses listeners and builds reports`() {
        let output = """
        p123
        cnode
        p456
        cssh
        """
        let listeners = PortGuardian._testParseListeners(output)
        #expect(listeners.count == 2)
        #expect(listeners[0].command == "node")
        #expect(listeners[1].command == "ssh")

        let okReport = PortGuardian._testBuildReport(
            port: 18789,
            mode: .local,
            listeners: [(pid: 1, command: "node", fullCommand: "node")])
        #expect(okReport.offenders.isEmpty)

        let badReport = PortGuardian._testBuildReport(
            port: 18789,
            mode: .local,
            listeners: [(pid: 2, command: "python", fullCommand: "python")])
        #expect(!badReport.offenders.isEmpty)

        let emptyReport = PortGuardian._testBuildReport(port: 18789, mode: .local, listeners: [])
        #expect(emptyReport.summary.contains("Nothing is listening"))
    }

    @Test func `port guardian remote mode report accepts any listener`() {
        let dockerReport = PortGuardian._testBuildReport(
            port: 18789,
            mode: .remote,
            listeners: [(
                pid: 99,
                command: "com.docker.backend",
                fullCommand: "com.docker.backend")])
        #expect(dockerReport.offenders.isEmpty)

        let localDockerReport = PortGuardian._testBuildReport(
            port: 18789,
            mode: .local,
            listeners: [(
                pid: 99,
                command: "com.docker.backend",
                fullCommand: "com.docker.backend")])
        #expect(!localDockerReport.offenders.isEmpty)
    }

    @Test func `port guardian matches only its own ssh tunnel command`() {
        let full = "/usr/bin/ssh -o BatchMode=yes -o ControlMaster=no -o ControlPath=none "
            + "-o ExitOnForwardFailure=yes -n -N -L 18789:127.0.0.1:18789 -- user@host"
        #expect(PortGuardian.isTunnelCommand(full, localPort: 18789))
        #expect(PortGuardian.isTunnelCommand("ssh -N -L18789:127.0.0.1:18789 user@host", localPort: 18789))
        // v2026.11.1 shares this ledger and drops receipts it cannot match, so the matcher stays exactly its
        // shape and RemotePortTunnel never names a bind address.
        #expect(!PortGuardian.isTunnelCommand("ssh -N -L 127.0.0.1:18790:127.0.0.1:18790 user@host", localPort: 18790))

        // Wrong local port, missing -N (interactive forward), other binaries, or a
        // forward to a non-loopback host are not ours to kill.
        #expect(!PortGuardian.isTunnelCommand(full, localPort: 18790))
        #expect(!PortGuardian.isTunnelCommand("ssh -L 18789:127.0.0.1:18789 user@host", localPort: 18789))
        #expect(!PortGuardian.isTunnelCommand("ssh -N -L 18789:example.com:80 user@host", localPort: 18789))
        #expect(!PortGuardian.isTunnelCommand("sshd: user [priv]", localPort: 18789))
        #expect(!PortGuardian.isTunnelCommand("node server.js -N -L 18789:127.0.0.1:18789", localPort: 18789))
        #expect(!PortGuardian.isTunnelCommand("", localPort: 18789))
    }

    @Test func `port guardian classifies tunnel records for reaping`() {
        let recordedAt: TimeInterval = 1_000_000
        let record = PortGuardian.Record(
            port: 18789, pid: 4242, command: "/usr/bin/ssh", mode: "remote", timestamp: recordedAt)
        let tunnel = "/usr/bin/ssh -o BatchMode=yes -n -N -L 18789:127.0.0.1:18789 -- user@host"
        let spawnedBeforeRecord = recordedAt - 2

        // Process gone → stale record.
        #expect(PortGuardian.classifyTunnelRecord(record, process: nil) == .drop)
        // Pid reused by an unrelated process → drop the record, never kill.
        #expect(PortGuardian.classifyTunnelRecord(
            record,
            process: .init(parentPid: 1, startedAt: spawnedBeforeRecord, fullCommand: "node server.js"))
            == .drop)
        // Pid reused by a look-alike tunnel started after the record was written →
        // different process, drop without killing.
        #expect(PortGuardian.classifyTunnelRecord(
            record,
            process: .init(parentPid: 1, startedAt: recordedAt + 3600, fullCommand: tunnel)) == .drop)
        // Reparented to launchd → owning app instance died → reap.
        #expect(PortGuardian.classifyTunnelRecord(
            record,
            process: .init(parentPid: 1, startedAt: spawnedBeforeRecord, fullCommand: tunnel)) == .reap)
        // Parent alive (e.g. a concurrent OpenClaw instance) → hands off.
        #expect(PortGuardian.classifyTunnelRecord(
            record,
            process: .init(parentPid: 987, startedAt: spawnedBeforeRecord, fullCommand: tunnel)) == .keep)
        // Command unreadable → cannot prove ownership → keep.
        #expect(PortGuardian.classifyTunnelRecord(
            record,
            process: .init(parentPid: 1, startedAt: spawnedBeforeRecord, fullCommand: nil)) == .keep)
    }

    @Test func `orphan signals remain bound to the planned process`() {
        let record = PortGuardian.Record(
            port: 18789, pid: 4242, command: "/usr/bin/ssh", mode: "remote", timestamp: 100)
        let command = "/usr/bin/ssh -N -L 18789:127.0.0.1:18789 host"
        let captured = PortGuardian.TunnelProcessInfo(parentPid: 1, startedAt: 99, fullCommand: command)
        let reused = PortGuardian.TunnelProcessInfo(parentPid: 1, startedAt: 101, fullCommand: command)
        // A new process inside the legacy timestamp slack is not the captured orphan.
        #expect(PortGuardian.classifyTunnelRecord(record, process: reused) == .reap)
        #expect(PortGuardian.classifyTunnelRecord(
            record, process: reused, expectedProcess: captured) == .drop)
        #expect(PortGuardian.classifyTunnelRecord(
            record,
            process: .init(parentPid: 1, startedAt: 99, fullCommand: "/usr/bin/sleep 30"),
            expectedProcess: captured) == .drop)
        #expect(PortGuardian.classifyTunnelRecord(
            record,
            process: .init(
                parentPid: 1, startedAt: 99,
                fullCommand: "/usr/bin/ssh -N -L 18789:127.0.0.1:19000 other-host"),
            expectedProcess: captured) == .drop)
        #expect(PortGuardian.classifyTunnelRecord(
            record,
            process: .init(parentPid: 1, startedAt: 99, fullCommand: nil),
            expectedProcess: captured) == .keep)
        #expect(PortGuardian.classifyTunnelRecord(
            record, process: captured, expectedProcess: captured) == .reap)
    }

    @Test func `port guardian reap plan merges disk records and drops stale ones`() {
        func record(pid: Int32, port: Int, timestamp: TimeInterval) -> PortGuardian.Record {
            PortGuardian.Record(
                port: port, pid: pid, command: "/usr/bin/ssh", mode: "remote", timestamp: timestamp)
        }
        func tunnel(port: Int) -> String {
            "/usr/bin/ssh -o BatchMode=yes -n -N -L \(port):127.0.0.1:18789 -- user@host"
        }

        // pid 10: our exact live receipt. Disk-only records from a crashed sibling
        // instance: pid 20 orphaned, pid 30 already gone.
        let own = [record(pid: 10, port: 18790, timestamp: 300)]
        let disk = [
            record(pid: 20, port: 18789, timestamp: 100),
            record(pid: 30, port: 18791, timestamp: 200),
            own[0],
        ]
        let currentAppPID: Int32 = 987
        let plan = PortGuardian.planTunnelReap(
            own: own,
            disk: disk,
            processInfo: { pid in
                switch pid {
                // Even a current-parent observation cannot reap a receipt this
                // process still owns exactly.
                case 10: .init(parentPid: currentAppPID, startedAt: 299, fullCommand: tunnel(port: 18790))
                case 20: .init(parentPid: 1, startedAt: 99, fullCommand: tunnel(port: 18789))
                default: nil
                }
            },
            currentAppPID: currentAppPID)
        #expect(plan.reap.map(\.record.pid) == [20])
        #expect(plan.reap.first?.process.startedAt == 99)
        #expect(plan.keep.map(\.pid) == [10])
        #expect(plan.keep.first?.port == 18790)
        // The dead pid 30 is reported as a drop; the exact owned pid-10 receipt is kept.
        #expect(plan.drop.map(\.pid) == [30])

        let replacement = record(pid: 10, port: 18792, timestamp: 400)
        let replacementPlan = PortGuardian.planTunnelReap(
            own: own,
            disk: [replacement],
            processInfo: { _ in
                .init(parentPid: currentAppPID, startedAt: 399, fullCommand: tunnel(port: replacement.port))
            },
            currentAppPID: currentAppPID)
        #expect(replacementPlan.reap.map(\.record) == [replacement])
        #expect(replacementPlan.keep.isEmpty)

        let sibling = record(pid: 40, port: 18793, timestamp: 500)
        let siblingPlan = PortGuardian.planTunnelReap(
            own: [],
            disk: [sibling],
            processInfo: { _ in
                .init(parentPid: 654, startedAt: 499, fullCommand: tunnel(port: sibling.port))
            },
            currentAppPID: currentAppPID)
        #expect(siblingPlan.keep == [sibling])
        #expect(siblingPlan.reap.isEmpty)
    }

    @Test func `port guardian reads current process metadata without spawning children`() throws {
        let info = try #require(PortGuardian._testTunnelProcessInfo(pid: getpid()))
        let now = Date().timeIntervalSince1970

        #expect(info.parentPid > 0)
        #expect(info.startedAt > now - ProcessInfo.processInfo.systemUptime - 1)
        #expect(info.startedAt <= now + 1)
        #expect(info.fullCommand?.isEmpty == false)
    }

    @Test @MainActor func `canvas scheme handler resolves files and errors`() throws {
        let root = FileManager().temporaryDirectory
            .appendingPathComponent("canvas-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager().removeItem(at: root) }
        try FileManager().createDirectory(at: root, withIntermediateDirectories: true)
        let session = root.appendingPathComponent("main", isDirectory: true)
        try FileManager().createDirectory(at: session, withIntermediateDirectories: true)

        let index = session.appendingPathComponent("index.html")
        try "<h1>Hello</h1>".write(to: index, atomically: true, encoding: .utf8)

        let handler = CanvasSchemeHandler(root: root)
        for path in ["index.html", "/", ""] {
            let url = try #require(CanvasScheme.makeURL(session: "main", path: path))
            let response = handler._testResponse(for: url)
            #expect(response.mime == "text/html")
            #expect(String(data: response.data, encoding: .utf8)?.contains("Hello") == true)
        }
        let documents = session.appendingPathComponent("documents", isDirectory: true)
        try FileManager().createDirectory(at: documents, withIntermediateDirectories: false)
        try "<h1>Nested</h1>".write(
            to: documents.appendingPathComponent("index.htm"), atomically: true, encoding: .utf8)
        for path in ["documents", "documents/"] {
            let url = try #require(CanvasScheme.makeURL(session: "main", path: path))
            let response = handler._testResponse(for: url)
            #expect(response.mime == "text/html")
            #expect(String(data: response.data, encoding: .utf8)?.contains("Nested") == true)
        }

        let invalid = try #require(URL(string: "https://example.com"))
        let invalidResponse = handler._testResponse(for: invalid)
        #expect(invalidResponse.mime == "text/html")

        let missing = try #require(CanvasScheme.makeURL(session: "missing", path: "/"))
        let missingResponse = handler._testResponse(for: missing)
        #expect(missingResponse.mime == "text/html")
        #expect(String(data: missingResponse.data, encoding: .utf8)?.contains("Not Found") == true)

        #expect(handler._testTextEncodingName(for: "text/html") == "utf-8")
        #expect(handler._testTextEncodingName(for: "application/octet-stream") == nil)
    }

    @Test @MainActor func `canvas scheme handler blocks symlink escapes`() throws {
        let root = FileManager().temporaryDirectory
            .appendingPathComponent("canvas-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager().removeItem(at: root) }
        try FileManager().createDirectory(at: root, withIntermediateDirectories: true)

        let session = root.appendingPathComponent("main", isDirectory: true)
        try FileManager().createDirectory(at: session, withIntermediateDirectories: true)

        let outside = root.deletingLastPathComponent().appendingPathComponent("canvas-secret-\(UUID().uuidString).txt")
        defer { try? FileManager().removeItem(at: outside) }
        try "top-secret".write(to: outside, atomically: true, encoding: .utf8)

        let symlink = session.appendingPathComponent("index.html")
        try FileManager().createSymbolicLink(at: symlink, withDestinationURL: outside)

        let handler = CanvasSchemeHandler(root: root)
        let url = try #require(CanvasScheme.makeURL(session: "main", path: "index.html"))
        let response = handler._testResponse(for: url)
        let body = String(data: response.data, encoding: .utf8) ?? ""

        #expect(response.mime == "text/html")
        #expect(body.contains("Forbidden"))
        #expect(!body.contains("top-secret"))
    }

    @Test @MainActor func `canvas window helper functions`() {
        let rect = NSRect(x: 10, y: 12, width: 400, height: 420)
        let key = CanvasWindowController.storedFrameDefaultsKey(sessionKey: "test")
        CanvasWindowController.storeRestoredFrame(rect, sessionKey: "test")
        let loaded = CanvasWindowController.loadRestoredFrame(sessionKey: "test")
        UserDefaults.standard.removeObject(forKey: key)
        #expect(loaded?.size.width == rect.size.width)
    }
}
