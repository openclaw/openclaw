import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw

struct ExecHostRequestEvaluatorTests {
    @Test func `settings preserve login consent without granting legacy entries`() throws {
        let binding = String(repeating: "a", count: 64)
        let input = """
        [{"id":"one","pattern":"/bin/echo","loginStartup":{"binding":"\(binding)","expiresAt":4242}},"/bin/date"]
        """
        let decoder = JSONDecoder()
        var entries = try decoder.decode([ExecAllowlistEntry].self, from: Data(input.utf8))
        entries[1].lastUsedAt = 900
        let restored = try decoder.decode([ExecAllowlistEntry].self, from: JSONEncoder().encode(entries))
        #expect(restored[0].loginStartup?.binding == binding)
        #expect(restored[0].loginStartup?.expiresAt == 4242)
        #expect(restored[1].loginStartup == nil)
    }

    @Test func `login approval matches the Node operation including argv and initial context`() {
        let command = ["/bin/sh", "-lc", "/bin/echo ok"]
        #expect(ExecLoginApproval.applies(to: command))
        #expect(ExecLoginApproval.applies(to: ["/bin/bash", "-l"]))
        #expect(ExecLoginApproval.applies(to: ["/bin/bash", "--login"]))
        #expect(!ExecLoginApproval.applies(to: ["/bin/bash", "--noprofile"]))
        #expect(!ExecLoginApproval.applies(to: ["/bin/bash", "--noprofile", "-l"]))
        #expect(!ExecLoginApproval.applies(to: ["/bin/bash", "-il"]))
        let script = "/private/tmp/report.sh"
        #expect(!ExecLoginApproval.applies(to: ["/bin/bash", "--noprofile", "-l", script]))
        #expect(!ExecLoginApproval.applies(to: ["/bin/bash", "--noprofile", "--login", "--", script]))
        #expect(!ExecLoginApproval.applies(to: ["/bin/bash", "--noprofile", "-lc", "true"]))
        #expect(ExecLoginApproval.applies(to: ["/bin/bash", "-l", script, "--noprofile"]))
        #expect(ExecLoginApproval.applies(to: ["/bin/bash", "-l", script]))
        #expect(ExecLoginApproval.applies(to: ["/bin/bash", "--login", "--", script]))
        #expect(ExecLoginApproval.applies(to: ["/bin/sh", "-el", script]))
        #expect(ExecLoginApproval.applies(to: ["/bin/zsh", "-o", "login", script]))
        #expect(ExecLoginApproval.applies(to: ["/bin/zsh", "-ologin", script]))
        #expect(!ExecLoginApproval.applies(to: ["/bin/zsh", "-o", "interactive", "-l", script]))
        #expect(!ExecLoginApproval.applies(to: ["/bin/bash", script, "-l"]))
        #expect(!ExecLoginApproval.applies(to: ["/bin/bash", "-il", script]))
        #expect(!ExecLoginApproval.applies(to: ["/bin/bash", "--rcfile", "-l", script]))
        #expect(!ExecLoginApproval.applies(to: ["/bin/sh", "-c", "/bin/echo ok"]))
        func operation(
            _ argv: [String],
            node: String = "node-1",
            inode: UInt64 = 9_007_199_254_740_993,
            birthtimeNs: Int64 = 1_731_000_000_987_654_321) -> String?
        {
            ExecLoginApproval.operation(
                command: argv,
                launchers: ExecLoginApproval.launchers(
                    command: argv, cwd: "/private/tmp", env: ["PATH": "/usr/bin:/bin"]) ?? [],
                directory: ExecApprovalCwdSnapshot(
                    path: "/private/tmp",
                    device: 17,
                    inode: inode,
                    birthtimeNs: birthtimeNs),
                env: ["Z": "2", "A": "1"],
                agentId: "main",
                nodeId: node)?.identifier
        }
        #expect(operation(command) == "48b261f4f8f6752081eb58be97864bc7ad82c641438031698ec3b92947a3ad5c")
        #expect(operation(["/bin/sh", "-lc", "/bin/bash -lc '/bin/echo ok'"]) ==
            "447d06a35e0ada012d722abb449f011d2ef6f00cdad544e8461a2d095b9641f5")
        #expect(operation(["/bin/sh", "-c", "/bin/bash -lc '/bin/echo ok'"]) ==
            "14d206bdecebcacea77a18991aa9b4f654665e0a53365f05f5408b1113a7c588")
        #expect(operation(["/bin/sh", "-c", "/bin/bash -lc 'echo ok'"]) ==
            "c069b4ba521b40b860c23406c847ee75b0d17675924ccfe885090da5b57da0eb")
        #expect(operation(["/bin/sh", "-c", "/usr/bin/env /bin/bash -lc 'echo ok'"]) ==
            "1082b888c4b57766c8b9ce2be3347a749b081f6003c97f38bc0d72f9dc97f7cb")
        for prefix in ["command", "command -p --", "exec --"] {
            #expect(operation(["/bin/sh", "-c", "\(prefix) /bin/bash -lc true"]) != nil)
        }
        #expect(operation(["/bin/sh", "-c", "command -v /bin/bash -lc true"]) == nil)
        #expect(operation(["command", "/bin/bash", "-lc", "true"]) == nil)
        let nested = ["/bin/sh", "-c", "/bin/sh -c '/bin/bash -lc true'"]
        #expect(ExecLoginApproval.launchers(command: nested, cwd: "/", env: [:])?.map(\.rawExecutable) ==
            ["/bin/sh", "true", "/bin/sh", "/bin/bash"])
        #expect(operation(["/bin/sh", "-c", "/bin/sh -c '/bin/echo ok'"]) == nil)
        #expect(operation(["/bin/sh", "-c", "/bin/echo ok"]) == nil)
        for prefix in ["/usr/bin/env LANG=C", "/usr/bin/env /usr/bin/env LANG=C"] {
            let envCommand = ["/bin/sh", "-lc", "\(prefix) /bin/echo ok"]
            let launchers = ExecLoginApproval.launchers(command: envCommand, cwd: "/", env: [:])
            let wrappers = prefix.split(separator: " ").filter { $0 == "/usr/bin/env" }.map(String.init)
            #expect(launchers?.map(\.rawExecutable) == ["/bin/sh"] + wrappers + ["/bin/echo"])
        }
        func launchers(_ child: String) -> [ExecCommandResolution]? {
            ExecLoginApproval.launchers(
                command: ["/usr/bin/env", "PATH=/bin", child, "-lc", "/bin/echo ok"],
                cwd: "/",
                env: ["PATH": "/usr/bin:/bin"])
        }
        #expect(launchers("sh")?.isEmpty == true)
        #expect(launchers("/bin/sh")?.last?.resolvedRealPath == "/bin/echo")
        #expect(ExecLoginApproval.launchers(
            command: ["/usr/bin/env", "PATH=/bin", "echo", "ok"], cwd: "/", env: [:]) == nil)
        #expect(ExecLoginApproval.launchers(
            command: ["/usr/bin/env", "-i", "LANG=C"], cwd: "/", env: [:]) == nil)
        #expect(ExecLoginApproval.launchers(
            command: ["/bin/sh", "-c", "command -v echo"], cwd: "/", env: [:]) == nil)
        for options in [["-v"], ["-P", "/bin"], ["-P/bin"], ["-vP/bin"]] {
            let prefix = ["/usr/bin/env"] + options
            #expect(ExecLoginApproval.launchers(command: prefix + ["/bin/echo", "ok"], cwd: "/", env: [:]) == nil)
            #expect(operation(prefix + ["/bin/sh", "-lc", "/bin/echo ok"]) != nil)
        }
        #expect(operation(["/usr/bin/env", "-v", "sh", "-lc", "/bin/echo ok"]) != nil)
        for options in [["-P"], ["-P", "/bin", "sh", "-lc", "true"], ["-vS", "sh -lc true"], ["-p", "/bin/echo"]] {
            #expect(ExecLoginApproval.launchers(command: ["/usr/bin/env"] + options, cwd: "/", env: [:])?
                .isEmpty == true)
        }
        let wrapped = ["/usr/bin/env"] + command
        #expect(operation(wrapped) == "31d7c5e0415c22aac14245e14bc63138a375ceff2bd30fcb0084b801c1da8b9b")
        #expect(operation(["/usr/bin/env"] + wrapped) ==
            "5f0cf7b4b8a3077a71a9ec77344a74fd909c471276f9df689f945e3fd31905c7")
        #expect(operation(command) != operation(command, birthtimeNs: 1_731_000_000_987_654_322))
        #expect(operation(command) != operation(command, inode: 9_007_199_254_740_992))
        #expect(operation(command) != operation(command, node: "node-2"))
        #expect(operation(command) != operation(["/bin/sh", "-lc", "/bin/echo", "ok"]))
    }

    @Test func `only complete login warnings preserve trusted line breaks`() {
        let warning = ExecLoginReview.warning
        let sanitize = ExecApprovalCommandDisplaySanitizer.sanitizeWarning
        let display = ExecLoginReview.attributedWarning(warning + "\n**Always allow**", offersAlways: true)
        let once = ExecLoginReview.attributedWarning(warning + "\nOther warning", offersAlways: false)
        #expect(String(once.characters) == warning.components(separatedBy: "\n\n")[0] + "\nOther warning")
        #expect(!ExecLoginReview.matches(String(once.characters)))
        #expect(String(display.characters) == warning + "\n**Always allow**")
        let emphasized = display.runs.filter { $0.inlinePresentationIntent == .stronglyEmphasized }
        #expect(emphasized.map { String(display[$0.range].characters) } == ["Always allow"])
        #expect(sanitize(warning) == warning)
        let incomplete = sanitize(warning + "\nMore…[truncated]")
        #expect(incomplete.contains("More…[truncated]"))
        #expect(!incomplete.contains("Always allow"))
        #expect(!ExecLoginReview.matches(incomplete))
        #expect(sanitize(warning + "\nMore\ntext") == warning + "\nMore\\u{A}text")
        #expect(!sanitize(warning + "...").contains("\n"))
        #expect(!sanitize("Ordinary\ntext").contains("\n"))
        #expect(!ExecApprovalCommandDisplaySanitizer.sanitize(warning).contains("\n"))
    }

    @Test func `local login directories distinguish invisible characters from literal escapes`() throws {
        var context = Self.makeContext(security: .allowlist, ask: .onMiss, allowlistSatisfied: false)
        context.requiresLoginReview = true
        for (raw, shown) in [
            ("/work/reports", "/work/reports"),
            ("/work/…[truncated]/reports", #"/work/\u{2026}[truncated]/reports"#),
            (#"/work/\u{2026}[truncated]"#, #"/work/\\u{2026}[truncated]"#),
            ("/work/re\tports", #"/work/re\u{9}ports"#),
            (#"/work/re\u{9}ports"#, #"/work/re\\u{9}ports"#),
        ] {
            var prompt = ExecApprovalPromptRequest(local: context, cwd: raw, sessionKey: nil, nodeId: "test")
            #expect(prompt.loginDetails?.directory == shown)
            prompt.cwd = shown
            let decoded = try JSONDecoder().decode(ExecApprovalPromptRequest.self, from: JSONEncoder().encode(prompt))
            #expect(decoded.loginDetails?.directory == shown)
            prompt.cwd = "/work/…[truncated]"
            #expect(prompt.loginDetails?.directory == nil)
        }
    }

    @Test func `login queue and prompt use the same destination and standing scope`() throws {
        let decoder = JSONDecoder()
        let warning = try #require(String(data: JSONEncoder().encode(ExecLoginReview.warning), encoding: .utf8))
        let notice = String(ExecLoginReview.warning.dropLast())
        #expect(!ExecLoginReview.matches(notice))
        #expect(!ExecLoginReview.matches(ExecLoginReview.warning + "\n…[truncated]\nMore"))
        #expect(!ExecLoginReview.matches(ExecLoginReview.warning + "..."))
        #expect(!ExecLoginReview.matches(ExecLoginReview.warning + "\nMore…[truncated]"))
        #expect(ExecLoginReview.matches(ExecLoginReview.warning + "\nMore"))
        for node in ["node-lab-east", "node-lab-west", ""] {
            let request = """
            {"command":"echo shown","cwd":"/work/dev","host":"node","nodeId":"\(node)","warningText":\(warning),
             "scope":{"kind":"standing-grant","command":"hidden","automation":"Nightly report","expiresInDays":7},
             "allowedDecisions":["allow-once","allow-always","deny"]}
            """
            let prompt = try decoder.decode(ExecApprovalPromptRequest.self, from: Data(request.utf8))
            let envelope = """
            {"id":"request","createdAtMs":1,"expiresAtMs":2,"request":\(request)}
            """
            let item = try decoder.decode(ExecApprovalQueueItem.self, from: Data(envelope.utf8))
            let summary = try #require(item.loginDetails?.summary(offersAlways: false))
            #expect(prompt.loginDetails?.summary(offersAlways: false) == summary)
            #expect(!summary.contains("Always allow"))
            #expect(prompt.loginDetails?.summary(offersAlways: !node.isEmpty).contains("Always allow") == !node.isEmpty)
            #expect(!summary.contains("hidden"))
            if !node.isEmpty {
                #expect(summary.contains(node))
                #expect(summary.contains("Nightly report"))
                #expect(summary.contains("7"))
            }
            let choices = ExecApprovalsPromptPresenter.allowedPromptDecisions(prompt)
            #expect(choices == (node.isEmpty ? [.deny] : [.allowOnce, .allowAlways, .deny]))
            #expect(item.allowedDecisions == (node.isEmpty ? [.deny] : [.allowOnce, .deny]))
        }
    }

    @Test(arguments: [
        "direct",
        "nested",
        "inline",
        "nested-inline",
        "nested-dispatch",
        "nested-python",
        "local-python",
        "alias",
    ])
    func `login approval binds the reviewed script on fresh requests`(mode: String) throws {
        let dir = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appendingPathComponent("report.sh")
        let shell = dir.appendingPathComponent(mode == "alias" ? "runner" : "bash")
        if mode == "alias" {
            try FileManager.default.createSymbolicLink(atPath: shell.path, withDestinationPath: "/bin/bash")
        }
        if mode.contains("inline") || mode == "nested-dispatch" {
            try FileManager.default.copyItem(atPath: "/bin/bash", toPath: shell.path)
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: shell.path)
        }
        let command = switch mode {
        case "alias": [shell.path, "-l", file.path]
        case "local-python": ["/bin/sh", "-lc", "/usr/bin/python3 -u report.sh"]
        case "nested-python": ["/bin/sh", "-c", "/bin/bash -lc '/usr/bin/python3 -u report.sh'"]
        case "nested": ["/bin/sh", "-c", "/bin/bash -l -- '\(file.path)'"]
        case "inline": ["/bin/sh", "-lc", "'\(shell.path)' -e '\(file.path)'"]
        case "nested-inline": ["/bin/sh", "-c", "/bin/bash -lc '\(shell.path) \(file.path)'"]
        case "nested-dispatch": ["/bin/sh", "-c", "/bin/bash -lc 'command \(shell.path) \(file.path)'"]
        default: ["/bin/bash", "-l", file.path]
        }
        let launchers = try #require(ExecLoginApproval.launchers(command: command, cwd: "/", env: [:]))
        func operation(scripts: [ExecHostLoginScript]? = nil) -> ExecLoginApproval.Operation? {
            ExecLoginApproval.operation(
                command: command,
                launchers: launchers,
                directory: ExecCommandResolution.captureApprovalCwdSnapshot(dir.path),
                env: nil,
                agentId: "main",
                nodeId: "node-1",
                loginScripts: mode == "nested-python" ? [ExecHostLoginScript(position: 2, launcher: 1, argument: 2)] :
                    scripts)
        }
        #expect(operation() == nil)
        try Data("echo first".utf8).write(to: file)
        let reviewed = try #require(operation())
        #expect(operation() == reviewed)
        if mode == "nested-inline" {
            #expect(operation(scripts: [ExecHostLoginScript(position: 2, launcher: 1, argument: 1)]) == reviewed)
        }
        try Data("echo second".utf8).write(to: file)
        #expect(operation() != reviewed)
        if mode.contains("inline") || mode == "nested-dispatch" {
            try Data("echo first".utf8).write(to: file)
            #expect(operation() == reviewed)
            try Data("echo replacement".utf8).write(to: shell)
            #expect(operation() != reviewed)
        }
    }

    @Test func `local login approval checks each script in the reviewed directory`() throws {
        let dir = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: dir) }
        func operation(
            _ payload: String,
            scripts: [ExecHostLoginScript]? = nil,
            terminal: Bool = false,
            prefix: [String] = []) -> ExecLoginApproval.Operation?
        {
            let command = prefix + ["/bin/sh", "-lc", payload]
            guard let chain = ExecLoginApproval.launchers(command: command, cwd: dir.path, env: [:]) else { return nil }
            return ExecLoginApproval.operation(
                command: command,
                launchers: chain,
                directory: ExecCommandResolution.captureApprovalCwdSnapshot(dir.path),
                env: nil,
                agentId: "main",
                nodeId: "node-1",
                loginScripts: scripts,
                inputIsTerminal: terminal)
        }
        let files = ["first.sh", "second.sh"].map { dir.appendingPathComponent($0) }
        let original = Data("echo original".utf8)
        for file in files {
            try original.write(to: file)
        }
        #expect(operation(#"echo "$0""#) != nil)
        try FileManager.default.createSymbolicLink(
            atPath: dir.appendingPathComponent("bash").path,
            withDestinationPath: "/usr/bin/python3")
        #expect(operation("./bash -W first.sh second.sh") == nil)
        #expect(operation("PATH=./bin sh first.sh") == nil)
        #expect(operation(#""MODE=weekly" /bin/sh first.sh"#) == nil)
        #expect(operation(#"/bin/sh "fi\rst.sh""#) == nil)
        #expect(operation("/usr/bin/env PATH=./bin:/bin echo ok") == nil)
        #expect(operation("/usr/bin/env PATH=./bin:/bin /bin/echo ok") != nil)
        #expect(operation("/usr/bin/env PATH=./bin /bin/sh -c daily-report") == nil)
        #expect(operation("/usr/bin/env PATH=./bin /bin/sh -c '/bin/echo ok'") != nil)
        #expect(operation("/usr/bin/env -S '/bin/sh first.sh' /bin/echo") == nil)
        #expect(operation("/usr/bin/env -S'/bin/sh first.sh' /bin/echo") == nil)
        #expect(operation("/usr/bin/env --split-string='/bin/sh first.sh' /bin/echo") == nil)
        #expect(operation("if true; then . first.sh; fi") == nil)
        #expect(operation("while true; do . first.sh; done") == nil)
        #expect(operation("/bin/echo if then . first.sh") != nil)
        #expect(operation("source first.sh") == nil)
        #expect(operation("command . first.sh") == nil)
        let chain = "/bin/sh first.sh && /bin/sh second.sh"
        let reviewed = try #require(operation(chain))
        for file in files {
            try Data("echo edited".utf8).write(to: file)
            #expect(operation(chain) != reviewed)
            try original.write(to: file)
            #expect(operation(chain) == reviewed)
        }
        let sub = dir.appendingPathComponent("sub", isDirectory: true)
        try FileManager.default.createDirectory(at: sub, withIntermediateDirectories: false)
        try Data("echo other".utf8).write(to: sub.appendingPathComponent("first.sh"))
        let move = ["/usr/bin/env", "-C", "sub"]
        #expect(operation("/bin/sh ./first.sh", prefix: move) == nil)
        #expect(operation("/bin/sh \(files[0].path)", prefix: move) != nil)
        for option in ["-C sub", "-Csub", "--chdir=sub", "-vCsub", "-P /bin -C sub"] {
            #expect(operation("/usr/bin/env \(option) /bin/sh ./first.sh") == nil)
        }
        #expect(operation("/usr/bin/env -C sub /bin/sh -c '/bin/sh first.sh'") == nil)
        #expect(operation("/usr/bin/env -C sub /bin/sh \(files[0].path)") != nil)
        #expect(operation("/usr/bin/env PATH=/bin /bin/sh first.sh") != nil)
        #expect(operation("/usr/bin/env -u -C /bin/sh first.sh") != nil)
        #expect(operation("/usr/bin/env -C sub /bin/echo ok && /bin/sh first.sh") != nil)
        #expect(operation("/bin/sh first.sh && cd sub && /bin/sh second.sh") == nil)
        #expect(operation("cd sub && /bin/echo ok") != nil)
        for name in ["report", "env", "php", "gdb", "lldb", "irb"] {
            try FileManager.default.copyItem(atPath: "/bin/echo", toPath: dir.appendingPathComponent(name).path)
        }
        for payload in [
            "./irb", "./irb -f", "/bin/bash --login", "/bin/bash -ls data",
            "./lldb -x", "./lldb -s first.sh", "./lldb -b", "./gdb -q -x first.sh",
        ] {
            let console = try #require(operation(payload, terminal: true))
            #expect(console.marker == nil)
            #expect(operation(payload)?.marker != nil)
            #expect(operation(payload) != console)
            var context = Self.makeContext(security: .allowlist, ask: .onMiss, allowlistSatisfied: false)
            context.loginOperation = console
            guard case let .deny(error) = ExecHostRequestEvaluator.evaluate(
                context: context, approvalDecision: .allowAlways)
            else {
                Issue.record("unexpected permanent approval for an interactive console")
                return
            }
            #expect(error.reason == "allow-always-disabled")
        }
        for payload in ["/bin/bash --login --version", "./lldb --version", "./gdb --help", "/bin/bash -lc true"] {
            #expect(operation(payload, terminal: true)?.marker != nil)
        }
        for payload in [
            "exec -a worker /bin/sh first.sh", "./irb first.sh", "./irb -f first.sh",
            "/bin/bash -l first.sh", "./lldb -b -s first.sh", "./gdb --batch -x first.sh",
        ] {
            let before = try #require(operation(payload))
            #expect(operation(payload, terminal: true) == before)
            try Data("echo changed".utf8).write(to: files[0])
            #expect(operation(payload) != before)
            try original.write(to: files[0])
            #expect(operation(payload) == before)
        }
        #expect(operation("cd sub && ./report") == nil)
        #expect(operation("cd sub && /bin/sh -c './report'") == nil)
        #expect(operation("cd sub && /bin/sh -c '/bin/sh first.sh'") == nil)
        let nonBatch = try #require(operation("./lldb -s first.sh", terminal: true))
        try Data("echo other".utf8).write(to: files[0])
        #expect(operation("./lldb -s first.sh", terminal: true) != nonBatch)
        try original.write(to: files[0])
        #expect(operation("./gdb -x first.sh -iex 'cd sub'") == nil)
        #expect(operation("./gdb -x first.sh -ex 'echo done'") != nil)
        #expect(operation("./php --file=first.sh --define precision=7") == nil)
        #expect(operation("cd sub && ./env /bin/echo ok") == nil)
        #expect(operation("cd sub && /usr/bin/env ./report") == nil)
        for (payload, argument) in [
            ("MODE=weekly /bin/sh first.sh", 1),
            ("/bin/sh -c '/bin/sh first.sh'", 1),
            ("./lldb -b -s first.sh", 3),
            ("./gdb --batch --command=first.sh", 2),
            ("./php --file=first.sh -- --define", 1),
            ("./php -ffirst.sh", 1),
        ] {
            let local = try #require(operation(payload))
            let scripts = [ExecHostLoginScript(position: 1, launcher: 1, argument: argument)]
            let paired = try #require(operation(payload, scripts: scripts))
            try Data("echo edited".utf8).write(to: files[0])
            #expect(operation(payload) != local)
            #expect(operation(payload, scripts: scripts) != paired)
            try original.write(to: files[0])
            #expect(operation(payload, scripts: scripts) == paired)
        }
    }

    @Test func `login scripts named like options stay selected after a shell terminator`() throws {
        let dir = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: dir) }
        let flags = ExecShellWrapperParser.posixInlineFlags
        #expect(ExecInlineCommandParser.posixLoginStartup(["sh", "-", "-c", "-i"], flags: flags).scriptIndex == 2)
        #expect(ExecInlineCommandParser.posixLoginStartup(["sh", "-"], flags: flags).scriptIndex == nil)
        #expect(ExecInlineCommandParser.extractInlineCommand(
            ["bash", "-o", "nounset", "-c", "echo ok", "-"], flags: flags, allowCombinedC: true) == "echo ok")
        let data = dir.appendingPathComponent("report")
        for command in [
            ["/bin/bash", "-l", "-", "-x", "report"],
            ["/bin/bash", "-l", " -x", "report"],
            ["/bin/sh", "-c", "/bin/bash -lc '/bin/sh - -x report'"],
            ["/bin/sh", "-c", "/bin/bash -lc '/bin/sh -- -x report'"],
        ] {
            let script = dir.appendingPathComponent(command.contains(" -x") ? " -x" : "-x")
            let launchers = try #require(ExecLoginApproval.launchers(command: command, cwd: dir.path, env: [:]))
            func operation() -> ExecLoginApproval.Operation? {
                ExecLoginApproval.operation(
                    command: command,
                    launchers: launchers,
                    directory: ExecCommandResolution.captureApprovalCwdSnapshot(dir.path),
                    env: nil,
                    agentId: "main",
                    nodeId: "node-1")
            }
            try Data("echo first".utf8).write(to: script)
            try Data("one".utf8).write(to: data)
            let reviewed = try #require(operation())
            try Data("two".utf8).write(to: data)
            #expect(operation() == reviewed)
            try Data("one".utf8).write(to: data)
            try Data("echo second".utf8).write(to: script)
            #expect(operation() != reviewed)
            try Data("echo first".utf8).write(to: script)
            #expect(operation() == reviewed)
        }
    }

    @Test func `cancelled login reviews do not issue a script identity`() async throws {
        let file = temporaryDirectoryForTests().appendingPathComponent(UUID().uuidString)
        try Data("echo report".utf8).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let command = ["/bin/bash", "-l", file.path]
        let directory = try #require(ExecCommandResolution.captureApprovalCwdSnapshot("/"))
        let launchers = try #require(ExecLoginApproval.launchers(command: command, cwd: "/", env: [:]))
        let cancelled = await Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return ExecLoginApproval.operation(
                command: command,
                launchers: launchers,
                directory: directory,
                env: nil,
                agentId: "main",
                nodeId: "node-1")
        }.value
        #expect(cancelled == nil)
    }

    @Test func `wrapper selectors must bind to the pinned invocation`() throws {
        let pinned = ["/usr/bin/nice", "-n", "1", "/usr/bin/printf", "ok"]
        let request = ExecHostRequest(command: pinned, requestedExecutables: [0: "nice"])
        let validated = try ExecHostRequestEvaluator.validateRequest(request).get()
        let entries = [ExecAllowlistEntry(pattern: "nice"), ExecAllowlistEntry(pattern: pinned[3])]
        func resolve(_ command: [String], path: String) -> [ExecCommandResolution] {
            ExecCommandResolution.resolveForAllowlist(
                command: command, rawCommand: nil, cwd: nil, env: ["PATH": path])
        }
        let positions = resolve(validated.approvalCommand, path: "/usr/bin")
        #expect(validated.matchesExecution(positions))
        #expect(ExecAllowlistMatcher.matchAll(entries: entries, resolutions: positions).count == 2)
        #expect(ExecAllowlistMatcher.matchAll(entries: entries, resolutions: resolve(pinned, path: "/usr/bin")).isEmpty)

        let files = FileManager.default
        let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString).resolvingSymlinksInPath()
        try files.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? files.removeItem(at: root) }
        try files.createSymbolicLink(atPath: root.appendingPathComponent("nice").path, withDestinationPath: pinned[0])
        #expect(!validated.matchesExecution(resolve(validated.approvalCommand, path: root.path)))
        let changed = ExecHostRequest(command: pinned, requestedExecutables: [0: "nice", 4: "other"])
        let altered = try ExecHostRequestEvaluator.validateRequest(changed).get()
        #expect(!altered.matchesExecution(resolve(altered.approvalCommand, path: "/usr/bin")))
    }

    @Test func `sandbox profile changes stop an approved launch`() async throws {
        let files = FileManager.default
        let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString).resolvingSymlinksInPath()
        try files.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? files.removeItem(at: root) }
        let file = root.appendingPathComponent("job.sb")
        let marker = root.appendingPathComponent("started")
        try "(version 1)(deny default)".write(to: file, atomically: true, encoding: .utf8)
        let command = ["/usr/bin/sandbox-exec", "-f", "job.sb", "/usr/bin/touch", marker.path]
        let cwd = try #require(ExecCommandResolution.captureApprovalCwdSnapshot(root.path))
        let positions = ExecCommandResolution.resolveForAllowlist(
            command: command, rawCommand: nil, cwd: cwd.path, env: nil)
        let snapshots = ExecCommandResolution.captureApprovalExecutables(positions)
        let wrapper = "/usr/bin/env -C other /usr/bin/sandbox-exec -f"
        for path in ["job.sb", file.path] {
            let payload = ["/bin/sh", "-lc", "\(wrapper) \(path) /bin/echo ok"]
            let selection = try #require(ExecLoginApproval.launchers(command: payload, cwd: cwd.path, env: [:]))
            let approval = ExecLoginApproval.operation(
                command: payload, launchers: selection, directory: cwd, env: nil, agentId: "main", nodeId: "node-1")
            #expect((approval != nil) == (path == file.path))
        }
        let login = ["/bin/bash", "-lc", "/usr/bin/nice /usr/bin/sandbox-exec -f job.sb /bin/echo ok"]
        func operation() throws -> ExecLoginApproval.Operation {
            let chain = try #require(ExecLoginApproval.launchers(command: login, cwd: cwd.path, env: [:]))
            #expect(chain.map(\.rawExecutable) == ["/bin/bash", "/usr/bin/nice", "/usr/bin/sandbox-exec", "/bin/echo"])
            return try #require(ExecLoginApproval.operation(
                command: login, launchers: chain, directory: cwd, env: nil, agentId: "main", nodeId: "node-1"))
        }
        let reviewed = try operation()
        #expect(try operation() == reviewed)
        try "(version 1)(allow default)".write(to: file, atomically: false, encoding: .utf8)
        let result = await ExecHostExecutor.runApprovedCommand(
            authorization: .currentPolicy(evaluatedSecurity: .full, evaluatedAsk: .off, basis: nil),
            command: command,
            cwd: cwd,
            env: [:],
            timeout: 2,
            executableSnapshots: snapshots,
            profiles: positions.compactMap(\.sandboxProfile))
        #expect(try operation() != reviewed)
        #expect(result.preflightError?.contains("sandbox profile changed") == true)
        #expect(!files.fileExists(atPath: marker.path))
    }

    @Test(arguments: ["unchanged", "retarget", "edit", "replace"])
    func `retained launcher preflight`(change: String) async throws {
        let files = FileManager.default
        let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString).resolvingSymlinksInPath()
        defer { try? files.removeItem(at: root) }
        let outer = root.appendingPathComponent("env")
        let inner = root.appendingPathComponent("bin/env")
        let marker = root.appendingPathComponent("started")
        try files.createDirectory(at: inner.deletingLastPathComponent(), withIntermediateDirectories: true)
        try files.createSymbolicLink(atPath: inner.path, withDestinationPath: "/usr/bin/env")
        let script = "#!/bin/sh\n/usr/bin/touch started\nexec \"$@\"\n"
        try script.write(to: outer, atomically: true, encoding: .utf8)
        try files.setAttributes([.posixPermissions: 0o700], ofItemAtPath: outer.path)
        let command = [outer.path, "--", inner.path, "--", "/usr/bin/true"]
        let env = ["PATH": "/usr/bin:/bin"]
        let cwd = try #require(ExecCommandResolution.captureApprovalCwdSnapshot(root.path))
        let resolutions = ExecCommandResolution.resolveForAllowlist(
            command: command, rawCommand: nil, cwd: cwd.path, env: env)
        let selected = try #require(ExecCommandResolution.bindForAllowlistExecution(
            command: command, rawCommand: nil, resolutions: resolutions))
        let snapshots = ExecCommandResolution.captureApprovalExecutables(resolutions)
        if change == "retarget" {
            try files.removeItem(at: inner)
            try files.createSymbolicLink(atPath: inner.path, withDestinationPath: "/usr/bin/true")
        } else if change == "edit" {
            let handle = try FileHandle(forWritingTo: outer)
            try handle.seekToEnd()
            try handle.write(contentsOf: Data("exit 1\n".utf8))
            try handle.close()
        } else if change == "replace" {
            try script.write(to: outer, atomically: true, encoding: .utf8)
            try files.setAttributes([.posixPermissions: 0o700], ofItemAtPath: outer.path)
        }
        let result = await ExecHostExecutor.runApprovedCommand(
            authorization: .currentPolicy(evaluatedSecurity: .full, evaluatedAsk: .off, basis: nil),
            command: selected,
            cwd: cwd,
            env: env,
            timeout: 2,
            executableSnapshots: snapshots)
        #expect(files.fileExists(atPath: marker.path) == (change == "unchanged"))
        if change == "unchanged" {
            #expect(result.preflightError == nil)
        } else {
            #expect(result.preflightError?.contains("approved executable changed") == true)
        }
    }

    @Test(arguments: [
        (ExecSecurity.full, ExecAsk.always, false),
        (.allowlist, .always, true),
        (.allowlist, .always, false),
        (.allowlist, .onMiss, false),
    ])
    func `reviewed system env preserves protected children`(
        security: ExecSecurity,
        ask: ExecAsk,
        saved: Bool) throws
    {
        let child = "/usr/sbin/sysctl"
        let command = ["/usr/bin/env", child, "-n", "kern.ostype"]
        let positions = ExecCommandResolution.resolveForAllowlist(
            command: command, rawCommand: nil, cwd: "/", env: nil)
        let matches = ExecAllowlistMatcher.matchAll(
            entries: saved ? [ExecAllowlistEntry(pattern: child)] : [],
            resolutions: positions)
        let bound = try #require(ExecCommandResolution.bindForAllowlistExecution(
            command: command, rawCommand: nil, resolutions: positions))
        let context = Self.makeContext(
            security: security,
            ask: ask,
            askFallback: security,
            allowlistSatisfied: matches.count == positions.count,
            boundCommand: bound,
            resolutions: positions)
        let local = ExecHostRequestEvaluator.evaluate(context: context, approvalDecision: nil)
        let forwarded = ExecHostRequestEvaluator.evaluate(context: context, approvalDecision: .allowOnce)
        let fallback = ExecHostRequestEvaluator.evaluate(
            context: context, approvalDecision: nil, approvalSource: .askFallback)
        guard case let .requiresPrompt(promptCheck) = local,
              case let .allow(forwardedCheck) = forwarded
        else {
            Issue.record("Expected a local prompt and a forwarded one-time approval")
            return
        }
        var checks = [promptCheck, forwardedCheck]
        if security == .allowlist, !saved {
            guard case let .deny(error) = fallback else {
                Issue.record("A timeout cannot approve a missing child")
                return
            }
            #expect(error.reason == "allowlist-miss")
        } else if case let .allow(check) = fallback {
            checks.append(check)
        } else {
            Issue.record("Expected a permitted timeout fallback")
        }
        for check in checks {
            #expect(check == .protectedEnv)
            let snapshots = ExecCommandResolution.captureApprovalExecutables(positions, check: check)
            #expect(snapshots.map(\.path) == ["/usr/bin/env", child])
        }
    }

    @Test func `host policy rejects permanent approvals but permits one-time execution`() {
        let context = Self.makeContext(
            security: .allowlist,
            ask: .onMiss,
            allowAlways: false,
            allowlistSatisfied: false,
            boundCommand: ["/usr/bin/echo", "hi"],
            allowAlwaysPatterns: [ExecAllowAlwaysPattern(pattern: "/usr/bin/echo")])
        #expect(!context.canPersistAllowAlways)
        switch ExecHostRequestEvaluator.evaluate(context: context, approvalDecision: .allowAlways) {
        case let .deny(error):
            #expect(error.reason == "allow-always-disabled")
        default:
            Issue.record("expected disabled permanent approval to be rejected")
        }
        switch ExecHostRequestEvaluator.evaluate(context: context, approvalDecision: .allowOnce) {
        case .allow:
            break
        default:
            Issue.record("expected one-time approval to remain available")
        }
    }

    @Test func `validate request rejects empty command`() {
        let request = ExecHostRequest(
            command: [],
            rawCommand: nil,
            cwd: nil,
            env: nil,
            timeoutMs: nil,
            needsScreenRecording: nil,
            agentId: nil,
            sessionKey: nil,
            approvalDecision: nil)
        switch ExecHostRequestEvaluator.validateRequest(request) {
        case .success:
            Issue.record("expected invalid request")
        case let .failure(error):
            #expect(error.code == "INVALID_REQUEST")
            #expect(error.message == "command required")
        }
    }

    @Test func `validate request rejects a blank executable`() {
        let request = ExecHostRequest(
            command: [" \t\n", "operand"],
            rawCommand: nil,
            cwd: nil,
            env: nil,
            timeoutMs: nil,
            needsScreenRecording: nil,
            agentId: nil,
            sessionKey: nil,
            approvalDecision: nil)

        switch ExecHostRequestEvaluator.validateRequest(request) {
        case .success:
            Issue.record("expected invalid request")
        case let .failure(error):
            #expect(error.code == "INVALID_REQUEST")
            #expect(error.message == "command required")
        }
    }

    @Test func `validate request preserves argv exactly`() {
        let command = ["/usr/bin/printf", "<%s>|<%s>", "  padded  ", "-n"]
        let request = ExecHostRequest(
            command: command,
            rawCommand: nil,
            cwd: nil,
            env: nil,
            timeoutMs: nil,
            needsScreenRecording: nil,
            agentId: nil,
            sessionKey: nil,
            approvalDecision: nil)

        switch ExecHostRequestEvaluator.validateRequest(request) {
        case let .success(validated):
            #expect(validated.command == command)
        case let .failure(error):
            Issue.record("unexpected invalid request: \(error.message)")
        }
    }

    @Test func `validate request separates canonical wrapper display from allowlist payload`() {
        let command = ["/bin/sh", "-lc", "/usr/bin/printf ok"]
        let request = ExecHostRequest(
            command: command,
            rawCommand: "/usr/bin/printf ok",
            cwd: nil,
            env: nil,
            timeoutMs: nil,
            needsScreenRecording: nil,
            agentId: nil,
            sessionKey: nil,
            approvalDecision: nil)

        switch ExecHostRequestEvaluator.validateRequest(request) {
        case let .success(validated):
            #expect(validated.command == command)
            #expect(validated.displayCommand == ExecCommandFormatter.displayString(for: command))
            #expect(validated.evaluationRawCommand == "/usr/bin/printf ok")
            #expect(validated.displayCommand != validated.evaluationRawCommand)
        case let .failure(error):
            Issue.record("unexpected invalid request: \(error.message)")
        }
    }

    @Test func `validate request rejects a padded executable without normalizing it`() {
        let request = ExecHostRequest(
            command: [" /usr/bin/touch ", "/tmp/must-not-run"],
            rawCommand: nil,
            cwd: nil,
            env: nil,
            timeoutMs: nil,
            needsScreenRecording: nil,
            agentId: nil,
            sessionKey: nil,
            approvalDecision: nil)

        switch ExecHostRequestEvaluator.validateRequest(request) {
        case .success:
            Issue.record("expected invalid request")
        case let .failure(error):
            #expect(error.code == "INVALID_REQUEST")
            #expect(error.message == "executable has surrounding whitespace")
        }
    }

    @Test func `validate request preserves source only timeout fallback`() {
        let request = ExecHostRequest(
            command: ["/usr/bin/printf", "ok"],
            rawCommand: nil,
            cwd: nil,
            env: nil,
            timeoutMs: nil,
            needsScreenRecording: nil,
            agentId: nil,
            sessionKey: nil,
            approvalDecision: nil,
            approvalSource: "ask-fallback")

        switch ExecHostRequestEvaluator.validateRequest(request) {
        case let .success(validated):
            #expect(validated.approvalSource == .askFallback)
        case let .failure(error):
            Issue.record("unexpected invalid request: \(error.message)")
        }
    }

    @Test func `validate request rejects fallback mixed with explicit approval`() {
        let request = ExecHostRequest(
            command: ["/usr/bin/printf", "ok"],
            rawCommand: nil,
            cwd: nil,
            env: nil,
            timeoutMs: nil,
            needsScreenRecording: nil,
            agentId: nil,
            sessionKey: nil,
            approvalDecision: .allowOnce,
            approvalSource: "ask-fallback")

        switch ExecHostRequestEvaluator.validateRequest(request) {
        case .success:
            Issue.record("expected invalid request")
        case let .failure(error):
            #expect(error.message == "approvalSource cannot be combined with explicit approval")
        }
    }

    @Test func `validate request preserves marker only auto review authority`() {
        let request = ExecHostRequest(
            command: ["/usr/bin/printf", "ok"],
            rawCommand: nil,
            cwd: nil,
            env: nil,
            timeoutMs: nil,
            needsScreenRecording: nil,
            agentId: nil,
            sessionKey: nil,
            approvalDecision: nil,
            approvalSource: "auto-review",
            policySnapshot: Self.portablePolicySnapshot)

        switch ExecHostRequestEvaluator.validateRequest(request) {
        case let .success(validated):
            #expect(validated.approvalSource == .autoReview)
            #expect(validated.delayedPolicySnapshot == ExecApprovalPolicySnapshot(
                portable: Self.portablePolicySnapshot))
        case let .failure(error):
            Issue.record("unexpected invalid request: \(error.message)")
        }
    }

    @Test func `validate request requires snapshots only for forwarded delayed authority`() {
        let delayedRequests = [
            ExecHostRequest(
                command: ["/usr/bin/printf", "ok"],
                rawCommand: nil,
                cwd: nil,
                env: nil,
                timeoutMs: nil,
                needsScreenRecording: nil,
                agentId: nil,
                sessionKey: nil,
                approvalDecision: .allowOnce),
            ExecHostRequest(
                command: ["/usr/bin/printf", "ok"],
                rawCommand: nil,
                cwd: nil,
                env: nil,
                timeoutMs: nil,
                needsScreenRecording: nil,
                agentId: nil,
                sessionKey: nil,
                approvalDecision: .allowAlways),
            ExecHostRequest(
                command: ["/usr/bin/printf", "ok"],
                rawCommand: nil,
                cwd: nil,
                env: nil,
                timeoutMs: nil,
                needsScreenRecording: nil,
                agentId: nil,
                sessionKey: nil,
                approvalDecision: nil,
                approvalSource: "auto-review"),
        ]
        for request in delayedRequests {
            switch ExecHostRequestEvaluator.validateRequest(request) {
            case .success:
                Issue.record("expected delayed approval without snapshot to fail")
            case let .failure(error):
                #expect(error.code == "INVALID_REQUEST")
                #expect(error.message == "delayed approval requires a prepared policy snapshot")
                #expect(error.reason == "invalid")
            }
        }

        let nonDelayedRequests = [
            ExecHostRequest(
                command: ["/usr/bin/printf", "ok"],
                rawCommand: nil,
                cwd: nil,
                env: nil,
                timeoutMs: nil,
                needsScreenRecording: nil,
                agentId: nil,
                sessionKey: nil,
                approvalDecision: nil,
                policySnapshot: Self.portablePolicySnapshot),
            ExecHostRequest(
                command: ["/usr/bin/printf", "ok"],
                rawCommand: nil,
                cwd: nil,
                env: nil,
                timeoutMs: nil,
                needsScreenRecording: nil,
                agentId: nil,
                sessionKey: nil,
                approvalDecision: nil,
                approvalSource: "ask-fallback"),
            ExecHostRequest(
                command: ["/usr/bin/printf", "ok"],
                rawCommand: nil,
                cwd: nil,
                env: nil,
                timeoutMs: nil,
                needsScreenRecording: nil,
                agentId: nil,
                sessionKey: nil,
                approvalDecision: .deny),
        ]
        for request in nonDelayedRequests {
            switch ExecHostRequestEvaluator.validateRequest(request) {
            case let .success(validated):
                #expect(validated.delayedPolicySnapshot == nil)
            case let .failure(error):
                Issue.record("unexpected invalid request: \(error.message)")
            }
        }
    }

    @Test func `validate request rejects auto review mixed with explicit approval`() {
        let request = ExecHostRequest(
            command: ["/usr/bin/printf", "ok"],
            rawCommand: nil,
            cwd: nil,
            env: nil,
            timeoutMs: nil,
            needsScreenRecording: nil,
            agentId: nil,
            sessionKey: nil,
            approvalDecision: .allowOnce,
            approvalSource: "auto-review")

        switch ExecHostRequestEvaluator.validateRequest(request) {
        case .success:
            Issue.record("expected invalid request")
        case let .failure(error):
            #expect(error.message == "approvalSource cannot be combined with explicit approval")
        }
    }

    @Test func `evaluate requires prompt on allowlist miss without decision`() {
        let context = Self.makeContext(security: .allowlist, ask: .onMiss, allowlistSatisfied: false)
        let decision = ExecHostRequestEvaluator.evaluate(context: context, approvalDecision: nil)
        switch decision {
        case .requiresPrompt:
            break
        case .allow:
            Issue.record("expected prompt requirement")
        case let .deny(error):
            Issue.record("unexpected deny: \(error.message)")
        }
    }

    @Test func `evaluate allows allow once decision on allowlist miss`() {
        let context = Self.makeContext(security: .allowlist, ask: .onMiss, allowlistSatisfied: false)
        let decision = ExecHostRequestEvaluator.evaluate(context: context, approvalDecision: .allowOnce)
        switch decision {
        case .allow:
            break
        case .requiresPrompt:
            Issue.record("expected allow decision")
        case let .deny(error):
            Issue.record("unexpected deny: \(error.message)")
        }
    }

    @Test func `evaluate denies on explicit deny decision`() {
        let context = Self.makeContext(security: .full, ask: .off, allowlistSatisfied: true)
        let decision = ExecHostRequestEvaluator.evaluate(context: context, approvalDecision: .deny)
        switch decision {
        case let .deny(error):
            #expect(error.reason == "user-denied")
        case .requiresPrompt:
            Issue.record("expected deny decision")
        case .allow:
            Issue.record("expected deny decision")
        }
    }

    @Test func `timeout fallback applies full policy without prompting`() {
        let context = Self.makeContext(
            security: .full,
            ask: .always,
            askFallback: .full,
            allowlistSatisfied: false)
        let decision = ExecHostRequestEvaluator.evaluate(
            context: context,
            approvalDecision: nil,
            approvalSource: .askFallback)
        switch decision {
        case .allow:
            break
        case .requiresPrompt:
            Issue.record("fallback must not open another prompt")
        case let .deny(error):
            Issue.record("unexpected deny: \(error.message)")
        }
    }

    @Test func `auto review is one shot authority for an allowlist miss`() {
        let context = Self.makeContext(
            security: .allowlist,
            ask: .onMiss,
            allowlistSatisfied: false)
        let decision = ExecHostRequestEvaluator.evaluate(
            context: context,
            approvalDecision: nil,
            approvalSource: .autoReview)

        switch decision {
        case .allow:
            break
        case .requiresPrompt:
            Issue.record("auto review should not prompt")
        case let .deny(error):
            Issue.record("unexpected deny: \(error.message)")
        }
    }

    @Test func `auto review cannot bypass ask always`() {
        let context = Self.makeContext(
            security: .full,
            ask: .always,
            allowlistSatisfied: false)
        let decision = ExecHostRequestEvaluator.evaluate(
            context: context,
            approvalDecision: nil,
            approvalSource: .autoReview)

        switch decision {
        case let .deny(error):
            #expect(error.reason == "ask=always")
        case .allow, .requiresPrompt:
            Issue.record("auto review must not bypass ask=always")
        }
    }

    @Test func `execution commit builder covers current explicit and fallback sources`() {
        let currentContext = Self.makeContext(
            security: .full,
            ask: .off,
            allowlistSatisfied: false)
        let forwardedSnapshot = ExecApprovalPolicySnapshot(
            security: .allowlist,
            ask: .always,
            askFallback: .allowlist,
            autoAllowSkills: true,
            allowlist: [ExecAllowlistEntry(pattern: "/usr/bin/printf")])
        #expect(forwardedSnapshot != currentContext.policySnapshot)
        let current = ExecApprovalExecutionCommit.build(
            context: currentContext,
            effectiveSecurity: .full,
            approvalSource: nil,
            explicitlyApproved: false,
            persistAllowlist: false,
            delayedPolicySnapshot: forwardedSnapshot)
        if case let .currentPolicy(security, ask, basis) = current.authorization {
            #expect(security == .full)
            #expect(ask == .off)
            #expect(basis == nil)
        } else {
            Issue.record("expected current-policy authorization")
        }

        let explicit = ExecApprovalExecutionCommit.build(
            context: currentContext,
            effectiveSecurity: .full,
            approvalSource: nil,
            explicitlyApproved: true,
            persistAllowlist: false,
            delayedPolicySnapshot: forwardedSnapshot)
        if case let .explicitOnce(security, policySnapshot) = explicit.authorization {
            #expect(security == .full)
            #expect(policySnapshot == forwardedSnapshot)
        } else {
            Issue.record("expected explicit authorization")
        }

        let fallbackContext = Self.makeContext(
            security: .full,
            ask: .always,
            askFallback: .full,
            allowlistSatisfied: false)
        let fallback = ExecApprovalExecutionCommit.build(
            context: fallbackContext,
            effectiveSecurity: .full,
            approvalSource: .askFallback,
            explicitlyApproved: false,
            persistAllowlist: false,
            delayedPolicySnapshot: forwardedSnapshot)
        if case let .askFallback(security, basis) = fallback.authorization {
            #expect(security == .full)
            #expect(basis == nil)
        } else {
            Issue.record("expected fallback authorization")
        }

        let autoReviewContext = Self.makeContext(
            security: .allowlist,
            ask: .onMiss,
            allowlistSatisfied: false)
        let autoReview = ExecApprovalExecutionCommit.build(
            context: autoReviewContext,
            effectiveSecurity: .allowlist,
            approvalSource: .autoReview,
            explicitlyApproved: true,
            persistAllowlist: false,
            delayedPolicySnapshot: forwardedSnapshot)
        if case let .autoReview(security, policySnapshot) = autoReview.authorization {
            #expect(security == .allowlist)
            #expect(policySnapshot == forwardedSnapshot)
        } else {
            Issue.record("expected auto-review authorization")
        }

        let command = ["/usr/bin/nice", "-n", "1", "/usr/bin/printf", "ok"]
        let durableContext = Self.makeContext(
            security: .allowlist,
            ask: .onMiss,
            allowlistSatisfied: false,
            boundCommand: command,
            resolutions: ExecCommandResolution.resolveForAllowlist(
                command: command, rawCommand: nil, cwd: "/", env: nil),
            allowAlwaysPatterns: ExecCommandResolution.resolveAllowAlwaysPatterns(
                command: command, cwd: "/", env: nil))
        let durable = ExecApprovalExecutionCommit.build(
            context: durableContext,
            effectiveSecurity: .allowlist,
            approvalSource: nil,
            explicitlyApproved: true,
            persistAllowlist: true,
            delayedPolicySnapshot: forwardedSnapshot)
        if case let .explicitAlways(security, policySnapshot, grants) = durable.authorization {
            #expect(security == .allowlist)
            #expect(policySnapshot == forwardedSnapshot)
            #expect(grants.map(\.match.pattern) == ["/usr/bin/nice", "/usr/bin/printf"])
            #expect(grants.map(\.resolvedPath) == ["/usr/bin/nice", "/usr/bin/printf"])
        } else {
            Issue.record("expected durable explicit authorization")
        }
    }

    @Test func `execution commit does not audit dormant allowlist matches under full policy`() {
        let entry = ExecAllowlistEntry(pattern: "/usr/bin/echo")
        let resolution = ExecCommandResolution(
            rawExecutable: "/usr/bin/echo",
            resolvedPath: "/usr/bin/echo",
            executableName: "echo",
            cwd: nil)
        let context = ExecApprovalEvaluation(
            displayCommand: "/usr/bin/echo hi",
            agentId: nil,
            security: .full,
            ask: .off,
            askFallback: .deny,
            env: [:],
            resolution: resolution,
            allowlistResolutions: [resolution],
            boundCommand: ["/usr/bin/echo", "hi"],
            allowAlwaysPatterns: [],
            allowlistMatches: [entry],
            allowlistAuthorizationSatisfied: true,
            allowlistMatch: nil,
            skillTrust: nil,
            policySnapshot: ExecApprovalPolicySnapshot(
                security: .full,
                ask: .off,
                askFallback: .deny,
                autoAllowSkills: false,
                allowlist: [entry]))

        let commit = ExecApprovalExecutionCommit.build(
            context: context,
            effectiveSecurity: .full,
            approvalSource: nil,
            explicitlyApproved: false,
            persistAllowlist: false)

        #expect(commit.uses.isEmpty)
    }

    private static func makeContext(
        security: ExecSecurity,
        ask: ExecAsk,
        askFallback: ExecSecurity = .deny,
        allowAlways: Bool = true,
        allowlistSatisfied: Bool,
        boundCommand: [String]? = nil,
        resolutions: [ExecCommandResolution] = [],
        allowAlwaysPatterns: [ExecAllowAlwaysPattern] = []) -> ExecApprovalEvaluation
    {
        ExecApprovalEvaluation(
            displayCommand: "/usr/bin/echo hi",
            agentId: nil,
            security: security,
            ask: ask,
            askFallback: askFallback,
            env: [:],
            resolution: nil,
            allowlistResolutions: resolutions,
            boundCommand: boundCommand,
            allowAlwaysPatterns: allowAlwaysPatterns,
            allowlistMatches: [],
            allowlistAuthorizationSatisfied: allowlistSatisfied,
            allowlistMatch: nil,
            skillTrust: nil,
            policySnapshot: ExecApprovalPolicySnapshot(
                security: security,
                ask: ask,
                askFallback: askFallback,
                autoAllowSkills: false,
                allowAlways: allowAlways,
                allowlist: []))
    }

    private static let portablePolicySnapshot = OpenClawSystemRunApprovalPolicySnapshot(
        security: .full,
        ask: .off,
        askFallback: .deny,
        autoAllowSkills: false,
        allowlistRules: [])
}
