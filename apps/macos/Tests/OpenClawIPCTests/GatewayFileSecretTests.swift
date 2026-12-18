import Darwin
import Foundation
import JavaScriptCore
import Synchronization
import Testing
#if !FILE_SECRET_STANDALONE
@testable import OpenClaw
#endif

/// Standalone sources: this file, GatewayFileSecret, GatewayCredentialResolver, String+NonEmpty and Main.
/// Fixtures live under /tmp; no app lifecycle, preferences, config, Keychain, network or environment reads.
struct GatewayFileSecretTests {
    /// Audited, in-memory JavaScriptCore oracle: JSON.parse and the relevant pure contracts
    /// from json-pointer.ts, path-array-index.ts, ref-contract.ts and resolveSecretRefValue.
    /// No modules, host callbacks, file access, network, app lifecycle or environment access.
    private func canonicalJSONValue(_ json: String, id: String) throws -> String? {
        let context = try #require(JSContext())
        let function = try #require(context.evaluateScript(#"""
        (function(json, originalId) {
            const id = originalId.trim();
            if (!id.startsWith('/') || /~(?![01])/.test(id)) return null;
            let current = JSON.parse(json);
            if (current === null || typeof current !== 'object' || Array.isArray(current)) return null;
            for (const rawToken of id.slice(1).split('/')) {
                const token = rawToken.replace(/~1/g, '/').replace(/~0/g, '~');
                if (Array.isArray(current)) {
                    if (!/^(0|[1-9]\d*)$/.test(token)) return null;
                    const index = Number(token);
                    if (!Number.isSafeInteger(index) || index > 100000 || index >= current.length) return null;
                    current = current[index];
                } else {
                    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, token)) return null;
                    current = current[token];
                }
            }
            // Provider groups store the normalized ref key; the single-ref wrapper looks
            // up the original ref key. This intentionally models both sides of the boundary.
            const resolved = new Map([['file:runtime:' + id, current]]);
            const key = 'file:runtime:' + originalId;
            if (!resolved.has(key)) return null;
            const value = resolved.get(key);
            return typeof value === 'string' && value.trim() ? value : null;
        })
        """#))
        let result = try #require(function.call(withArguments: [json, id]))
        #expect(context.exception == nil)
        return result.isNull || result.isUndefined ? nil : result.toString()
    }

    private func request(
        path: String = "/synthetic/unused",
        id: String = "/GATEWAY_AUTH_TOKEN",
        mode: String = "json",
        options: [String: Any] = [:]) throws -> GatewayFileSecret.Request
    {
        let provider: [String: Any] = ["source": "file", "path": path, "mode": mode].merging(options) { _, new in new }
        return try #require(GatewayFileSecret.request(
            ref: ["source": "file", "provider": "runtime", "id": id],
            providers: ["runtime": provider],
            environment: [:],
            osHome: "/synthetic/home",
            workingDirectory: "/"))
    }

    @Test(arguments: [
        ("/GATEWAY_AUTH_TOKEN", "fixture"), ("/a~1b/~0key/0", "nested"),
        ("/a~01b", "escaped"), ("/", "empty-key"), ("/__proto__/value", "own-property"),
    ])
    func pointers(_ testCase: (String, String)) throws {
        let data = Data((
            #"{"GATEWAY_AUTH_TOKEN":"fixture","a/b":{"~key":["nested"]},"# +
                #""a~1b":"escaped","":"empty-key","__proto__":{"value":"own-property"}}"#).utf8)
        let matches = try GatewayFileSecret.value(data, request: self.request(id: testCase.0)) == testCase.1
        #expect(matches)
    }

    /// Expected results follow JSON.parse + readJsonPointer: member identity is UTF-16 identity,
    /// not Swift canonical equivalence, and separators are literal slash code units.
    @Test(arguments: [
        (#"{"a":{"\u0301b":"nested"}}"#, "/a/\u{0301}b", "nested" as String?),
        (#"{"\u0301b":"root"}"#, "/\u{0301}b", "root"),
        (#"{"\u00e9":"composed","e\u0301":"decomposed"}"#, "/é", "composed"),
        (#"{"\u00e9":"composed","e\u0301":"decomposed"}"#, "/e\u{0301}", "decomposed"),
        (#"{"e\u0301":"decomposed","\u00e9":"composed"}"#, "/é", "composed"),
        (#"{"e\u0301":"decomposed","\u00e9":"composed"}"#, "/e\u{0301}", "decomposed"),
        (#"{"\u00e9":"composed"}"#, "/e\u{0301}", nil),
        (#"{"e\u0301":"decomposed"}"#, "/é", nil),
        (#"{"/\u0301b":"escaped-slash"}"#, "/~1\u{0301}b", "escaped-slash"),
        (#"{"\ud83d\ude00":"astral"}"#, "/😀", "astral"),
        (#"{"é":"first","\u00e9":"last"}"#, "/é", "last"),
    ])
    func `exact unicode pointers`(_ testCase: (String, String, String?)) throws {
        let canonical = try self.canonicalJSONValue(testCase.0, id: testCase.1)
        #expect(canonical == testCase.2)
        let result = try GatewayFileSecret.value(Data(testCase.0.utf8), request: self.request(id: testCase.1))
        let matches = result == canonical
        #expect(matches)
    }

    /// normalizeAndGroupSecretRefs trims before dispatch, but resolveSecretRefValue looks up
    /// the original secretRefKey. Padded IDs therefore resolve to no value, not the padded key.
    @Test(arguments: ["/key", "/key ", " /key", "/key\t", "/key\u{FEFF}", "/missing ", "/key\u{0085}"])
    func `single reference ID contract`(_ id: String) throws {
        let data = Data(#"{"key":"selected","key ":"padded","key\u0085":"next-line"}"#.utf8)
        let request = GatewayFileSecret.request(
            ref: ["source": "file", "provider": "runtime", "id": id],
            providers: ["runtime": ["source": "file", "path": "/synthetic/unused"]],
            environment: [:],
            osHome: "/synthetic",
            workingDirectory: "/")
        let result = request.flatMap { GatewayFileSecret.value(data, request: $0) }
        let expected: String? = id == "/key" ? "selected" : id == "/key\u{0085}" ? "next-line" : nil
        let canonical = try self.canonicalJSONValue(#require(String(bytes: data, encoding: .utf8)), id: id)
        #expect(canonical == expected)
        let matches = result == canonical
        #expect(matches)
    }

    @Test(arguments: [
        #"{"GATEWAY_AUTH_TOKEN":"selected","unused":"\ud800"}"#,
        #"{"GATEWAY_AUTH_TOKEN":"selected","unused":"\udfff"}"#,
        #"{"GATEWAY_AUTH_TOKEN":"selected","\ud800":{"nested":["\udfff"]}}"#,
    ])
    func `unrelated lone surrogates do not hide credential`(_ json: String) throws {
        let canonical = try self.canonicalJSONValue(json, id: "/GATEWAY_AUTH_TOKEN")
        #expect(canonical == "selected")
        let result = try GatewayFileSecret.value(Data(json.utf8), request: self.request())
        let matches = result == canonical
        #expect(matches)
    }

    @Test func `foundation string compatibility boundary`() throws {
        let unrelated = Data(#"{"GATEWAY_AUTH_TOKEN":"selected","unused":"\ud800"}"#.utf8)
        // Reproduce the Darwin Foundation rejection independently of the resolver.
        #expect(throws: (any Error).self) { try JSONSerialization.jsonObject(with: unrelated) }
        let request = try self.request()
        let pair = GatewayFileSecret.value(Data(#"{"GATEWAY_AUTH_TOKEN":"\ud83d\ude00"}"#.utf8), request: request)
        #expect(pair?.utf16.elementsEqual("😀".utf16) == true)
        for json in [#"{"GATEWAY_AUTH_TOKEN":"\ud800"}"#, #"{"GATEWAY_AUTH_TOKEN":"\udfff"}"#] {
            #expect(GatewayFileSecret.value(Data(json.utf8), request: request) == nil)
        }
    }

    @Test(arguments: [
        "/a/01",
        "/a/-1",
        "/a/1abc",
        "/a/100001",
        "/a/9007199254740992",
        "/a/1",
        "/missing",
        "/n",
        "/b",
        "/blank",
        "/null",
        "/a/length",
    ])
    func `missing or non string`(_ id: String) throws {
        let data = Data(#"{"a":["fixture"],"n":1,"b":true,"blank":" \t","null":null}"#.utf8)
        #expect(try GatewayFileSecret.value(data, request: self.request(id: id)) == nil)
    }

    @Test(arguments: [
        "not-json", "[]", "null", "1", "true", "\"fixture\"", "{", "{} trailing",
        #"{"GATEWAY_AUTH_TOKEN":"fixture",}"#, #"{/*comment*/"GATEWAY_AUTH_TOKEN":"fixture"}"#,
        #"{"GATEWAY_AUTH_TOKEN":"fixture","array":[1,]}"#,
        #"{"GATEWAY_AUTH_TOKEN":"fixture","number":01}"#,
        #"{"GATEWAY_AUTH_TOKEN":"fixture","number":+1}"#,
        #"{"GATEWAY_AUTH_TOKEN":"fixture","number":NaN}"#,
        #"{"GATEWAY_AUTH_TOKEN":"fixture","number":0x10}"#,
        #"{"GATEWAY_AUTH_TOKEN":"\uZZZZ"}"#, #"{"GATEWAY_AUTH_TOKEN":"\u123"}"#,
        #"{"GATEWAY_AUTH_TOKEN":"\v"}"#, #"{"GATEWAY_AUTH_TOKEN":"unterminated}"#,
        "{\"GATEWAY_AUTH_TOKEN\":\"unescaped\nnewline\"}",
    ])
    func `malformed or non object`(_ text: String) throws {
        #expect(try GatewayFileSecret.value(Data(text.utf8), request: self.request()) == nil)
    }

    @Test(arguments: [
        "__OPENCLAW_REDACTED__", "REDACTED", "xoxb-REDACTED", "xapp-REDACTED", "***",
        "[redacted]", "[REDACTED]", "<redacted>", "[REDACTED_PRIVATE_KEY]", "[REDACTED CREDENTIAL]",
    ])
    func `redaction placeholders fail closed`(_ marker: String) throws {
        let json = try JSONSerialization.data(withJSONObject: ["GATEWAY_AUTH_TOKEN": " " + marker + " "])
        #expect(try GatewayFileSecret.value(json, request: self.request()) == nil)
        #expect(try GatewayFileSecret.value(
            Data((marker + "\n").utf8),
            request: self.request(id: "value", mode: "singleValue")) == nil)
    }

    @Test func `encoding and whitespace`() throws {
        let request = try self.request()
        let bom = GatewayFileSecret.value(Data("\u{FEFF}{\"GATEWAY_AUTH_TOKEN\":\" fixture \"}".utf8), request: request)
        #expect(bom == " fixture ")
        #expect(GatewayFileSecret.value(Data("{\"GATEWAY_AUTH_TOKEN\":\"\u{FEFF}\"}".utf8), request: request) == nil)
        #expect(GatewayFileSecret.value(Data("{\"GATEWAY_AUTH_TOKEN\":\"\u{0085}\"}".utf8), request: request) != nil)
        let single = try self.request(id: "value", mode: "singleValue")
        let decoded = GatewayFileSecret.value(Data([0x66, 0x80, 0x0A]), request: single)
        #expect(decoded == "f\u{FFFD}")
        let quotedComma = GatewayFileSecret.value(Data(#"{"GATEWAY_AUTH_TOKEN":"quoted \",}"}"#.utf8), request: request)
        #expect(quotedComma != nil)
        let bomCombining = GatewayFileSecret.value(Data("\u{FEFF}\u{0301}fixture".utf8), request: single)
        #expect(bomCombining?.utf16.elementsEqual("\u{0301}fixture".utf16) == true)
    }

    @Test(arguments: [
        ("fixture\n", "fixture"), ("fixture\r\n", "fixture"),
        ("fixture\n\n", "fixture\n"), ("fixture\r", "fixture\r"),
        ("\u{FEFF} fixture \n", " fixture "), ("fixture", "fixture"),
    ])
    func `single value strips only one newline`(_ testCase: (String, String)) throws {
        let value = try GatewayFileSecret.value(
            Data(testCase.0.utf8), request: self.request(id: "value", mode: "singleValue"))
        #expect(value == testCase.1)
    }

    @Test func `rejects malformed refs and providers`() {
        let provider: [String: Any] = ["source": "file", "path": "/synthetic/file"]
        let ref: [String: Any] = ["source": "file", "provider": "runtime", "id": "/key"]
        let badRefs: [[String: Any]] = [
            ["source": "exec", "provider": "runtime", "id": "/key"],
            ["source": "store", "provider": "runtime", "id": "KEY"],
            ["source": "file", "id": "/key"],
            ref.merging(["extra": "x"]) { _, new in new },
            ref.merging(["provider": "Invalid"]) { _, new in new },
            ref.merging(["id": "/bad~2escape"]) { _, new in new },
            ref.merging(["id": "value"]) { _, new in new },
        ]
        for bad in badRefs {
            #expect(GatewayFileSecret.request(
                ref: bad,
                providers: ["runtime": provider],
                environment: [:],
                osHome: "/synthetic",
                workingDirectory: "/") == nil)
        }
        let badProviders: [[String: Any]] = [
            [:], ["source": "exec", "path": "/synthetic/file"],
            provider.merging(["mode": true]) { _, new in new },
            provider.merging(["mode": "unknown"]) { _, new in new },
            provider.merging(["extra": "x"]) { _, new in new },
            provider.merging(["path": ""]) { _, new in new },
            provider.merging(["path": "/synthetic/\0file"]) { _, new in new },
        ]
        for bad in badProviders {
            #expect(GatewayFileSecret.request(
                ref: ref,
                providers: ["runtime": bad],
                environment: [:],
                osHome: "/synthetic",
                workingDirectory: "/") == nil)
        }
        #expect(GatewayFileSecret.request(
            ref: ref,
            providers: [:],
            environment: [:],
            osHome: "/synthetic",
            workingDirectory: "/") == nil)
    }

    @Test func `schema numbers are not swift booleans or runtime coercions`() throws {
        for key in ["timeoutMs", "maxBytes"] {
            let maximum = key == "timeoutMs" ? 120_000 : 20 * 1024 * 1024
            for bad: Any in [true, false, "5000", 0, -1, 1.5, Double.nan, Double.infinity, maximum + 1] {
                let provider: [String: Any] = ["source": "file", "path": "/synthetic/file", key: bad]
                #expect(GatewayFileSecret.request(
                    ref: ["source": "file", "provider": "runtime", "id": "/key"],
                    providers: ["runtime": provider],
                    environment: [:],
                    osHome: "/synthetic",
                    workingDirectory: "/") == nil)
            }
            _ = try self.request(options: [key: maximum])
            _ = try self.request(options: [key: 1])
        }
        let defaults = try self.request()
        #expect(defaults.timeoutMs == 5000)
        #expect(defaults.maxBytes == 1024 * 1024)
    }

    @Test func `home and relative path provenance`() {
        let cases: [([String: String], String)] = [
            (["OPENCLAW_HOME": "/service/state", "HOME": "/service/home"], "/service/state/key"),
            (["OPENCLAW_HOME": "~/state", "HOME": "/service/home"], "/service/home/state/key"),
            (["HOME": " null ", "USERPROFILE": "/profile"], "/profile/key"),
            (["HOME": "undefined"], "/os-home/key"), ([:], "/os-home/key"),
            (["OPENCLAW_HOME": "relative"], "/cwd/relative/key"),
        ]
        for (env, expected) in cases {
            #expect(GatewayFileSecret.resolvePath(
                " ~/key ",
                environment: env,
                osHome: "/os-home",
                workingDirectory: "/cwd") == expected)
        }
        #expect(GatewayFileSecret.resolvePath(
            "a/../key",
            environment: [:],
            osHome: "/os-home",
            workingDirectory: "/service/cwd") == "/service/cwd/key")
        #expect(GatewayFileSecret.resolvePath(
            "~/\u{0301}key",
            environment: [:],
            osHome: "/os-home",
            workingDirectory: "/service/cwd")?.utf16
            .elementsEqual("/os-home/\u{0301}key".utf16) == true)
    }

    @Test func `private file and filesystem failures`() async throws {
        let directory = URL(fileURLWithPath: "/tmp/openclaw-file-secret-\(UUID().uuidString)")
        try FileManager.default.createDirectory(
            at: directory,
            withIntermediateDirectories: false,
            attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("fixture.json")
        let bytes = Data(#"{"GATEWAY_AUTH_TOKEN":"synthetic-only"}"#.utf8)
        try bytes.write(to: file)
        #expect(chmod(file.path, 0o600) == 0)
        let request = try self.request(path: file.path)
        let first = try await GatewayFileSecret.resolve(request)
        #expect(first == "synthetic-only")
        // No long-lived cache: another resolution sees an atomic replacement.
        try Data(#"{"GATEWAY_AUTH_TOKEN":"synthetic-replacement"}"#.utf8).write(to: file, options: .atomic)
        #expect(chmod(file.path, 0o600) == 0)
        let second = try await GatewayFileSecret.resolve(request)
        #expect(second == "synthetic-replacement")
        for mode: mode_t in [0o640, 0o604, 0o620, 0o602] {
            #expect(chmod(file.path, mode) == 0)
            #expect(try await GatewayFileSecret.resolve(request) == nil)
        }
        #expect(chmod(file.path, 0o600) == 0)
        #expect(try await GatewayFileSecret.resolve(self.request(path: file.path, options: ["maxBytes": 1])) == nil)
        #expect(try await GatewayFileSecret.resolve(self.request(path: directory.path)) == nil)
        #expect(try await GatewayFileSecret
            .resolve(self.request(path: directory.appendingPathComponent("absent").path)) == nil)
        let symlinkURL = directory.appendingPathComponent("symlink")
        try FileManager.default.createSymbolicLink(at: symlinkURL, withDestinationURL: file)
        #expect(try await GatewayFileSecret.resolve(self.request(path: symlinkURL.path)) == nil)
        let ancestor = directory.appendingPathComponent("ancestor")
        try FileManager.default.createSymbolicLink(at: ancestor, withDestinationURL: directory)
        let ancestorValue = try await GatewayFileSecret
            .resolve(self.request(path: ancestor.appendingPathComponent("fixture.json").path))
        #expect(ancestorValue == "synthetic-replacement")
        let hardlink = directory.appendingPathComponent("hardlink")
        try FileManager.default.linkItem(at: file, to: hardlink)
        #expect(try await GatewayFileSecret.resolve(request) == nil)
        try FileManager.default.removeItem(at: hardlink)
        let fifo = directory.appendingPathComponent("fifo")
        #expect(mkfifo(fifo.path, 0o600) == 0)
        #expect(try await GatewayFileSecret.resolve(self.request(path: fifo.path)) == nil)
    }

    @Test func `retries only timeout and never more than three reads`() async throws {
        let reads = Mutex(0)
        let delays = Mutex<[Int]>([])
        let request = try self.request()
        let resolved = try await GatewayFileSecret.resolve(
            request,
            read: { _ in
                let attempt = reads.withLock { $0 += 1
                    return $0
                }
                if attempt <
                    3 { throw GatewayFileSecret.Failure.timeout }
                return Data(#"{"GATEWAY_AUTH_TOKEN":"synthetic-only"}"#
                    .utf8)
            },
            retryDelay: { attempt in
                delays.withLock { $0.append(attempt) }
            })
        #expect(resolved == "synthetic-only")
        #expect(reads.withLock { $0 } == 3)
        #expect(delays.withLock { $0 } == [0, 1])
        reads.withLock { $0 = 0 }
        #expect(try await GatewayFileSecret.resolve(
            request,
            read: { _ in
                reads.withLock { $0 += 1 }
                throw GatewayFileSecret.Failure.timeout
            },
            retryDelay: { _ in }) == nil)
        #expect(reads.withLock { $0 } == 3)
        for failure in [GatewayFileSecret.Failure.unreadable, .insecure, .tooLarge] {
            reads.withLock { $0 = 0 }
            #expect(try await GatewayFileSecret.resolve(
                request,
                read: { _ in
                    reads.withLock { $0 += 1 }
                    throw failure
                },
                retryDelay: { _ in Issue.record("Permanent failures must not retry") }) == nil)
            #expect(reads.withLock { $0 } == 1)
        }
    }

    @Test func `deadline wins before open and cleans up`() async throws {
        let cancellations = Mutex(0)
        let request = try self.request()
        await #expect(throws: GatewayFileSecret.Failure.timeout) {
            _ = try await GatewayFileSecret.read(request, deadline: { milliseconds, fire in
                #expect(milliseconds == 5000)
                fire()
                return { cancellations.withLock { $0 += 1 } }
            })
        }
        #expect(cancellations.withLock { $0 } == 1)
    }

    @Test func `cancellation does not return late secret or retry`() async throws {
        let reads = Mutex(0)
        let started = AsyncStream<Void>.makeStream()
        let release = AsyncStream<Void>.makeStream()
        let request = try self.request()
        let task = Task {
            try await GatewayFileSecret.resolve(
                request,
                read: { _ in
                    reads.withLock { $0 += 1 }
                    started.continuation.yield(())
                    for await _ in release.stream {
                        break
                    }
                    return Data(#"{"GATEWAY_AUTH_TOKEN":"synthetic-late"}"#.utf8)
                },
                retryDelay: { _ in Issue.record("Cancellation must not retry") })
        }
        for await _ in started.stream {
            break
        }
        task.cancel()
        release.continuation.yield(())
        await #expect(throws: CancellationError.self) { try await task.value }
        #expect(reads.withLock { $0 } == 1)
        started.continuation.finish()
        release.continuation.finish()
    }

    /// Exercise credential dispatch, not just the file parser: the env-only resolver
    /// would return nil for the successful file case. All candidates are synthetic.
    @Test(arguments: ["token", "password"], [
        "json", "missing", "malformed", "unsupported-file-mode", "exec", "store",
        "literal", "env-string", "typed-env", "inactive-file",
    ])
    func `local credential dispatch`(_ kind: String, _ scenario: String) async throws {
        let directory = URL(fileURLWithPath: "/tmp/openclaw-file-dispatch-\(UUID().uuidString)")
        try FileManager.default.createDirectory(
            at: directory,
            withIntermediateDirectories: false,
            attributes: [.posixPermissions: 0o700])
        defer {
            do {
                try FileManager.default.removeItem(at: directory)
            } catch {
                Issue.record("Owned dispatch fixture cleanup failed")
            }
        }
        let file = directory.appendingPathComponent("fixture.json")
        if scenario != "missing" {
            let json = scenario == "malformed" ? "{" : #"{"GATEWAY_AUTH_TOKEN":"synthetic-file"}"#
            try Data(json.utf8).write(to: file)
            try #require(chmod(file.path, 0o600) == 0)
        }
        let other = kind == "token" ? "password" : "token"
        var auth: [String: Any] = [
            "mode": kind,
            kind: ["source": "file", "provider": "runtime", "id": "/GATEWAY_AUTH_TOKEN"],
        ]
        var provider: [String: Any] = ["source": "file", "mode": "json", "path": "~/fixture.json"]
        let expected: String?
        switch scenario {
        case "missing", "malformed":
            expected = nil
        case "unsupported-file-mode":
            provider["mode"] = "unsupported"
            expected = nil
        case "exec", "store":
            auth[kind] = ["source": scenario, "provider": "runtime", "id": "/GATEWAY_AUTH_TOKEN"]
            expected = nil
        case "literal":
            auth[kind] = "synthetic-literal"
            expected = "synthetic-literal"
        case "env-string":
            auth[kind] = "${DISPATCH_SECRET}"
            expected = "synthetic-app-env"
        case "typed-env":
            auth[kind] = ["source": "env", "provider": "default", "id": "DISPATCH_SECRET"]
            expected = "synthetic-service-env"
        case "inactive-file":
            auth["mode"] = other
            auth[other] = "synthetic-other"
            expected = nil
        default:
            try #require(scenario == "json")
            expected = "synthetic-file"
        }
        let root: [String: Any] = [
            "gateway": [
                "auth": auth,
                "remote": ["token": "synthetic-remote-token", "password": "synthetic-remote-password"],
            ],
            "secrets": ["providers": ["runtime": provider]],
        ]
        // Service HOME must win as a complete context. The app HOME deliberately
        // names an absent path within this fixture, never the operator's home.
        let environment = [
            "HOME": directory.appendingPathComponent("unused-app-home").path,
            "DISPATCH_SECRET": "synthetic-app-env",
            "OPENCLAW_GATEWAY_TOKEN": "synthetic-app-token",
            "OPENCLAW_GATEWAY_PASSWORD": "synthetic-app-password",
        ]
        let service = GatewayCredentialResolver.Service(
            environment: ["HOME": directory.path, "DISPATCH_SECRET": "synthetic-service-env"],
            token: "synthetic-service-token",
            password: "synthetic-service-password",
            workingDirectory: directory.path)
        let reads = Mutex(0)
        let credentials = try await GatewayCredentialResolver.localCredentials(
            root: root,
            env: environment,
            service: service,
            fileContext: .init(osHome: directory.path, workingDirectory: directory.path),
            fileReader: { request in
                reads.withLock { $0 += 1 }
                return try await GatewayFileSecret.read(request)
            })
        let selected = kind == "token" ? credentials.token : credentials.password
        let unselected = kind == "token" ? credentials.password : credentials.token
        // Compare booleans so assertion diagnostics do not print credential values.
        let selectedMatches = selected == expected
        let unselectedMatches = unselected == (scenario == "inactive-file" ? "synthetic-other" : nil)
        #expect(selectedMatches)
        #expect(unselectedMatches)
        // Remove a successful file before diagnostic evaluation: the warning must describe
        // the captured credential, not a later file read or the reference's source label.
        if scenario == "json" { try FileManager.default.removeItem(at: file) }
        let unreadable = GatewayCredentialResolver.localTokenIsUnreadableSecretRef(
            root: root,
            env: environment,
            launchdSnapshot: service,
            tokenResolved: credentials.token != nil)
        let expectedWarning = kind == "token" &&
            ["missing", "malformed", "unsupported-file-mode", "exec", "store"].contains(scenario)
        #expect(unreadable == expectedWarning)
        let expectedReads = ["json", "missing", "malformed"].contains(scenario) ? 1 : 0
        #expect(reads.withLock { $0 } == expectedReads)
    }

    /// Config-read template semantics, exercised through real credential dispatch and secure I/O.
    @Test(arguments: ["token", "password"], [
        ("${HOME}/fixture.json", "fixture.json"),
        ("${ROOT}/${LEAF}", "fixture.json"),
        ("${ABSENT:-fixture.json}", "fixture.json"),
        ("${EMPTY:-fixture.json}", "fixture.json"),
        ("${LEAF:-wrong}", "fixture.json"),
        ("$${LEAF}", "${LEAF}"),
        ("$${ABSENT:-literal}", "${ABSENT:-literal}"),
        ("${ABSENT}", nil),
        ("${EMPTY}", nil),
        ("${APP_ONLY}", nil),
        ("$HOME", "$HOME"),
        ("${lower}", "${lower}"),
        ("${LEAF:?wrong}", "${LEAF:?wrong}"),
        ("${LEAF:=wrong}", "${LEAF:=wrong}"),
        ("${LEAF:+wrong}", "${LEAF:+wrong}"),
        ("${LEAF-wrong}", "${LEAF-wrong}"),
        ("${}", "${}"),
        ("${LEAF", "${LEAF"),
        ("${INDIRECT}", "${HOME}"),
        ("${ABSENT:-${LEAF}}", "${ABSENT:-fixture.json}"),
        ("${EMPTY:-}fixture.json", "fixture.json"),
        ("${_P2}", "fixture.json"),
        ("$$${LEAF}", "$${LEAF}"),
        ("${LEAF}\u{0301}", "fixture.json\u{0301}"),
        ("prefix${SPACE}file", "prefix file"),
        // Config reads preserve an unset template; an explicitly named literal file is valid.
        ("${ABSENT_LITERAL}", "${ABSENT_LITERAL}"),
    ])
    func `file path templates use captured service environment`(
        _ kind: String, _ testCase: (String, String?)) async throws
    {
        let directory = URL(fileURLWithPath: "/tmp/openclaw-path-template-\(UUID().uuidString)")
        try FileManager.default.createDirectory(
            at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer {
            do {
                try FileManager.default.removeItem(at: directory)
            } catch {
                Issue.record("Owned path template fixture cleanup failed")
            }
        }
        // A real file also exists for the app-only variable: service lookup must not borrow it.
        let file = directory.appendingPathComponent(testCase.1 ?? "fixture.json")
        try Data(#"{"credential":"synthetic-path-value"}"#.utf8).write(to: file)
        try #require(chmod(file.path, 0o600) == 0)
        let root: [String: Any] = [
            "gateway": [
                "auth": ["mode": kind, kind: ["source": "file", "provider": "runtime", "id": "/credential"]],
                "remote": ["token": "synthetic-remote", "password": "synthetic-remote"],
            ],
            "secrets": ["providers": ["runtime": ["source": "file", "path": testCase.0]]],
        ]
        let service = GatewayCredentialResolver.Service(
            environment: [
                "HOME": directory.path, "ROOT": directory.path, "LEAF": "fixture.json",
                "EMPTY": "", "INDIRECT": "${HOME}", "_P2": "fixture.json", "SPACE": " ",
            ],
            token: "synthetic-service-fallback",
            password: "synthetic-service-fallback",
            workingDirectory: directory.path)
        let credentials = try await GatewayCredentialResolver.localCredentials(
            root: root,
            env: [
                "HOME": directory.appendingPathComponent("absent-app-home").path,
                "APP_ONLY": file.path, "ABSENT": file.path, "EMPTY": file.path,
                "OPENCLAW_GATEWAY_TOKEN": "synthetic-app-fallback",
                "OPENCLAW_GATEWAY_PASSWORD": "synthetic-app-fallback",
            ],
            service: service,
            fileContext: .init(osHome: directory.path, workingDirectory: directory.path))
        let selected = kind == "token" ? credentials.token : credentials.password
        let other = kind == "token" ? credentials.password : credentials.token
        let matches = selected == (testCase.1 == nil ? nil : "synthetic-path-value")
        #expect(matches)
        #expect(other == nil)
    }
}
