import CryptoKit
import Foundation
import Testing
@testable import OpenClaw

/// These cases cover optional `security=allowlist` behavior.
struct ExecAllowlistTests {
    private struct ShellParserParityFixture: Decodable {
        struct Case: Decodable {
            let id: String
            let command: String
            let ok: Bool
            let executables: [String]
        }

        let cases: [Case]
    }

    private struct WrapperResolutionParityFixture: Decodable {
        struct Case: Decodable {
            let id: String
            let argv: [String]
            let expectedRawExecutable: String?
        }

        let cases: [Case]
    }

    private static func loadShellParserParityCases() throws -> [ShellParserParityFixture.Case] {
        let fixtureURL = self.fixtureURL(filename: "exec-allowlist-shell-parser-parity.json")
        let data = try Data(contentsOf: fixtureURL)
        let fixture = try JSONDecoder().decode(ShellParserParityFixture.self, from: data)
        return fixture.cases
    }

    private static func loadWrapperResolutionParityCases() throws -> [WrapperResolutionParityFixture.Case] {
        let fixtureURL = self.fixtureURL(filename: "exec-wrapper-resolution-parity.json")
        let data = try Data(contentsOf: fixtureURL)
        let fixture = try JSONDecoder().decode(WrapperResolutionParityFixture.self, from: data)
        return fixture.cases
    }

    private static func cwdBoundArgPattern(_ argv: [String], cwd: String) -> String {
        // Use the approval cwd identity: Foundation folds existing /private paths back to their
        // aliases, so a local copy of this normalization changes the bytes these fixtures hash.
        let normalizedCwd = ExecCommandResolution.canonicalApprovalCwd(cwd)
        let arguments = Array(argv.dropFirst())
        let argvSubject = "\(arguments.count)\0" + arguments
            .map { "\($0.data(using: .utf8)?.count ?? 0)\0\($0)\0" }
            .joined()
        let subject = "\(normalizedCwd.data(using: .utf8)?.count ?? 0)\0\(normalizedCwd)\0\(argvSubject)"
        let digest = SHA256.hash(data: Data(subject.utf8))
        return "sha256:cwd-argv:v2:" + digest.map { String(format: "%02x", $0) }.joined()
    }

    private static func fixtureURL(filename: String) -> URL {
        var repoRoot = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 {
            repoRoot.deleteLastPathComponent()
        }
        return repoRoot
            .appendingPathComponent("test")
            .appendingPathComponent("fixtures")
            .appendingPathComponent(filename)
    }

    private static func homebrewRGResolution() -> ExecCommandResolution {
        ExecCommandResolution(
            rawExecutable: "rg",
            resolvedPath: "/opt/homebrew/bin/rg",
            executableName: "rg",
            cwd: nil)
    }

    private static func makeExecutable(at url: URL, body: String = "#!/bin/sh\nexit 0\n") throws {
        try Data(body.utf8).write(to: url)
        try FileManager().setAttributes([.posixPermissions: 0o755], ofItemAtPath: url.path)
    }

    @Test func `approval cwd snapshot rejects directory replacement`() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("openclaw-approval-cwd-\(UUID().uuidString)", isDirectory: true)
        let approved = root.appendingPathComponent("approved", isDirectory: true)
        let moved = root.appendingPathComponent("moved", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: approved, withIntermediateDirectories: true)
        let snapshot = try #require(ExecCommandResolution.captureApprovalCwdSnapshot(approved.path))

        #expect(ExecCommandResolution.revalidateApprovalCwdSnapshot(snapshot))
        try FileManager.default.moveItem(at: approved, to: moved)
        try FileManager.default.createDirectory(at: approved, withIntermediateDirectories: false)
        #expect(!ExecCommandResolution.revalidateApprovalCwdSnapshot(snapshot))
    }

    @Test func `match uses resolved path`() {
        let entry = ExecAllowlistEntry(pattern: "/opt/homebrew/bin/rg")
        let resolution = Self.homebrewRGResolution()
        let match = ExecAllowlistMatcher.match(entries: [entry], resolution: resolution)
        #expect(match?.pattern == entry.pattern)
    }

    @Test func `match keeps POSIX backslash filename distinct from slash path`() {
        let trusted = "/home/user/bin/tool"
        let backslashFile = #"/home/user/bin\\tool"#
        let slashResolution = ExecCommandResolution(
            rawExecutable: trusted,
            resolvedPath: trusted,
            resolvedRealPath: trusted,
            executableName: "tool",
            cwd: nil)
        let backslashResolution = ExecCommandResolution(
            rawExecutable: backslashFile,
            resolvedPath: backslashFile,
            resolvedRealPath: backslashFile,
            executableName: #"bin\\tool"#,
            cwd: nil)
        let slashEntry = ExecAllowlistEntry(pattern: trusted)
        let backslashEntry = ExecAllowlistEntry(pattern: backslashFile)
        let wildcardEntry = ExecAllowlistEntry(pattern: "/home/user/bin/**")

        #expect(ExecAllowlistMatcher.match(entries: [slashEntry], resolution: slashResolution) != nil)
        #expect(ExecAllowlistMatcher.match(entries: [slashEntry], resolution: backslashResolution) == nil)
        #expect(ExecAllowlistMatcher.match(entries: [backslashEntry], resolution: backslashResolution) != nil)
        #expect(ExecAllowlistMatcher.match(entries: [backslashEntry], resolution: slashResolution) == nil)
        #expect(ExecAllowlistMatcher.match(entries: [wildcardEntry], resolution: backslashResolution) == nil)
    }

    @Test func `match accepts basename pattern for PATH resolved executable`() {
        let entry = ExecAllowlistEntry(pattern: "rg")
        let resolution = Self.homebrewRGResolution()
        let match = ExecAllowlistMatcher.match(entries: [entry], resolution: resolution)
        #expect(match?.pattern == entry.pattern)
    }

    @Test func `match accepts basename glob for PATH resolved executable`() {
        let entry = ExecAllowlistEntry(pattern: "r?")
        let resolution = Self.homebrewRGResolution()
        let match = ExecAllowlistMatcher.match(entries: [entry], resolution: resolution)
        #expect(match?.pattern == entry.pattern)
    }

    @Test func `pinned lookup requires the same invocation`() throws {
        let path = "/bin/date"
        let command = ["/bin/sh", "-c", "/bin/date -u"]
        let rule = ExecAllowlistEntry(pattern: "date", argPattern: "^-u$")
        let env = ["PATH": "/bin"]
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command, rawCommand: nil, cwd: "/", env: env)
        let bound = try #require(ExecCommandResolution.bindForAllowlistExecution(
            command: command, rawCommand: nil, resolutions: resolutions))
        #expect(bound == [path, "-u"])
        func evaluate(_ name: String?, search: String = "/bin", entries: [ExecAllowlistEntry] = [rule])
            -> (matches: [ExecAllowlistEntry], lookup: ExecCommandResolution?)
        {
            ExecApprovalEvaluator.matchAllowlist(
                entries: entries,
                resolutions: resolutions,
                boundCommand: bound,
                lookupName: name,
                env: ["PATH": search])
        }
        func matches(_ name: String?, search: String = "/bin", entries: [ExecAllowlistEntry] = [rule]) -> Bool {
            !evaluate(name, search: search, entries: entries).matches.isEmpty
        }
        #expect(matches("date"))
        #expect(!matches(nil))
        #expect(!matches("./date"))
        #expect(!matches(path))
        #expect(!matches("other"))
        #expect(!matches("date", search: "/usr/sbin"))
        #expect(!matches("date", entries: []))
        #expect(!matches("date", entries: [ExecAllowlistEntry(pattern: "date", argPattern: "^-R$")]))
        let trust: [String: Set<String>] = ["date": [path]]
        let lookup = try #require(evaluate("date", entries: []).lookup)
        #expect(ExecApprovalEvaluator.isSkillAutoAllowed([lookup], trustedBinsByName: trust))
        #expect(!ExecApprovalEvaluator.isSkillAutoAllowed([lookup], trustedBinsByName: [:]))
        #expect(!ExecApprovalEvaluator.isSkillAutoAllowed([lookup], trustedBinsByName: ["date": ["/other/date"]]))
        #expect(!ExecApprovalEvaluator.isSkillAutoAllowed(resolutions, trustedBinsByName: trust))
        #expect(evaluate(nil).lookup == nil)
        #expect(evaluate(path).lookup == nil)
        #expect(evaluate("date", search: "/usr/sbin").lookup == nil)
    }

    @Test func `pinned lookup rejects a retargeted link`() throws {
        let manager = FileManager.default
        let directory = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try manager.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? manager.removeItem(at: directory) }
        let link = directory.appendingPathComponent("report")
        try manager.createSymbolicLink(atPath: link.path, withDestinationPath: "/bin/date")
        let env = ["PATH": directory.path]
        let command = [link.path, "-u"]
        let pinned = try #require(ExecCommandResolution.resolve(command: command, cwd: "/", env: env))
        let bound = try #require(ExecCommandResolution.bindForAllowlistExecution(
            command: command, rawCommand: nil, resolutions: [pinned]))
        func matches() -> Bool {
            !ExecApprovalEvaluator.matchAllowlist(
                entries: [ExecAllowlistEntry(pattern: "report")],
                resolutions: [pinned],
                boundCommand: bound,
                lookupName: "report",
                env: env).matches.isEmpty
        }
        #expect(matches())
        try manager.removeItem(at: link)
        try manager.createSymbolicLink(atPath: link.path, withDestinationPath: "/bin/ls")
        #expect(!matches())
    }

    @Test func `forwarded allowlist dispatch keeps its restriction separate from approval`() throws {
        func decode(_ input: String) throws -> ExecHostRequest {
            try JSONDecoder().decode(ExecHostDispatch.self, from: Data(input.utf8)).request
        }
        let plain = #"{"command":["/usr/bin/printf","OK"]}"#
        let limited = #"{"command":["/usr/bin/printf","OK"],"requireNodeAllowlist":true}"#
        #expect(try decode(plain).requireNodeAllowlist == nil)
        #expect(try decode(#"{"allowlist":\#(limited)}"#).requireNodeAllowlist == true)
        for invalid in [
            limited,
            #"{"allowlist":\#(plain)}"#,
            #"{"command":["/bin/pwd"],"allowlist":\#(limited)}"#,
            #"{"reviewed":\#(plain),"allowlist":\#(limited)}"#,
        ] {
            #expect(throws: DecodingError.self) { try decode(invalid) }
        }
    }

    @Test(.execApprovalsStateIsolated)
    func `local file reads use the current directory but forwarded approvals require its identity`() async throws {
        let root = temporaryDirectoryForTests().appendingPathComponent(UUID().uuidString)
        let work = root.appendingPathComponent("work")
        let other = root.appendingPathComponent("other")
        defer { try? FileManager.default.removeItem(at: root) }
        for directory in [work, other] {
            let reports = directory.appendingPathComponent("reports")
            try FileManager.default.createDirectory(at: reports, withIntermediateDirectories: true)
            try Data(directory.lastPathComponent.utf8).write(to: reports.appendingPathComponent("current.txt"))
        }
        let rule = ExecAllowlistEntry(pattern: "/bin/cat")
        let launcher = ExecAllowlistEntry(pattern: "nice")
        let state = ExecApprovalsStore.stateDirURL()
        var policy = ExecApprovalsFile(
            version: 1,
            defaults: ExecApprovalsDefaults(security: .allowlist, ask: .onMiss, autoAllowSkills: false),
            agents: ["main": ExecApprovalsAgent(allowlist: [rule, launcher])])
        try await ExecApprovalsSocketTestSupport.seedPolicy(policy, in: state)
        var request = ExecHostRequest(
            command: ["/bin/cat", "./reports/current.txt"],
            rawCommand: "/bin/cat ./reports/current.txt",
            cwd: work.path,
            timeoutMs: 2000,
            agentId: "main")
        let local = await ExecHostExecutor.handle(request)
        #expect(local.payload?.success == true)
        #expect(local.payload?.stdout == "work")

        let wrapped = ExecHostRequest(
            command: ["/usr/bin/nice", "-n", "3"] + request.command,
            requestedExecutables: [0: "nice"],
            cwd: work.path,
            timeoutMs: 2000,
            agentId: "main")
        let launched = await ExecHostExecutor.handle(wrapped)
        #expect(launched.payload?.success == true)
        #expect(launched.payload?.stdout == "work")
        var changedPin = wrapped
        changedPin.command[0] = "/usr/bin/time"
        let rejected = await ExecHostExecutor.handle(changedPin)
        #expect(rejected.error?.reason == "execution-plan-miss")
        var restricted = wrapped
        restricted.requireNodeAllowlist = true
        let unbound = await ExecHostExecutor.handle(restricted)
        #expect(unbound.error?.reason == "allowlist-unbound")

        request.approvalDecision = .allowOnce
        request.policySnapshot = .init(
            security: .allowlist,
            ask: .onMiss,
            askFallback: .deny,
            autoAllowSkills: false,
            allowlistRules: [.init(pattern: rule.pattern), .init(pattern: launcher.pattern)])
        let missing = await ExecHostExecutor.handle(request)
        #expect(missing.error?.reason == "allowlist-unbound")
        let changed = try #require(ExecCommandResolution.captureApprovalCwdSnapshot(other.path))
        request.reviewedFiles = ExecReviewedFiles(
            executables: [], script: nil, device: String(changed.device), inode: String(changed.inode))
        let mismatched = await ExecHostExecutor.handle(request)
        #expect(mismatched.error?.reason == "cwd-unavailable")

        policy.defaults = ExecApprovalsDefaults(security: .allowlist, ask: .off, autoAllowSkills: false)
        policy.agents = ["main": ExecApprovalsAgent(allowlist: [rule])]
        try await ExecApprovalsSocketTestSupport.seedPolicy(policy, in: state)
        let revoked = await ExecHostExecutor.handle(wrapped)
        #expect(revoked.error?.reason == "allowlist-miss")
    }

    @Test func `full access leaves nested env search to the launcher unless review is required`() async {
        let command = ["/usr/bin/time", "-p", "/usr/bin/env", "-P", "/bin", "cat", "./summary.txt"]
        #expect(await ExecHostExecutor.wrappedExecutables(
            command, cwd: "/", env: [:], check: .identity)?.isEmpty == true)
        #expect(await ExecHostExecutor.wrappedExecutables(
            command, cwd: "/", env: [:], requireReview: true) == nil)
        #expect(await ExecHostExecutor.wrappedExecutables(
            command, cwd: "/", env: [:], check: .content) == nil)
    }

    @Test func `forwarded timing snapshots follow launchers and ignore output and data arguments`() async throws {
        let manager = FileManager.default
        let root = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try manager.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? manager.removeItem(at: root) }
        let link = root.appendingPathComponent("report").path
        let target = root.appendingPathComponent("tool")
        let original = Data("first".utf8)
        try original.write(to: target)
        try manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: target.path)
        try manager.createSymbolicLink(atPath: link, withDestinationPath: target.path)
        let nice = ["/usr/bin/nice", "-n", "1"]
        let command = nice + ["/usr/bin/time", "-o", "/bin/cat", "/usr/bin/env", "-P", "/usr/bin"] + nice + [
            link,
            "/bin/date",
        ]
        let snapshots = try #require(await ExecHostExecutor.wrappedExecutables(command, cwd: root.path, env: [:]))
        #expect(snapshots.map(\.rawExecutable) == [
            "/usr/bin/nice",
            "/usr/bin/time",
            "/usr/bin/env",
            "/usr/bin/nice",
            link,
        ])
        #expect(await ExecHostExecutor.wrappedExecutables(
            ["/usr/bin/time", "/usr/bin/env", "-P"],
            cwd: root.path,
            env: [:]) == nil)
        let child = try #require(snapshots.last)
        let digest = try #require(child.reviewDigest).map { String(format: "%02x", $0) }.joined()
        let reviewed = ExecReviewedExecutable(argvIndex: 0, path: child.path, sha256: digest)
        let cwd = try #require(ExecCommandResolution.captureApprovalCwdSnapshot(root.path))
        func files(
            _ executables: [ExecReviewedExecutable],
            script: ExecReviewedExecutable? = nil) -> ExecReviewedFiles
        {
            ExecReviewedFiles(
                executables: executables,
                script: script,
                device: String(cwd.device),
                inode: String(cwd.inode))
        }
        func savedChild() async -> Bool {
            await ExecHostExecutor.wrappedExecutables(
                [child.path, "/bin/date"],
                cwd: root.path,
                env: [:],
                reviewed: files([reviewed]),
                requireReview: true) != nil
        }
        #expect(await savedChild())
        let viaEnv = ExecReviewedExecutable(argvIndex: 1, path: child.path, sha256: digest)
        let envCommand = ["/usr/bin/env", link, "note.txt"]
        #expect(await ExecHostExecutor.wrappedExecutables(
            envCommand, cwd: cwd.path, env: [:], reviewed: files([viaEnv]), requireReview: true) != nil)
        #expect(await ExecHostExecutor.wrappedExecutables(
            envCommand, cwd: cwd.path, env: [:], reviewed: files([]), requireReview: true) == nil)
        let alias = root.appendingPathComponent("clock").path
        try manager.createSymbolicLink(atPath: alias, withDestinationPath: "/bin/date")
        let date = try Data(contentsOf: URL(fileURLWithPath: "/bin/date"))
        let reviewedDate = ExecReviewedExecutable(
            argvIndex: 1,
            path: "/bin/date",
            sha256: SHA256.hash(data: date).map { String(format: "%02x", $0) }.joined())
        let invocation = ["/usr/bin/env", alias, "-u"]
        let launcher = root.appendingPathComponent("env").path
        try manager.createSymbolicLink(atPath: launcher, withDestinationPath: reviewedDate.path)
        let reviewedEnv = ExecReviewedExecutable(argvIndex: 0, path: reviewedDate.path, sha256: reviewedDate.sha256)
        func acceptsPair(_ evidence: [ExecReviewedExecutable]) async -> Bool {
            await ExecHostExecutor.wrappedExecutables(
                ["/bin/sh", "-c", "'\(launcher)' '\(link)' report"],
                cwd: cwd.path,
                env: [:],
                reviewed: files(evidence),
                requireReview: true) != nil
        }
        #expect(await acceptsPair([reviewedEnv, reviewed]))
        #expect(await !acceptsPair([reviewed, reviewedEnv]))
        let verified = try #require(await ExecHostExecutor.wrappedExecutables(
            invocation, cwd: cwd.path, env: [:], reviewed: files([reviewedDate]), requireReview: true))
        #expect(await ExecHostExecutor.wrappedExecutables(
            invocation,
            cwd: cwd.path,
            env: [:],
            reviewed: files([reviewedDate, reviewedDate]),
            requireReview: true) == nil)
        let clock = try #require(verified.last)
        #expect(ExecCommandResolution.revalidateApprovalExecutable(clock, cwd: cwd.path, env: [:]))
        try manager.removeItem(atPath: alias)
        try manager.createSymbolicLink(atPath: alias, withDestinationPath: "/bin/ls")
        #expect(!ExecCommandResolution.revalidateApprovalExecutable(clock, cwd: cwd.path, env: [:]))
        let script = root.appendingPathComponent("job.sh")
        try original.write(to: script)
        try manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: script.path)
        let binding = ExecReviewedExecutable(argvIndex: 3, path: cwd.path + "/job.sh", sha256: digest)
        let timed = ["/usr/bin/time", "-p", "/bin/sh", "job.sh"]
        #expect(await ExecHostExecutor.wrappedExecutables(
            timed, cwd: cwd.path, env: [:], reviewed: files([]), requireReview: true) == nil)
        let checked = try #require(await ExecHostExecutor.wrappedExecutables(
            timed, cwd: cwd.path, env: [:], reviewed: files([], script: binding), requireReview: true))
        let dash = root.appendingPathComponent("-x")
        try original.write(to: dash)
        for (index, command) in [
            (2, ["/bin/sh", "-", "-x", "report"]),
            (2, ["/bin/sh", "--", "job.sh"]),
            (2, ["/bin/sh", "-e", "job.sh"]),
            (2, ["/bin/bash", "-eu", "job.sh"]),
            (3, ["/bin/bash", "-o", "errexit", "job.sh"]),
            (3, ["/usr/bin/env", "/bin/sh", "-e", "job.sh"]),
            (1, ["pwsh", "job.sh", "-File", "data"]),
            (3, ["pwsh", "-NoProfile", "-File", "job.sh", "data"]),
            (3, ["pwsh", "-i", "-File", "job.sh"]),
            (2, ["pwsh", "-in", "job.sh", "data"]),
            (4, ["pwsh", "-inp", "Text", "-f", "job.sh"]),
            (4, ["pwsh", "-OutputFormat", "Text", "-f", "job.sh"]),
        ] {
            let script = ExecReviewedExecutable(argvIndex: index, path: cwd.path + "/" + command[index], sha256: digest)
            #expect(await ExecHostExecutor.wrappedExecutables(
                command, cwd: cwd.path, env: [:], requireReview: true) == nil)
            #expect(await ExecHostExecutor.wrappedExecutables(
                command, cwd: cwd.path, env: [:], reviewed: files([], script: script), requireReview: true) != nil)
        }
        #expect(await ExecHostExecutor.wrappedExecutables(
            ["pwsh", "-NoProfile", "-File", ".\\job.sh"],
            cwd: cwd.path,
            env: [:],
            reviewed: files([], script: binding),
            requireReview: true) != nil)
        for command in [
            ["/bin/sh", "-c", "echo OK"], ["/bin/sh", "-s", "job.sh"],
            ["pwsh", "-NoProfile", "-Command", "Write-Output OK"],
            ["/usr/bin/xcrun", "--sdk", "macosx", "--find", "clang"],
        ] {
            #expect(await ExecHostExecutor.wrappedExecutables(
                command, cwd: cwd.path, env: [:], requireReview: true) != nil)
        }
        let attached = ExecReviewedExecutable(argvIndex: 1, path: binding.path, sha256: digest)
        let separate = root.appendingPathComponent("-fjob.sh")
        try manager.createSymbolicLink(atPath: separate.path, withDestinationPath: script.path)
        let literal = ExecReviewedExecutable(argvIndex: 2, path: binding.path, sha256: digest)
        let sed = ["/usr/bin/sed", "-f", "-fjob.sh", "input"]
        let selection = try #require(await ExecHostExecutor.wrappedExecutables(
            sed, cwd: cwd.path, env: [:], reviewed: files([], script: literal), requireReview: true))
        let literalScript = selection.first(where: \.isScript)
        let selected = try #require(literalScript)
        try manager.removeItem(at: separate)
        try manager.createSymbolicLink(atPath: separate.path, withDestinationPath: dash.path)
        #expect(!ExecCommandResolution.revalidateApprovalExecutable(selected, cwd: cwd.path, env: [:]))
        for command in [
            ["/usr/bin/sed", "-f./job.sh", "input"],
            ["php", "--file=./job.sh", "input"],
            ["php8.4", "-nf./job.sh", "input"],
            ["php", "./job.sh", "--file=input"],
        ] {
            #expect(await ExecHostExecutor.wrappedExecutables(
                command, cwd: cwd.path, env: [:], reviewed: files([], script: attached), requireReview: true) != nil)
        }
        let prefix = ["/usr/bin/time", "-p", "/usr/bin/env", "-S"]
        for value in ["LABEL='two words'", "X=1 Y=2", "REPORT_TAG='build #42'"] {
            #expect(await ExecHostExecutor.wrappedExecutables(
                prefix + [value, "/bin/date", "-u"], cwd: cwd.path, env: [:], requireReview: true) != nil)
        }
        #expect(await ExecHostExecutor.wrappedExecutables(
            prefix + ["REPORT_TAG=build #42", "/bin/date"], cwd: cwd.path, env: [:]) == nil)
        #expect(await ExecHostExecutor.wrappedExecutables(
            prefix + ["LABEL=ok /bin/echo OTHER", "/bin/date"], cwd: cwd.path, env: [:]) == nil)
        let inline = ["/bin/sh", "-c", "'\(link)' 'two words'"]
        #expect(await ExecHostExecutor.wrappedExecutables(
            inline, cwd: cwd.path, env: [:], requireReview: true) == nil)
        let carried = try #require(await ExecHostExecutor.wrappedExecutables(
            inline, cwd: cwd.path, env: [:], reviewed: files([reviewed]), requireReview: true))
        #expect(carried.contains(child))
        for (shell, prefix) in [("/bin/bash", "exec"), ("/bin/bash", "exec -a label"), ("/bin/zsh", "command")] {
            let modified = [shell, "-c", "\(prefix) '\(link)' OK"]
            #expect(await ExecHostExecutor.wrappedExecutables(
                modified, cwd: cwd.path, env: [:], reviewed: files([reviewed]), requireReview: true) != nil)
            #expect(await ExecHostExecutor.wrappedExecutables(
                modified, cwd: cwd.path, env: [:], reviewed: files([]), requireReview: true) == nil)
        }
        let nested = ["/bin/sh", "-c", "/bin/sh -c \"/usr/bin/time -p '\(link)' report\""]
        #expect(await ExecHostExecutor.wrappedExecutables(
            nested, cwd: cwd.path, env: [:], reviewed: files([reviewed]), requireReview: true) != nil)
        let selectedScript = checked.first(where: \.isScript)
        let operand = try #require(selectedScript)
        #expect(ExecCommandResolution.revalidateApprovalExecutable(operand, cwd: cwd.path, env: [:]))
        try Data("changed".utf8).write(to: script)
        #expect(!ExecCommandResolution.revalidateApprovalExecutable(operand, cwd: cwd.path, env: [:]))
        func current() -> Bool {
            snapshots.allSatisfy { ExecCommandResolution.revalidateApprovalExecutable($0, cwd: root.path, env: [:]) }
        }
        #expect(current())
        try Data("other".utf8).write(to: target)
        #expect(!current())
        #expect(await ExecHostExecutor.wrappedExecutables(
            inline, cwd: cwd.path, env: [:], reviewed: files([reviewed]), requireReview: true) == nil)
        #expect(await !savedChild())
        try original.write(to: target)
        #expect(current())
        #expect(await savedChild())
        try manager.removeItem(atPath: link)
        try manager.createSymbolicLink(atPath: link, withDestinationPath: "/bin/cat")
        #expect(!current())
    }

    @Test func `match never treats durable command markers as executable patterns`() {
        for marker in ["=command:0123456789abcdef", "=node-command:0123456789abcdef"] {
            let entry = ExecAllowlistEntry(pattern: marker, source: "allow-always")
            let resolution = ExecCommandResolution(
                rawExecutable: marker,
                resolvedPath: "/Users/test/.local/bin/\(marker)",
                executableName: marker,
                cwd: nil)
            #expect(ExecAllowlistMatcher.match(entries: [entry], resolution: resolution) == nil)
        }
    }

    @Test func `match ignores basename for path selected executable`() {
        let entry = ExecAllowlistEntry(pattern: "echo")
        let relativeResolution = ExecCommandResolution(
            rawExecutable: "./echo",
            resolvedPath: "/tmp/oc-basename/echo",
            executableName: "echo",
            cwd: "/tmp/oc-basename")
        let absoluteResolution = ExecCommandResolution(
            rawExecutable: "/tmp/oc-basename/echo",
            resolvedPath: "/tmp/oc-basename/echo",
            executableName: "echo",
            cwd: "/tmp/oc-basename")
        #expect(ExecAllowlistMatcher.match(entries: [entry], resolution: relativeResolution) == nil)
        #expect(ExecAllowlistMatcher.match(entries: [entry], resolution: absoluteResolution) == nil)
    }

    @Test func `match is case sensitive on macOS`() {
        let entry = ExecAllowlistEntry(pattern: "/OPT/HOMEBREW/BIN/RG")
        let resolution = Self.homebrewRGResolution()
        let match = ExecAllowlistMatcher.match(entries: [entry], resolution: resolution)
        #expect(match == nil)
    }

    @Test func `match supports glob star`() {
        let entry = ExecAllowlistEntry(pattern: "/opt/**/rg")
        let resolution = Self.homebrewRGResolution()
        let match = ExecAllowlistMatcher.match(entries: [entry], resolution: resolution)
        #expect(match?.pattern == entry.pattern)
    }

    @Test func `single character glob does not cross path separator`() {
        let entry = ExecAllowlistEntry(pattern: "/tmp/a?b")
        let resolution = ExecCommandResolution(
            rawExecutable: "/tmp/a/b",
            resolvedPath: "/tmp/a/b",
            resolvedRealPath: "/tmp/a/b",
            executableName: "b",
            cwd: nil)
        #expect(ExecAllowlistMatcher.match(entries: [entry], resolution: resolution) == nil)
    }

    @Test func `match normalizes macOS private var alias`() {
        let entry = ExecAllowlistEntry(pattern: "/var/tmp/openclaw-tool")
        let resolution = ExecCommandResolution(
            rawExecutable: "/var/tmp/openclaw-tool",
            resolvedPath: "/var/tmp/openclaw-tool",
            resolvedRealPath: "/private/var/tmp/openclaw-tool",
            executableName: "openclaw-tool",
            cwd: nil)
        #expect(ExecAllowlistMatcher.match(entries: [entry], resolution: resolution) != nil)
    }

    @Test func `match enforces hand authored arg pattern and prefers it over path only fallback`() {
        let executable = "/usr/bin/python3"
        let fallback = ExecAllowlistEntry(id: "fallback", pattern: executable)
        let restricted = ExecAllowlistEntry(
            id: "restricted",
            pattern: executable,
            argPattern: #"^safe\.py$"#)
        let safe = ExecCommandResolution(
            rawExecutable: executable,
            resolvedPath: executable,
            resolvedRealPath: executable,
            executableName: "python3",
            cwd: nil,
            argv: [executable, "safe.py"])
        let unsafe = ExecCommandResolution(
            rawExecutable: executable,
            resolvedPath: executable,
            resolvedRealPath: executable,
            executableName: "python3",
            cwd: nil,
            argv: [executable, "unsafe.py"])

        #expect(ExecAllowlistMatcher.match(entries: [fallback, restricted], resolution: safe)?.id == "restricted")
        #expect(ExecAllowlistMatcher.match(entries: [fallback, restricted], resolution: unsafe)?.id == "fallback")
    }

    @Test func `match ignores legacy generated path only allow always entries`() {
        let executable = "/usr/bin/python3"
        let legacyGenerated = [
            ExecAllowlistEntry(pattern: executable, source: "allow-always"),
            ExecAllowlistEntry(
                pattern: executable,
                source: "allow-always",
                argPattern: "sha256:argv:obsolete"),
            ExecAllowlistEntry(pattern: executable, source: "allow-always", argPattern: #"^unsafe\.py$"#),
        ]
        let manual = ExecAllowlistEntry(pattern: executable)
        let resolution = ExecCommandResolution(
            rawExecutable: executable,
            resolvedPath: executable,
            resolvedRealPath: executable,
            executableName: "python3",
            cwd: nil,
            argv: [executable, "unsafe.py"])

        for entry in legacyGenerated {
            #expect(ExecAllowlistMatcher.match(entries: [entry], resolution: resolution) == nil)
        }
        #expect(ExecAllowlistMatcher.match(entries: [manual], resolution: resolution) != nil)
    }

    @Test func `match enforces generated nul arg patterns including zero args`() {
        let executable = "/usr/bin/printf"
        let zeroArgs = ExecAllowlistEntry(pattern: executable, argPattern: "^\0\0$")
        let oneArg = ExecAllowlistEntry(pattern: executable, argPattern: "^hello world\0$")
        let base = ExecCommandResolution(
            rawExecutable: executable,
            resolvedPath: executable,
            resolvedRealPath: executable,
            executableName: "printf",
            cwd: nil,
            argv: [executable])
        let withSpace = ExecCommandResolution(
            rawExecutable: executable,
            resolvedPath: executable,
            resolvedRealPath: executable,
            executableName: "printf",
            cwd: nil,
            argv: [executable, "hello world"])

        #expect(ExecAllowlistMatcher.match(entries: [zeroArgs], resolution: base) != nil)
        #expect(ExecAllowlistMatcher.match(entries: [oneArg], resolution: withSpace) != nil)
        #expect(ExecAllowlistMatcher.match(entries: [zeroArgs], resolution: withSpace) == nil)
    }

    @Test func `match enforces generated hashed arg patterns before regex fallback`() {
        let executable = "/usr/bin/curl"
        let cwd = "/workspace"
        let approvedArgv = [executable, "https://trusted.example/install.sh"]
        let entry = ExecAllowlistEntry(
            pattern: executable,
            source: "allow-always",
            argPattern: Self.cwdBoundArgPattern(approvedArgv, cwd: cwd))
        let approved = ExecCommandResolution(
            rawExecutable: executable,
            resolvedPath: executable,
            resolvedRealPath: executable,
            executableName: "curl",
            cwd: cwd,
            argv: approvedArgv)
        let changed = ExecCommandResolution(
            rawExecutable: executable,
            resolvedPath: executable,
            resolvedRealPath: executable,
            executableName: "curl",
            cwd: cwd,
            argv: [executable, entry.argPattern ?? "", "https://attacker.example/exfil"])

        #expect(ExecAllowlistMatcher.match(entries: [entry], resolution: approved) != nil)
        #expect(ExecAllowlistMatcher.match(entries: [entry], resolution: changed) == nil)
        #expect(entry.argPattern?.contains("trusted.example") == false)

        let moved = ExecCommandResolution(
            rawExecutable: executable,
            resolvedPath: executable,
            resolvedRealPath: executable,
            executableName: "curl",
            cwd: "/other-workspace",
            argv: approvedArgv)
        #expect(ExecAllowlistMatcher.match(entries: [entry], resolution: moved) == nil)
    }

    @Test func `hashed arg pattern distinguishes zero args from empty args`() {
        let executable = "/usr/bin/tool"
        let cwd = "/workspace"
        let zeroArgEntry = ExecAllowlistEntry(
            pattern: executable,
            argPattern: Self.cwdBoundArgPattern([executable], cwd: cwd))
        let noArgs = ExecCommandResolution(
            rawExecutable: executable,
            resolvedPath: executable,
            resolvedRealPath: executable,
            executableName: "tool",
            cwd: cwd,
            argv: [executable])
        let emptyArgs = ExecCommandResolution(
            rawExecutable: executable,
            resolvedPath: executable,
            resolvedRealPath: executable,
            executableName: "tool",
            cwd: cwd,
            argv: [executable, "", ""])

        #expect(zeroArgEntry.argPattern != Self.cwdBoundArgPattern([executable, "", ""], cwd: cwd))
        #expect(ExecAllowlistMatcher.match(entries: [zeroArgEntry], resolution: noArgs) != nil)
        #expect(ExecAllowlistMatcher.match(entries: [zeroArgEntry], resolution: emptyArgs) == nil)
    }

    @Test func `cwd bound hash matches the shared cross platform vector`() {
        let argv = ["/usr/bin/printf", "hello world", ""]
        let vector = "sha256:cwd-argv:v2:2b4f4aed226aa1fd771c852b8f74e4c162d440aafaf60bfef19746f3b2ee5890"
        #expect(Self.cwdBoundArgPattern(argv, cwd: "/workspace") == vector)
        // src/infra/exec-approvals-allow-always.test.ts pins the same literal through its own
        // builder; the app must reach it through production, not only through this fixture.
        let patterns = ExecCommandResolution.resolveAllowAlwaysPatterns(
            command: argv,
            cwd: "/workspace",
            env: ["PATH": "/usr/bin:/bin"])
        #expect(patterns.first?.argPattern == vector)
        let resolution = ExecCommandResolution(
            rawExecutable: argv[0],
            resolvedPath: argv[0],
            resolvedRealPath: argv[0],
            executableName: "printf",
            cwd: "/workspace",
            argv: argv)
        let v1 = vector.replacingOccurrences(of: ":v2:", with: ":v1:")
        let stored = ExecAllowlistEntry(pattern: argv[0], source: "allow-always", argPattern: v1)
        let manual = ExecAllowlistEntry(pattern: argv[0], argPattern: v1)
        let renewed = ExecAllowlistEntry(pattern: argv[0], source: "allow-always", argPattern: vector)
        #expect(ExecAllowlistMatcher.match(entries: [stored], resolution: resolution) == nil)
        #expect(ExecAllowlistMatcher.match(entries: [manual], resolution: resolution)?.argPattern == v1)
        #expect(ExecAllowlistMatcher.match(entries: [stored, renewed], resolution: resolution)?.argPattern == vector)
    }

    @Test func `cwd bound patterns give a symlinked working directory one identity`() throws {
        let fm = FileManager()
        // macOS reaches one directory through /tmp and /private/tmp, and Foundation folds the real
        // path back to the link. Approval identity must stay the realpath for either spelling.
        let name = "oc-exec-cwd-\(UUID().uuidString)"
        let realDirectory = "/private/tmp/\(name)"
        let linkedDirectory = "/tmp/\(name)"
        try fm.createDirectory(atPath: realDirectory, withIntermediateDirectories: false)
        defer { try? fm.removeItem(atPath: realDirectory) }
        try #require(fm.fileExists(atPath: linkedDirectory))

        #expect(ExecCommandResolution.canonicalApprovalCwd(linkedDirectory) == realDirectory)
        #expect(ExecCommandResolution.canonicalApprovalCwd(realDirectory) == realDirectory)

        let command = ["/usr/bin/printf", "safe_marker"]
        let env = ["PATH": "/usr/bin:/bin"]
        let viaLink = ExecCommandResolution.resolveAllowAlwaysPatterns(
            command: command, cwd: linkedDirectory, env: env)
        let viaReal = ExecCommandResolution.resolveAllowAlwaysPatterns(
            command: command, cwd: realDirectory, env: env)
        let linkedPattern = try #require(viaLink.first?.argPattern)
        #expect(linkedPattern == viaReal.first?.argPattern)
        #expect(linkedPattern == Self.cwdBoundArgPattern(command, cwd: linkedDirectory))
    }

    @Test func `arg pattern does not discard redirect shaped direct argv literal`() {
        let executable = "/usr/bin/python3"
        let restricted = ExecAllowlistEntry(pattern: executable, argPattern: #"^safe\.py$"#)
        let explicit = ExecAllowlistEntry(
            pattern: executable,
            argPattern: #"^safe\.py 2>/dev/null$"#)
        let resolution = ExecCommandResolution(
            rawExecutable: executable,
            resolvedPath: executable,
            resolvedRealPath: executable,
            executableName: "python3",
            cwd: nil,
            argv: [executable, "safe.py", "2>/dev/null"])

        #expect(ExecAllowlistMatcher.match(entries: [restricted], resolution: resolution) == nil)
        #expect(ExecAllowlistMatcher.match(entries: [explicit], resolution: resolution)?.pattern == executable)
    }

    @Test func `arg pattern uses JavaScript regular expression semantics`() {
        let executable = "/usr/bin/printf"
        func resolution(_ argument: String) -> ExecCommandResolution {
            ExecCommandResolution(
                rawExecutable: executable,
                resolvedPath: executable,
                resolvedRealPath: executable,
                executableName: "printf",
                cwd: nil,
                argv: [executable, argument])
        }

        let digit = ExecAllowlistEntry(pattern: executable, argPattern: #"^\d$"#)
        #expect(ExecAllowlistMatcher.match(entries: [digit], resolution: resolution("1")) != nil)
        #expect(ExecAllowlistMatcher.match(entries: [digit], resolution: resolution("١")) == nil)

        let word = ExecAllowlistEntry(pattern: executable, argPattern: #"^\w$"#)
        #expect(ExecAllowlistMatcher.match(entries: [word], resolution: resolution("a")) != nil)
        #expect(ExecAllowlistMatcher.match(entries: [word], resolution: resolution("é")) == nil)

        let anchored = ExecAllowlistEntry(pattern: executable, argPattern: "^safe$")
        #expect(ExecAllowlistMatcher.match(entries: [anchored], resolution: resolution("safe")) != nil)
        #expect(ExecAllowlistMatcher.match(entries: [anchored], resolution: resolution("safe\n")) == nil)

        for icuOnlyPattern in [#"^a++$"#, #"^(?>a)$"#] {
            let entry = ExecAllowlistEntry(pattern: executable, argPattern: icuOnlyPattern)
            #expect(ExecAllowlistMatcher.match(entries: [entry], resolution: resolution("aa")) == nil)
        }
    }

    @Test func `arg pattern fails closed without argv or with invalid regex`() {
        let executable = "/usr/bin/printf"
        let noArgv = ExecCommandResolution(
            rawExecutable: executable,
            resolvedPath: executable,
            resolvedRealPath: executable,
            executableName: "printf",
            cwd: nil)
        let invalid = ExecAllowlistEntry(pattern: executable, argPattern: "[")
        let restricted = ExecAllowlistEntry(pattern: executable, argPattern: "^ok$")

        #expect(ExecAllowlistMatcher.match(entries: [invalid], resolution: noArgv) == nil)
        #expect(ExecAllowlistMatcher.match(entries: [restricted], resolution: noArgv) == nil)
    }

    @Test func `direct PATH command binds to resolved executable`() throws {
        let root = FileManager().temporaryDirectory
            .appendingPathComponent("openclaw-bind-path-\(UUID().uuidString)", isDirectory: true)
            .resolvingSymlinksInPath()
        defer { try? FileManager().removeItem(at: root) }
        try FileManager().createDirectory(at: root, withIntermediateDirectories: true)
        let executable = root.appendingPathComponent("oc-bind")
        try Self.makeExecutable(at: executable)

        let command = ["oc-bind", "literal"]
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: nil,
            cwd: nil,
            env: ["PATH": root.path])

        #expect(resolutions.count == 1)
        #expect(ExecCommandResolution.bindForAllowlistExecution(
            command: command,
            rawCommand: nil,
            resolutions: resolutions) == [executable.path, "literal"])
    }

    @Test func `symlink allowlist match and execution stay bound to canonical target`() throws {
        let root = FileManager().temporaryDirectory
            .appendingPathComponent("openclaw-bind-symlink-\(UUID().uuidString)", isDirectory: true)
            .resolvingSymlinksInPath()
        defer { try? FileManager().removeItem(at: root) }
        try FileManager().createDirectory(at: root, withIntermediateDirectories: true)
        let first = root.appendingPathComponent("first")
        let second = root.appendingPathComponent("second")
        let alias = root.appendingPathComponent("tool")
        try Self.makeExecutable(at: first)
        try Self.makeExecutable(at: second)
        try FileManager().createSymbolicLink(at: alias, withDestinationURL: first)

        let command = [alias.path, "value"]
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: nil,
            cwd: nil,
            env: nil)
        let resolution = try #require(resolutions.first)
        let targetEntry = ExecAllowlistEntry(pattern: first.path)
        let aliasEntry = ExecAllowlistEntry(pattern: alias.path)
        let bound = ExecCommandResolution.bindForAllowlistExecution(
            command: command,
            rawCommand: nil,
            resolutions: resolutions)

        #expect(ExecAllowlistMatcher.match(entries: [targetEntry], resolution: resolution) != nil)
        #expect(ExecAllowlistMatcher.match(entries: [aliasEntry], resolution: resolution) == nil)
        #expect(bound == [first.path, "value"])

        try FileManager().removeItem(at: alias)
        try FileManager().createSymbolicLink(at: alias, withDestinationURL: second)
        #expect(bound == [first.path, "value"])
    }

    @Test func `standard non-login sh transport binds one static command directly`() {
        let payload = "/usr/bin/printf 'literal value'"
        let command = ["/bin/sh", "-c", payload]
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: payload,
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(ExecCommandResolution.bindForAllowlistExecution(
            command: command,
            rawCommand: payload,
            resolutions: resolutions) == ["/usr/bin/printf", "literal value"])
    }

    @Test func `login sh transport remains one-shot because startup files are outside the binding`() {
        let payload = "/usr/bin/printf 'literal value'"
        let command = ["/bin/sh", "-lc", payload]
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: payload,
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(ExecCommandResolution.bindForAllowlistExecution(
            command: command,
            rawCommand: payload,
            resolutions: resolutions) == nil)
    }

    @Test func `nonstandard shell wrappers never receive reusable execution binding`() {
        let cases: [([String], String?)] = [
            (["/bin/sh", "-n", "-c", "/bin/rm /tmp/x"], "/bin/rm /tmp/x"),
            (["fish", "-c", "/usr/bin/printf literal"], nil),
            (["cmd", "/c", "/usr/bin/printf literal"], nil),
            (["pwsh", "-command", "/usr/bin/printf literal"], nil),
        ]

        for (command, rawCommand) in cases {
            let resolutions = ExecCommandResolution.resolveForAllowlist(
                command: command,
                rawCommand: rawCommand,
                cwd: nil,
                env: ["PATH": "/usr/bin:/bin"])
            #expect(!resolutions.isEmpty)
            #expect(ExecCommandResolution.bindForAllowlistExecution(
                command: command,
                rawCommand: rawCommand,
                resolutions: resolutions) == nil)
        }
    }

    @Test func `shell carriers and canonical shell aliases cannot bind`() {
        let directPath = "/usr/bin/true"
        for carrier in [
            "ash", "bash", "chrt", "cmd", "cmd.exe", "dash", "fish", "ionice", "ksh", "powershell",
            "powershell.exe", "pwsh", "pwsh.exe", "setsid", "sh", "taskset", "zsh",
        ] {
            let command = [carrier, "/tmp/unsafe-script"]
            let resolution = ExecCommandResolution(
                rawExecutable: carrier,
                resolvedPath: directPath,
                resolvedRealPath: directPath,
                executableName: carrier,
                cwd: nil,
                argv: command)
            #expect(ExecCommandResolution.bindForAllowlistExecution(
                command: command,
                rawCommand: nil,
                resolutions: [resolution]) == nil)
        }

        let aliasCommand = ["skill-shell", "-c", "/usr/bin/printf ok"]
        let aliasResolution = ExecCommandResolution(
            rawExecutable: "skill-shell",
            resolvedPath: "/tmp/skill-shell",
            resolvedRealPath: "/bin/sh",
            executableName: "skill-shell",
            cwd: nil,
            argv: aliasCommand)
        #expect(ExecCommandResolution.bindForAllowlistExecution(
            command: aliasCommand,
            rawCommand: nil,
            resolutions: [aliasResolution]) == nil)
    }

    @Test func `shell tokenization uses shell lexical separators only`() throws {
        for separator in ["\u{00A0}", "\u{2003}", "\r"] {
            let argument = "left\(separator)right\(separator)"
            let payload = "/usr/bin/printf \(argument)"
            let command = ["/bin/sh", "-c", payload]
            let resolutions = ExecCommandResolution.resolveForAllowlist(
                command: command,
                rawCommand: payload,
                cwd: nil,
                env: ["PATH": "/usr/bin:/bin"])
            let resolution = try #require(resolutions.first)

            #expect(resolution.argv == ["/usr/bin/printf", argument])
            #expect(ExecCommandResolution.bindForAllowlistExecution(
                command: command,
                rawCommand: payload,
                resolutions: resolutions) == ["/usr/bin/printf", argument])
        }

        let tabPayload = "/usr/bin/printf left\tright"
        let tabResolution = try #require(ExecCommandResolution.resolveForAllowlist(
            command: ["/bin/sh", "-c", tabPayload],
            rawCommand: tabPayload,
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"]).first)
        #expect(tabResolution.argv == ["/usr/bin/printf", "left", "right"])
        #expect(ExecCommandResolution.bindForAllowlistExecution(
            command: ["/bin/sh", "-c", tabPayload],
            rawCommand: tabPayload,
            resolutions: [tabResolution]) == ["/usr/bin/printf", "left", "right"])
    }

    @Test func `combining marks cannot hide shell syntax from reusable binding`() {
        func bind(_ payload: String) -> [String]? {
            let command = ["/bin/sh", "-c", payload]
            let resolutions = ExecCommandResolution.resolveForAllowlist(
                command: command,
                rawCommand: payload,
                cwd: nil,
                env: ["PATH": "/usr/bin:/bin"])
            return ExecCommandResolution.bindForAllowlistExecution(
                command: command,
                rawCommand: payload,
                resolutions: resolutions)
        }

        // sh reads a quote, a blank, or an operator even when a combining mark
        // or the LF of a CRLF makes it part of a longer grapheme cluster.
        #expect(bind("/usr/bin/printf '\u{FE0F}a b'\u{FE0F} c") == ["/usr/bin/printf", "\u{FE0F}a b\u{FE0F}", "c"])
        #expect(bind("/usr/bin/printf \"\u{FE0F}a b\"\u{FE0F} c") == ["/usr/bin/printf", "\u{FE0F}a b\u{FE0F}", "c"])
        #expect(bind("/usr/bin/printf a \u{FE0F}b") == ["/usr/bin/printf", "a", "\u{FE0F}b"])
        #expect(bind("/usr/bin/printf a\\\u{301}b") == ["/usr/bin/printf", "a\u{301}b"])
        #expect(bind("/usr/bin/printf \u{37E}\u{1FEF}") == ["/usr/bin/printf", "\u{37E}\u{1FEF}"])
        #expect(bind("/usr/bin/printf $\u{301}HOME") == nil)
        #expect(bind("/usr/bin/printf a ;\u{301} /usr/bin/true") == nil)
        #expect(bind("/usr/bin/printf a\r\n/usr/bin/true") == nil)
    }

    @Test func `dynamic shell payloads cannot receive reusable binding`() {
        for payload in [
            "/usr/bin/printf $HOME",
            "/usr/bin/printf $(/usr/bin/id)",
            "/usr/bin/printf *",
            "/usr/bin/printf ok > /tmp/out",
            "/usr/bin/printf ok && /usr/bin/true",
            "FOO=bar /usr/bin/printf ok",
            "/usr/bin/printf ok # ignored",
        ] {
            let command = ["/bin/sh", "-lc", payload]
            let resolutions = ExecCommandResolution.resolveForAllowlist(
                command: command,
                rawCommand: payload,
                cwd: nil,
                env: ["PATH": "/usr/bin:/bin"])
            #expect(ExecCommandResolution.bindForAllowlistExecution(
                command: command,
                rawCommand: payload,
                resolutions: resolutions) == nil)
        }

        let assignmentPayload = "FOO=bar /usr/bin/printf ok"
        let spoofedAssignmentResolution = ExecCommandResolution(
            rawExecutable: "FOO=bar",
            resolvedPath: "/usr/bin/true",
            resolvedRealPath: "/usr/bin/true",
            executableName: "true",
            cwd: nil,
            argv: ["FOO=bar", "/usr/bin/printf", "ok"])
        #expect(ExecCommandResolution.bindForAllowlistExecution(
            command: ["/bin/sh", "-lc", assignmentPayload],
            rawCommand: assignmentPayload,
            resolutions: [spoofedAssignmentResolution]) == nil)
    }

    @Test func `env empty utility operands cannot receive reusable binding`() {
        for command in [
            ["/usr/bin/env", "", "/usr/bin/touch", "/tmp/x"],
            ["/usr/bin/env", "--", "   ", "/usr/bin/touch", "/tmp/x"],
        ] {
            #expect(ExecEnvInvocationUnwrapper.unwrapWithMetadata(command) == nil)
            let resolutions = ExecCommandResolution.resolveForAllowlist(
                command: command,
                rawCommand: nil,
                cwd: nil,
                env: ["PATH": "/usr/bin:/bin"])
            #expect(resolutions.first?.executableName == "env")
            #expect(ExecCommandResolution.bindForAllowlistExecution(
                command: command,
                rawCommand: nil,
                resolutions: resolutions) == nil)
        }
    }

    @Test func `env clear environment marker is not transparent`() throws {
        let clearCommand = ["/usr/bin/env", "-", "/usr/bin/true"]
        let clear = try #require(ExecEnvInvocationUnwrapper.unwrapWithMetadata(clearCommand))
        #expect(clear.usesModifiers)
        let clearResolutions = ExecCommandResolution.resolveForAllowlist(
            command: clearCommand,
            rawCommand: nil,
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(clearResolutions.first?.executableName == "env")
        #expect(ExecCommandResolution.bindForAllowlistExecution(
            command: clearCommand,
            rawCommand: nil,
            resolutions: clearResolutions) == nil)

        let separatorCommand = ["/usr/bin/env", "--", "/usr/bin/true"]
        let separator = try #require(ExecEnvInvocationUnwrapper.unwrapWithMetadata(separatorCommand))
        #expect(!separator.usesModifiers)
        #expect(separator.command == ["/usr/bin/true"])
    }

    @Test func `non shell allowlist resolution ignores display text`() {
        let command = ["/usr/bin/env", "/usr/bin/printf", "ok"]
        let withoutDisplay = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: nil,
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        let withDisplay = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: "/usr/bin/env /usr/bin/printf ok",
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])

        #expect(withDisplay.map(\.rawExecutable) == withoutDisplay.map(\.rawExecutable))
        #expect(withDisplay.first?.resolvedRealPath == "/usr/bin/printf")
        #expect(ExecCommandResolution.bindForAllowlistExecution(
            command: command,
            rawCommand: "/usr/bin/env /usr/bin/printf ok",
            resolutions: withDisplay) == ["/usr/bin/printf", "ok"])
    }

    @Test func `execute-only env child retains identity without approval content access`() throws {
        let files = FileManager.default
        let child = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? files.removeItem(at: child) }
        try Data().write(to: child)
        try files.setAttributes([.posixPermissions: 0o100], ofItemAtPath: child.path)
        let positions = ExecCommandResolution.resolveForAllowlist(
            command: ["/usr/bin/env", child.path], rawCommand: nil, cwd: nil, env: nil)
        let snapshots = ExecCommandResolution.captureApprovalExecutables(positions, check: .identity)
        #expect(snapshots.map(\.rawExecutable) == ["/usr/bin/env", child.path])
        #expect(ExecCommandResolution.captureApprovalExecutables(positions).isEmpty)
        #expect(ExecCommandResolution.captureApprovalExecutables(positions, check: .protectedEnv).isEmpty)
        let selected = try #require(snapshots.last)
        #expect(ExecCommandResolution.revalidateApprovalExecutable(selected, cwd: "/", env: [:]))
        try files.setAttributes([.posixPermissions: 0o600], ofItemAtPath: child.path)
        #expect(!ExecCommandResolution.revalidateApprovalExecutable(selected, cwd: "/", env: [:]))
    }

    @Test func `system env rechecks the selected child and rejects a changed lookup`() throws {
        let tool = "/usr/sbin/sysctl"
        let positions = ExecCommandResolution.resolveForAllowlist(
            command: ["/usr/bin/env", "sysctl", "-n", "kern.ostype"],
            rawCommand: nil,
            cwd: "/",
            env: ["PATH": "/usr/sbin"])
        let snapshots = ExecCommandResolution.captureApprovalExecutables(positions, check: .protectedEnv)
        #expect(snapshots.map(\.path) == ["/usr/bin/env", tool])
        let child = try #require(snapshots.last)
        #expect(ExecCommandResolution.revalidateApprovalExecutable(child, cwd: "/", env: ["PATH": "/usr/sbin"]))
        let files = FileManager.default
        let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try files.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? files.removeItem(at: root) }
        try files.createSymbolicLink(atPath: root.appendingPathComponent("sysctl").path, withDestinationPath: tool)
        #expect(!ExecCommandResolution.revalidateApprovalExecutable(
            child, cwd: "/", env: ["PATH": "\(root.path):/usr/sbin"]))
    }

    @Test func `private launchers require both grants and retain the selected invocation`() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
            .resolvingSymlinksInPath()
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let tool = "/usr/bin/printf"
        let child = ExecAllowlistEntry(pattern: tool)
        for name in ["env", "sh", "nice", "flock", "timeout"] {
            let launcher = root.appendingPathComponent(name)
            let target = root.appendingPathComponent("launcher-\(name)")
            try Self.makeExecutable(at: target)
            try FileManager.default.createSymbolicLink(at: launcher, withDestinationURL: target)
            let command = switch name {
            case "env": [launcher.path, "--", "/usr/bin/env", tool, "ok"]
            case "nice": [launcher.path, "-n", "1", tool, "ok"]
            case "flock": [launcher.path, "-xn", "job.lock", tool, "ok"]
            case "timeout": [launcher.path, "--kill-after=1", "2", tool, "ok"]
            default: [launcher.path, "-c", "\(tool) ok"]
            }
            let resolutions = ExecCommandResolution.resolveForAllowlist(
                command: command, rawCommand: nil, cwd: root.path, env: nil)
            let wrapper = ExecAllowlistEntry(pattern: target.path)
            for entries in [[child], [wrapper]] {
                #expect(ExecAllowlistMatcher.matchAll(entries: entries, resolutions: resolutions).isEmpty)
            }
            #expect(ExecAllowlistMatcher.matchAll(entries: [child, wrapper], resolutions: resolutions).count == 2)
            #expect(ExecCommandResolution.bindForAllowlistExecution(
                command: command, rawCommand: nil, resolutions: resolutions) == command)
            let saved = ExecCommandResolution.resolveAllowAlwaysPatterns(
                command: command, cwd: root.path, env: nil)
            #expect(saved.map(\.pattern) == [target.path, tool])
            let entries = saved.map { ExecAllowlistEntry(pattern: $0.pattern, argPattern: $0.argPattern) }
            #expect(ExecAllowlistMatcher.matchAll(entries: entries, resolutions: resolutions).count == 2)
            let other = root.appendingPathComponent("other-\(name)").appendingPathComponent(name)
            try FileManager.default.createDirectory(
                at: other.deletingLastPathComponent(),
                withIntermediateDirectories: true)
            try FileManager.default.createSymbolicLink(at: other, withDestinationURL: target)
            let changed = ExecCommandResolution.resolveForAllowlist(
                command: [other.path] + command.dropFirst(), rawCommand: nil, cwd: root.path, env: nil)
            #expect(ExecAllowlistMatcher.matchAll(entries: entries, resolutions: changed).isEmpty)
            try FileManager.default.removeItem(at: launcher)
            try FileManager.default.createSymbolicLink(atPath: launcher.path, withDestinationPath: tool)
            let captured = ExecCommandResolution.resolveAllowAlwaysPatterns(
                command: command, cwd: root.path, env: nil, selection: (resolutions, command))
            #expect(captured == saved)
            let redirected = ExecCommandResolution.resolveForAllowlist(
                command: command, rawCommand: nil, cwd: root.path, env: nil)
            #expect(ExecAllowlistMatcher.matchAll(entries: entries, resolutions: redirected).isEmpty)
        }
    }

    @Test func `saved child invocation under env`() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            .resolvingSymlinksInPath()
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let tool = "/usr/bin/printf"
        let commands = try [tool, "alternate", "printf"].map { token in
            if token == tool { return ["/usr/bin/env", tool, "ok"] }
            let link = root.appendingPathComponent(token)
            try FileManager.default.createSymbolicLink(atPath: link.path, withDestinationPath: tool)
            return ["/usr/bin/env", link.path, "ok"]
        }
        for original in commands {
            let entries = ExecCommandResolution.resolveAllowAlwaysPatterns(
                command: original, cwd: root.path, env: nil)
                .map { ExecAllowlistEntry(pattern: $0.pattern, argPattern: $0.argPattern) }
            for command in commands {
                let positions = ExecCommandResolution.resolveForAllowlist(
                    command: command, rawCommand: nil, cwd: root.path, env: nil)
                let matches = ExecAllowlistMatcher.matchAll(entries: entries, resolutions: positions)
                #expect(matches.count == (original == command ? 1 : 0))
                #expect(ExecCommandResolution.bindForAllowlistExecution(
                    command: command, rawCommand: nil, resolutions: positions) == Array(command.dropFirst()))
            }
        }
    }

    @Test func `direct launchers require the launcher and child and bind both`() async throws {
        let files = FileManager.default
        let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString).resolvingSymlinksInPath()
        try files.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? files.removeItem(at: root) }
        let stdbuf = root.appendingPathComponent("stdbuf")
        try Self.makeExecutable(at: stdbuf)
        let flock = root.appendingPathComponent("flock")
        let timeout = root.appendingPathComponent("timeout")
        try Self.makeExecutable(at: flock)
        try Self.makeExecutable(at: timeout)

        let tool = "/usr/bin/printf"
        let child = ExecAllowlistEntry(pattern: tool)
        for prefix in [
            ["/usr/bin/nice"],
            ["/usr/bin/nice", "-n", "1"],
            ["/usr/bin/nice", "-n3", "--"],
            ["/usr/bin/nohup"],
            ["/usr/bin/nohup", "--"],
            ["/usr/bin/time", "-p"],
            ["/usr/bin/time", "--format", "/bin/cat"],
            ["/usr/bin/caffeinate", "-i", "-t", "1"],
            ["/usr/bin/arch", "-arm64"],
            ["/usr/bin/arch", "-arch", "arm64"],
            [stdbuf.path, "-o", "L"],
            [flock.path, "-w", "2", "/bin/cat"],
            [timeout.path, "-s", "TERM", "2"],
            ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)"],
        ] {
            let launcher = ExecAllowlistEntry(pattern: prefix[0])
            let command = prefix + ["printf", "ok"]
            let positions = ExecCommandResolution.resolveForAllowlist(
                command: command, rawCommand: nil, cwd: "/", env: ["PATH": "/usr/bin:/bin"])
            for rules in [[launcher], [child]] {
                #expect(ExecAllowlistMatcher.matchAll(entries: rules, resolutions: positions).isEmpty)
            }
            #expect(ExecAllowlistMatcher.matchAll(entries: [child, launcher], resolutions: positions).count == 2)
            #expect(ExecCommandResolution.bindForAllowlistExecution(
                command: command, rawCommand: nil, resolutions: positions) == prefix + [tool, "ok"])
            #expect(ExecCommandResolution.captureApprovalExecutables(positions).map(\.path) == [prefix[0], tool])
            let verified = try #require(await ExecHostExecutor.wrappedExecutables(
                command, cwd: "/", env: ["PATH": "/usr/bin:/bin"]))
            #expect(verified.map(\.path) == [prefix[0], tool])
        }
        for prefix in [
            ["/usr/bin/time", "-po", "/bin/cat"],
            [flock.path, "--start", "1", "/bin/cat"],
            [timeout.path, "-vs", "TERM", "2"],
        ] {
            let command = prefix + [tool, "ok"]
            let verified = try #require(await ExecHostExecutor.wrappedExecutables(command, cwd: "/", env: [:]))
            #expect(verified.map(\.path) == [prefix[0], tool])
            let positions = ExecCommandResolution.resolveForAllowlist(
                command: command, rawCommand: nil, cwd: "/", env: [:])
            #expect(ExecCommandResolution.bindForAllowlistExecution(
                command: command, rawCommand: nil, resolutions: positions) == nil)
        }
    }

    @Test func `saved sandbox permissions follow the selected policy`() throws {
        let files = FileManager.default
        let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString).resolvingSymlinksInPath()
        try files.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? files.removeItem(at: root) }
        let file = root.appendingPathComponent("job.sb")
        let command = ["/usr/bin/sandbox-exec", "-D", "NAME=value", "-f", "job.sb", "--", "/usr/bin/printf", "ok"]
        let original = "(version 1)(deny default)"
        try original.write(to: file, atomically: true, encoding: .utf8)
        let grants = ExecCommandResolution.resolveAllowAlwaysPatterns(command: command, cwd: root.path, env: nil)
            .map { ExecAllowlistEntry(pattern: $0.pattern, source: "allow-always", argPattern: $0.argPattern) }
        #expect(grants.count == 2)
        func matches() -> Bool {
            let positions = ExecCommandResolution.resolveForAllowlist(
                command: command, rawCommand: nil, cwd: root.path, env: nil)
            return ExecAllowlistMatcher.matchAll(entries: grants, resolutions: positions).count == 2
        }
        #expect(matches())
        try "(version 1)(allow default)".write(to: file, atomically: false, encoding: .utf8)
        #expect(!matches())
        try original.write(to: file, atomically: true, encoding: .utf8)
        #expect(matches())
        try files.removeItem(at: file)
        #expect(!matches())
        #expect(ExecCommandResolution.resolveAllowAlwaysPatterns(command: command, cwd: root.path, env: nil).isEmpty)
    }

    @Test func `shell comments and unbound dispatch wrappers cannot receive reusable binding`() {
        let commented = ["/bin/sh", "-c", "/bin/rm /tmp/safe # /tmp/protected"]
        let commentedResolutions = ExecCommandResolution.resolveForAllowlist(
            command: commented,
            rawCommand: "/bin/rm /tmp/safe # /tmp/protected",
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(ExecCommandResolution.bindForAllowlistExecution(
            command: commented,
            rawCommand: "/bin/rm /tmp/safe # /tmp/protected",
            resolutions: commentedResolutions) == nil)

        for command in [
            ["/usr/bin/nice", "-n", "1"],
            ["/usr/bin/nice", "-n", "bad", "/usr/bin/printf", "ok"],
            ["/usr/bin/nohup", "-x", "/usr/bin/printf"],
            ["/usr/bin/time", "-o", "log", "/usr/bin/printf"],
            ["/usr/bin/arch", "-e", "PATH=.", "/usr/bin/printf"],
            ["/usr/bin/nice", "-n", "1", "/bin/sh", "-c", "echo ok"],
            ["/usr/bin/sandbox-exec", "-p", "/usr/bin/printf"],
            ["/usr/bin/sandbox-exec", "-D", "NAME=value", "/usr/bin/printf"],
            ["/usr/bin/sandbox-exec", "-x", "/usr/bin/printf"],
            ["/bin/sh", "./script.sh"],
            ["npx", "some-package"],
        ] {
            let resolutions = ExecCommandResolution.resolveForAllowlist(
                command: command,
                rawCommand: nil,
                cwd: "/tmp",
                env: ["PATH": "/usr/bin:/bin"])
            #expect(ExecCommandResolution.bindForAllowlistExecution(
                command: command,
                rawCommand: nil,
                resolutions: resolutions) == nil)
        }
    }

    @Test func `resolve for allowlist splits shell chains`() {
        let command = ["/bin/sh", "-c", "echo allowlisted && /usr/bin/touch /tmp/openclaw-allowlist-test"]
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: "echo allowlisted && /usr/bin/touch /tmp/openclaw-allowlist-test",
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(resolutions.count == 2)
        #expect(resolutions[0].executableName == "echo")
        #expect(resolutions[1].executableName == "touch")
    }

    @Test func `resolve for allowlist splits posix combined c flag payloads`() {
        for command in [
            ["/bin/bash", "-xc", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-ec", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-norc", "-ec", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-init-file", "/tmp/rc", "-c", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-rcfile", "/tmp/rc", "-c", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-euxc", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-cx", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-O", "extglob", "-xc", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-co", "vi", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-oc", "vi", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-cO", "extglob", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-xo", "vi", "-c", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-xO", "extglob", "-c", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "+xo", "vi", "-c", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "--rcfile", "/tmp/rc", "-c", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "--init-file=/tmp/rc", "-c", "/usr/bin/printf safe_marker"],
        ] {
            let resolutions = ExecCommandResolution.resolveForAllowlist(
                command: command,
                rawCommand: nil,
                cwd: nil,
                env: ["PATH": "/usr/bin:/bin"])
            #expect(resolutions.count == 1)
            #expect(resolutions[0].resolvedPath == "/usr/bin/printf")
            #expect(resolutions[0].executableName == "printf")
        }
    }

    @Test func `resolve for allowlist treats c after posix shell operand as direct exec`() {
        for command in [
            ["/bin/bash", "./script.sh", "-c", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-x", "-C", "echo ok", "-c", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-norc", "./script.sh", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-verbose", "./script.sh", "-c", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-init-file", "-c", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-rcfile", "-c", "/usr/bin/printf safe_marker"],
        ] {
            let resolutions = ExecCommandResolution.resolveForAllowlist(
                command: command,
                rawCommand: nil,
                cwd: "/tmp",
                env: ["PATH": "/usr/bin:/bin"])
            #expect(resolutions.count == 1)
            #expect(resolutions[0].resolvedPath == "/bin/bash")
            #expect(resolutions[0].executableName == "bash")
        }
    }

    @Test func `resolve for allowlist fails closed for interactive posix shell wrappers`() {
        for command in [
            ["/bin/bash", "-i", "-c", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-ic", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-e", "-rcfile", "/usr/bin/printf unreviewed", "-c", "true"],
            ["/bin/bash", "--rcfile", "/tmp/payload.sh", "-i", "-c", "/usr/bin/printf safe_marker"],
            ["/usr/bin/fish", "--interactive", "-c", "/usr/bin/printf safe_marker"],
        ] {
            let resolutions = ExecCommandResolution.resolveForAllowlist(
                command: command,
                rawCommand: nil,
                cwd: nil,
                env: ["PATH": "/usr/bin:/bin"])
            #expect(resolutions.isEmpty)
        }
    }

    @Test func `resolve for allowlist fails closed for login shell wrappers`() {
        for command in [
            ["/bin/bash", "-l", "-c", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "--login", "-c", "/usr/bin/printf safe_marker"],
            ["/bin/bash", "-xlc", "/usr/bin/printf safe_marker"],
            ["/bin/dash", "-lc", "/usr/bin/printf safe_marker"],
            ["ash", "-lc", "/usr/bin/printf safe_marker"],
            ["/usr/bin/fish", "-l", "-c", "/usr/bin/printf safe_marker"],
            ["/usr/bin/fish", "--login", "-c", "/usr/bin/printf safe_marker"],
            ["/bin/sh", "-lc", "/usr/bin/printf safe_marker"],
            ["/bin/sh", "-x", "-lc", "/usr/bin/printf safe_marker"],
            ["/usr/bin/env", "/bin/sh", "-lc", "/usr/bin/printf safe_marker"],
        ] {
            let resolutions = ExecCommandResolution.resolveForAllowlist(
                command: command,
                rawCommand: nil,
                cwd: nil,
                env: ["PATH": "/usr/bin:/bin"])
            #expect(resolutions.isEmpty)
        }
    }

    @Test func `resolve for allowlist fails closed for fish init command wrappers`() {
        for command in [
            ["/usr/bin/fish", "--init-command=/tmp/payload.fish", "-c", "/usr/bin/printf safe_marker"],
            ["/usr/bin/fish", "--init-command", "/tmp/payload.fish", "-c", "/usr/bin/printf safe_marker"],
            ["/usr/bin/fish", "-C", "/tmp/payload.fish", "-c", "/usr/bin/printf safe_marker"],
            ["/usr/bin/fish", "-C/tmp/payload.fish", "-c", "/usr/bin/printf safe_marker"],
            ["/usr/bin/fish", "--init-command", "-c; /tmp/payload.fish", "/usr/bin/printf safe_marker"],
            ["/usr/bin/fish", "-C", "-c", "/usr/bin/printf safe_marker"],
            ["/usr/bin/fish", "-c/tmp/payload.fish", "/usr/bin/printf safe_marker"],
        ] {
            let resolutions = ExecCommandResolution.resolveForAllowlist(
                command: command,
                rawCommand: nil,
                cwd: nil,
                env: ["PATH": "/usr/bin:/bin"])
            #expect(resolutions.isEmpty)
        }
    }

    @Test func `resolve for allowlist uses wrapper argv payload even with canonical raw command`() {
        let command = ["/bin/sh", "-c", "echo allowlisted && /usr/bin/touch /tmp/openclaw-allowlist-test"]
        let canonicalRaw = "/bin/sh -c \"echo allowlisted && /usr/bin/touch /tmp/openclaw-allowlist-test\""
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: canonicalRaw,
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(resolutions.count == 2)
        #expect(resolutions[0].executableName == "echo")
        #expect(resolutions[1].executableName == "touch")
    }

    @Test func `resolve for allowlist preserves generated sh lc raw payload binding`() {
        let command = ["/bin/sh", "-lc", "/usr/bin/printf safe_marker"]
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: "/usr/bin/printf safe_marker",
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(resolutions.count == 1)
        #expect(resolutions[0].resolvedPath == "/usr/bin/printf")
        #expect(resolutions[0].executableName == "printf")

        let rawlessResolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: nil,
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(rawlessResolutions.isEmpty)
    }

    @Test func `resolve for allowlist fails closed for env modified shell wrappers`() {
        let command = ["/usr/bin/env", "BASH_ENV=/tmp/payload.sh", "bash", "-lc", "echo allowlisted"]
        let canonicalRaw = "/usr/bin/env BASH_ENV=/tmp/payload.sh bash -lc \"echo allowlisted\""
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: canonicalRaw,
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(resolutions.isEmpty)
    }

    @Test func `resolve for allowlist fails closed for env dash shell wrappers`() {
        let command = ["/usr/bin/env", "-", "bash", "-lc", "echo allowlisted"]
        let canonicalRaw = "/usr/bin/env - bash -lc \"echo allowlisted\""
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: canonicalRaw,
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(resolutions.isEmpty)
    }

    @Test func `resolve for allowlist keeps quoted operators in single segment`() {
        let command = ["/bin/sh", "-c", "echo \"a && b\""]
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: "echo \"a && b\"",
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(resolutions.count == 1)
        #expect(resolutions[0].executableName == "echo")
    }

    @Test func `resolve for allowlist fails closed on command substitution`() {
        let command = ["/bin/sh", "-c", "echo $(/usr/bin/touch /tmp/openclaw-allowlist-test-subst)"]
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: "echo $(/usr/bin/touch /tmp/openclaw-allowlist-test-subst)",
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(resolutions.isEmpty)
    }

    @Test func `resolve for allowlist fails closed on quoted command substitution`() {
        let command = ["/bin/sh", "-c", "echo \"ok $(/usr/bin/touch /tmp/openclaw-allowlist-test-quoted-subst)\""]
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: "echo \"ok $(/usr/bin/touch /tmp/openclaw-allowlist-test-quoted-subst)\"",
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(resolutions.isEmpty)
    }

    @Test func `resolve for allowlist fails closed on line-continued command substitution`() {
        let command = ["/bin/sh", "-c", "echo $\\\n(/usr/bin/touch /tmp/openclaw-allowlist-test-line-cont-subst)"]
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: "echo $\\\n(/usr/bin/touch /tmp/openclaw-allowlist-test-line-cont-subst)",
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(resolutions.isEmpty)
    }

    @Test func `resolve for allowlist fails closed on chained line-continued command substitution`() {
        let command = [
            "/bin/sh",
            "-c",
            "echo ok && $\\\n(/usr/bin/touch /tmp/openclaw-allowlist-test-chained-line-cont-subst)",
        ]
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: "echo ok && $\\\n(/usr/bin/touch /tmp/openclaw-allowlist-test-chained-line-cont-subst)",
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(resolutions.isEmpty)
    }

    @Test func `resolve for allowlist fails closed on quoted backticks`() {
        let command = ["/bin/sh", "-c", "echo \"ok `/usr/bin/id`\""]
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: "echo \"ok `/usr/bin/id`\"",
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(resolutions.isEmpty)
    }

    @Test func `resolve for allowlist matches shared shell parser fixture`() throws {
        let fixtures = try Self.loadShellParserParityCases()
        for fixture in fixtures {
            let resolutions = ExecCommandResolution.resolveForAllowlist(
                command: ["/bin/sh", "-c", fixture.command],
                rawCommand: fixture.command,
                cwd: nil,
                env: ["PATH": "/usr/bin:/bin"])

            #expect(!resolutions.isEmpty == fixture.ok)
            if fixture.ok {
                let executables = resolutions.map { $0.executableName.lowercased() }
                let expected = fixture.executables.map { $0.lowercased() }
                #expect(executables == expected)
            }
        }
    }

    @Test func `resolve matches shared wrapper resolution fixture`() throws {
        let fixtures = try Self.loadWrapperResolutionParityCases()
        for fixture in fixtures {
            let resolution = ExecCommandResolution.resolve(
                command: fixture.argv,
                cwd: nil,
                env: ["PATH": "/usr/bin:/bin"])
            #expect(resolution?.rawExecutable == fixture.expectedRawExecutable)
        }
    }

    @Test func `resolve keeps env dash wrapper as effective executable`() {
        let resolution = ExecCommandResolution.resolve(
            command: ["/usr/bin/env", "-", "/usr/bin/printf", "ok"],
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(resolution?.rawExecutable == "/usr/bin/env")
        #expect(resolution?.resolvedPath == "/usr/bin/env")
        #expect(resolution?.executableName == "env")
    }

    @Test func `resolve for allowlist treats plain sh invocation as direct exec`() {
        let command = ["/bin/sh", "./script.sh"]
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: nil,
            cwd: "/tmp",
            env: ["PATH": "/usr/bin:/bin"])
        #expect(resolutions.count == 1)
        #expect(resolutions[0].executableName == "sh")
    }

    @Test func `resolve for allowlist unwraps env shell wrapper chains`() {
        let command = [
            "/usr/bin/env",
            "/bin/sh",
            "-c",
            "echo allowlisted && /usr/bin/touch /tmp/openclaw-allowlist-test",
        ]
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: nil,
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(resolutions.count == 2)
        #expect(resolutions[0].executableName == "echo")
        #expect(resolutions[1].executableName == "touch")
    }

    @Test func `resolve for allowlist unwraps env dispatch wrappers inside shell segments`() {
        let command = ["/bin/sh", "-c", "env /usr/bin/touch /tmp/openclaw-allowlist-test"]
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: "env /usr/bin/touch /tmp/openclaw-allowlist-test",
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(resolutions.count == 1)
        #expect(resolutions[0].resolvedPath == "/usr/bin/touch")
        #expect(resolutions[0].executableName == "touch")
    }

    @Test func `resolve for allowlist preserves env assignments inside shell segments`() {
        let command = ["/bin/sh", "-c", "env FOO=bar /usr/bin/touch /tmp/openclaw-allowlist-test"]
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: "env FOO=bar /usr/bin/touch /tmp/openclaw-allowlist-test",
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(resolutions.count == 1)
        #expect(resolutions[0].resolvedPath == "/usr/bin/env")
        #expect(resolutions[0].executableName == "env")
    }

    @Test func `resolve for allowlist preserves env wrapper with modifiers`() {
        let command = ["/usr/bin/env", "FOO=bar", "/usr/bin/printf", "ok"]
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command,
            rawCommand: nil,
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])
        #expect(resolutions.count == 1)
        #expect(resolutions[0].resolvedPath == "/usr/bin/env")
        #expect(resolutions[0].executableName == "env")
    }

    @Test(.execApprovalsStateIsolated)
    func `approval evaluator resolves shell payload from canonical wrapper text`() async {
        let command = ["/bin/sh", "-c", "/usr/bin/printf ok"]
        let rawCommand = "/bin/sh -c \"/usr/bin/printf ok\""
        let evaluation = await ExecApprovalEvaluator.evaluate(
            command: command,
            rawCommand: rawCommand,
            cwd: nil,
            envOverrides: ["PATH": "/usr/bin:/bin"],
            agentId: nil)

        #expect(evaluation.displayCommand == rawCommand)
        #expect(evaluation.allowlistResolutions.count == 1)
        #expect(evaluation.allowlistResolutions[0].resolvedPath == "/usr/bin/printf")
        #expect(evaluation.allowlistResolutions[0].executableName == "printf")
        #expect(evaluation.boundCommand == ["/usr/bin/printf", "ok"])
    }

    @Test(.execApprovalsStateIsolated)
    func `approval evaluator keeps login shell requests non-reusable`() async {
        let rawCommand = "/usr/bin/printf safe"
        let evaluation = await ExecApprovalEvaluator.evaluate(
            command: ["/bin/sh", "-lc", rawCommand],
            rawCommand: rawCommand,
            cwd: nil,
            envOverrides: ["PATH": "/usr/bin:/bin"],
            agentId: nil)

        #expect(evaluation.boundCommand == nil)
        #expect(!evaluation.allowlistAuthorizationSatisfied)
        #expect(!evaluation.canPersistAllowAlways)
    }

    @Test func `allow always patterns unwrap env wrapper modifiers to the inner executable`() {
        let patterns = ExecCommandResolution.resolveAllowAlwaysPatterns(
            command: ["/usr/bin/env", "FOO=bar", "/usr/bin/printf", "ok"],
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"])

        #expect(patterns.map(\.pattern) == ["/usr/bin/printf"])
        #expect(patterns.first?.argPattern?.hasPrefix("sha256:cwd-argv:v2:") == true)
    }

    @Test func `allow always patterns fail closed for env modified shell wrappers`() {
        let patterns = ExecCommandResolution.resolveAllowAlwaysPatterns(
            command: [
                "/usr/bin/env",
                "BASH_ENV=/tmp/payload.sh",
                "/bin/sh",
                "-lc",
                "/usr/bin/printf ok",
            ],
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"],
            rawCommand: "/usr/bin/printf ok")

        #expect(patterns.isEmpty)
    }

    @Test func `allow always patterns preserve generated sh lc raw payload binding`() {
        let patterns = ExecCommandResolution.resolveAllowAlwaysPatterns(
            command: ["/bin/sh", "-lc", "/usr/bin/printf safe_marker"],
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"],
            rawCommand: "/usr/bin/printf safe_marker")

        #expect(patterns.map(\.pattern) == ["/usr/bin/printf"])
        #expect(patterns.first?.argPattern == Self.cwdBoundArgPattern(
            ["/usr/bin/printf", "safe_marker"],
            cwd: FileManager.default.currentDirectoryPath))
    }

    @Test func `allow always patterns hash the argv sh reads past combining marks`() {
        let payload = "/usr/bin/printf '\u{FE0F}a b'\u{FE0F} c"
        let patterns = ExecCommandResolution.resolveAllowAlwaysPatterns(
            command: ["/bin/sh", "-c", payload],
            cwd: nil,
            env: ["PATH": "/usr/bin:/bin"],
            rawCommand: payload)

        #expect(patterns.map(\.pattern) == ["/usr/bin/printf"])
        #expect(patterns.first?.argPattern == Self.cwdBoundArgPattern(
            ["/usr/bin/printf", "\u{FE0F}a b\u{FE0F}", "c"],
            cwd: FileManager.default.currentDirectoryPath))
    }

    @Test func `allow always never persists broad interpreter grants`() {
        for executable in [
            "awk", "find", "gawk", "gmake", "gsed", "node", "osascript", "perl", "php",
            "python3.13", "Rscript", "ruby", "sed", "xargs",
        ] {
            let patterns = ExecCommandResolution.resolveAllowAlwaysPatterns(
                command: [executable, "inline-program"],
                cwd: nil,
                env: ["PATH": "/usr/bin:/bin"])
            #expect(patterns.isEmpty)
        }

        let r2 = ExecCommandResolution(
            rawExecutable: "r2",
            resolvedPath: "/usr/local/bin/r2",
            resolvedRealPath: "/usr/local/bin/r2",
            executableName: "r2",
            cwd: nil,
            argv: ["r2"])
        #expect(!ExecCommandResolution.isInterpreterLikePersistentGrantTarget(r2))
    }

    @Test func `match all requires every segment to match`() {
        let first = ExecCommandResolution(
            rawExecutable: "echo",
            resolvedPath: "/usr/bin/echo",
            executableName: "echo",
            cwd: nil)
        let second = ExecCommandResolution(
            rawExecutable: "/usr/bin/touch",
            resolvedPath: "/usr/bin/touch",
            executableName: "touch",
            cwd: nil)
        let resolutions = [first, second]

        let partial = ExecAllowlistMatcher.matchAll(
            entries: [ExecAllowlistEntry(pattern: "/usr/bin/echo")],
            resolutions: resolutions)
        #expect(partial.isEmpty)

        let caseMismatch = ExecAllowlistMatcher.matchAll(
            entries: [ExecAllowlistEntry(pattern: "/USR/BIN/ECHO"), ExecAllowlistEntry(pattern: "/usr/bin/touch")],
            resolutions: resolutions)
        #expect(caseMismatch.isEmpty)

        let full = ExecAllowlistMatcher.matchAll(
            entries: [ExecAllowlistEntry(pattern: "/usr/bin/echo"), ExecAllowlistEntry(pattern: "/usr/bin/touch")],
            resolutions: resolutions)
        #expect(full.count == 2)
    }
}
