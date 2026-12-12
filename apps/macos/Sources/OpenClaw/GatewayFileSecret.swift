import CoreFoundation
import Darwin
import Foundation

/// Native subset of the canonical file SecretRef provider. No config, environment or secret-store reads.
enum GatewayFileSecret {
    /// ECMAScript String.trim, including BOM and excluding Unicode NEXT LINE (U+0085).
    private static let whitespace = CharacterSet(
        charactersIn: "\u{0009}\u{000A}\u{000B}\u{000C}\u{000D}\u{0020}\u{00A0}\u{1680}" +
            "\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}" +
            "\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}")
    struct Request: Sendable {
        let path: String
        let pointer: [[UInt16]]
        let singleValue: Bool
        let timeoutMs: Int
        let maxBytes: Int
    }

    enum Failure: Error, Equatable {
        case unreadable, insecure, tooLarge, timeout
    }

    typealias Reader = @Sendable (Request) async throws -> Data
    typealias Deadline = @Sendable (Int, @escaping @Sendable () -> Void) -> (@Sendable () -> Void)

    static func read(_ request: Request, deadline: Deadline = Self.scheduleDeadline) async throws -> Data {
        try await SecureRead.read(request, deadline: deadline)
    }

    private static func scheduleDeadline(_ milliseconds: Int, fire: @escaping @Sendable () -> Void)
        -> @Sendable () -> Void
    {
        let timer = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
        timer.schedule(deadline: .now() + .milliseconds(milliseconds))
        timer.setEventHandler(handler: fire)
        timer.resume()
        return { timer.cancel() }
    }

    static func request(
        ref: [String: Any],
        providers: [String: Any],
        environment: [String: String],
        osHome: String,
        workingDirectory: String) -> Request?
    {
        guard Set(ref.keys) == ["source", "provider", "id"],
              ref["source"] as? String == "file",
              let alias = ref["provider"] as? String,
              alias.range(of: #"^[a-z][a-z0-9_-]{0,63}$"#, options: .regularExpression) != nil,
              let id = ref["id"] as? String,
              // The canonical single-ref wrapper looks up the original id after provider
              // dispatch trims it. A changed id fails that lookup; never select a padded key.
              id.utf16.elementsEqual(id.trimmingCharacters(in: self.whitespace).utf16),
              let provider = providers[alias] as? [String: Any],
              Set(provider.keys).isSubset(of: ["source", "path", "mode", "timeoutMs", "maxBytes"]),
              provider["source"] as? String == "file",
              let path = provider["path"] as? String, !path.isEmpty,
              let timeout = self.configInteger(provider["timeoutMs"], fallback: 5000, maximum: 120_000),
              let maxBytes = self.configInteger(provider["maxBytes"], fallback: 1024 * 1024, maximum: 20 * 1024 * 1024)
        else { return nil }
        let mode = provider["mode"] as? String ?? "json"
        guard provider["mode"] == nil || provider["mode"] is String,
              mode == "json" || mode == "singleValue",
              mode == "singleValue" ? id == "value" : id.utf8.first == 47,
              let pointer = mode == "singleValue" ? [] : self.pointer(id),
              let expandedPath = self.expandConfigPath(path, environment: environment),
              let resolvedPath = self.resolvePath(
                  expandedPath, environment: environment, osHome: osHome, workingDirectory: workingDirectory)
        else { return nil }
        return Request(
            path: resolvedPath,
            pointer: pointer,
            singleValue: mode == "singleValue",
            timeoutMs: timeout,
            maxBytes: maxBytes)
    }

    /// Match config/env-substitution.ts at the config-read boundary: missing/empty values
    /// keep their authored template, defaults are literal, and substitutions are not recursive.
    /// Only the captured service (or explicitly supplied app) environment is consulted.
    private static func expandConfigPath(_ raw: String, environment: [String: String]) -> String? {
        guard let pattern = try? NSRegularExpression(
            pattern: #"\$(\$)?\{([A-Z_][A-Z0-9_]*)(?::-([^${}]*))?\}"#)
        else { return nil }
        let input = raw as NSString
        var result = ""
        var end = 0
        for match in pattern.matches(in: raw, range: NSRange(location: 0, length: input.length)) {
            result += input.substring(with: NSRange(location: end, length: match.range.location - end))
            let literal = input.substring(with: match.range)
            if match.range(at: 1).location != NSNotFound {
                // UTF-16 ranges preserve literal separators next to combining scalars.
                result += input.substring(with: NSRange(
                    location: match.range.location + 1, length: match.range.length - 1))
            } else {
                let name = input.substring(with: match.range(at: 2))
                let value = environment[name].flatMap { $0.isEmpty ? nil : $0 }
                let fallback = match.range(at: 3).location == NSNotFound
                    ? nil : input.substring(with: match.range(at: 3))
                result += value ?? fallback ?? literal
            }
            end = NSMaxRange(match.range)
        }
        result += input.substring(from: end)
        return result
    }

    private static func pointer(_ id: String) -> [[UInt16]]? {
        var tokens: [[UInt16]] = []
        for raw in id.utf16.dropFirst().split(separator: 47, omittingEmptySubsequences: false) {
            var token: [UInt16] = []
            var offset = raw.startIndex
            while offset < raw.endIndex {
                let unit = raw[offset]
                offset = raw.index(after: offset)
                if unit == 126 {
                    guard offset < raw.endIndex, raw[offset] == 48 || raw[offset] == 49 else { return nil }
                    token.append(raw[offset] == 49 ? 47 : 126)
                    offset = raw.index(after: offset)
                } else { token.append(unit) }
            }
            tokens.append(token)
        }
        return tokens
    }

    /// Raw native config has not passed Zod. Enforce its integer bounds here, rather than
    /// copying the TS runtime's floor/fallback/Node-timer clamp for already validated config.
    private static func configInteger(_ raw: Any?, fallback: Int, maximum: Int) -> Int? {
        guard let raw else { return fallback }
        guard let value = raw as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID() else { return nil }
        let number = value.doubleValue
        guard number.isFinite, number >= 1, number <= Double(maximum), number.rounded(.down) == number
        else { return nil }
        return Int(number)
    }

    static func resolvePath(
        _ raw: String, environment: [String: String], osHome: String, workingDirectory: String) -> String?
    {
        func homeValue(_ value: String?) -> String? {
            guard let value else { return nil }
            let trimmed = value.trimmingCharacters(in: self.whitespace)
            return trimmed.isEmpty || trimmed == "undefined" || trimmed == "null" ? nil : trimmed
        }
        func expand(_ path: String, home: String) -> String {
            let scalars = path.unicodeScalars
            return path == "~" || scalars.starts(with: "~/".unicodeScalars) || scalars
                .starts(with: "~\\".unicodeScalars)
                ? home + String(scalars.dropFirst()) : path
        }
        func absolute(_ path: String) -> String {
            // Node path.resolve on POSIX is lexical; do not resolve ancestor symlinks.
            var components: [String] = []
            let absolutePath = path.utf8.first == 47 ? path : workingDirectory + "/" + path
            for scalarPart in absolutePath.unicodeScalars.split(separator: "/") {
                let part = String(scalarPart)
                if part == ".." {
                    if !components.isEmpty { components.removeLast() }
                } else if part != "." {
                    components.append(part)
                }
            }
            return "/" + components.joined(separator: "/")
        }
        let path = raw.trimmingCharacters(in: self.whitespace)
        guard !path.isEmpty, !path.contains("\0"), !workingDirectory.contains("\0") else { return nil }
        let home = homeValue(environment["HOME"]) ?? homeValue(environment["USERPROFILE"])
            ?? homeValue(osHome) ?? workingDirectory
        let effectiveHome = homeValue(environment["OPENCLAW_HOME"]).map { absolute(expand($0, home: home)) }
            ?? absolute(home)
        let result = absolute(expand(path, home: effectiveHome))
        return result.contains("\0") ? nil : result
    }

    static func resolve(
        _ request: Request,
        read: Reader = { try await Self.read($0) },
        retryDelay: @Sendable (Int) async throws -> Void = { attempt in
            try await Task.sleep(for: .milliseconds(250 * (1 << attempt)))
        }) async throws -> String?
    {
        for attempt in 0..<3 {
            try Task.checkCancellation()
            do {
                let data = try await read(request)
                try Task.checkCancellation()
                guard data.count <= request.maxBytes else { return nil }
                return self.value(data, request: request)
            } catch is CancellationError {
                throw CancellationError()
            } catch Failure.timeout where attempt < 2 {
                try await retryDelay(attempt)
            } catch {
                return nil
            }
        }
        return nil
    }

    static func value(_ data: Data, request: Request) -> String? {
        // Buffer.toString("utf8") replaces invalid bytes; Swift's strict decoder would differ.
        // swiftlint:disable:next optional_data_string_conversion
        var text = String(decoding: data, as: UTF8.self)
        if text.unicodeScalars.first == "\u{FEFF}" { text.unicodeScalars.removeFirst() }
        if request.singleValue {
            if text.hasSuffix("\r\n") {
                text.unicodeScalars.removeLast(2)
            } else if text.hasSuffix("\n") {
                text.unicodeScalars.removeLast()
            }
            return self.credentialString(text)
        }
        guard let json = self.encodeJSONStrings(text),
              let root = try? JSONSerialization.jsonObject(with: json) as? [String: Any]
        else { return nil }
        var current: Any = root
        for token in request.pointer {
            if let array = current as? [Any] {
                let key = String(decoding: token, as: UTF16.self)
                guard key.range(of: #"^(0|[1-9][0-9]*)$"#, options: .regularExpression) != nil,
                      let index = Int(key), index <= 100_000, index < array.count else { return nil }
                current = array[index]
            } else if let object = current as? [String: Any] {
                let prefix = self.encodeCodeUnits(token) + ":"
                guard let lastKey = object.keys.filter({ $0.hasPrefix(prefix) }).max(),
                      let value = object[lastKey] else { return nil }
                current = value
            } else { return nil }
        }
        guard let encoded = current as? String else { return nil }
        let bytes = Array(encoded.utf8)
        let units = stride(from: 0, to: bytes.count, by: 4).map { offset in
            // These are our own fixed-width lowercase hex strings, not raw JSON strings.
            bytes[offset..<offset + 4].reduce(UInt16(0)) { unit, byte in
                (unit << 4) | UInt16(byte <= 57 ? byte - 48 : byte - 87)
            }
        }
        let value = String(decoding: units, as: UTF16.self)
        // Swift/URLSession cannot send an unpaired surrogate unchanged. Fail closed for a
        // selected invalid string, while unrelated JSON members must not hide valid credentials.
        guard value.utf16.elementsEqual(units) else { return nil }
        return self.credentialString(value)
    }

    private static func hexDigit(_ unit: UInt16) -> UInt16? {
        switch unit {
        case 48...57: unit - 48
        case 65...70: unit - 55
        case 97...102: unit - 87
        default: nil
        }
    }

    private static func encodeCodeUnits(_ units: some Sequence<UInt16>) -> String {
        let digits = Array("0123456789abcdef".utf8)
        var bytes: [UInt8] = []
        for unit in units {
            for shift in [12, 8, 4, 0] {
                bytes.append(digits[Int((unit >> shift) & 15)])
            }
        }
        // Hex digits are valid ASCII by construction; nonfailable conversion preserves that invariant.
        // swiftlint:disable:next optional_data_string_conversion
        return String(decoding: bytes, as: UTF8.self)
    }

    /// Foundation rejects lone UTF-16 surrogates and Swift dictionaries equate canonically
    /// equivalent strings. Encode every JSON string as ASCII hex code units before structural
    /// parsing. Keys also carry their source offset so lookup can select the last exact duplicate
    /// independently of Foundation's duplicate-key policy. Unrelated lone surrogates remain opaque.
    /// Foundation still owns object/array/number grammar; nothing is retained after this snapshot.
    private static func encodeJSONStrings(_ text: String) -> Data? {
        let units = Array(text.utf16)
        var output = Data()
        var offset = 0
        var previous: UInt16 = 0
        while offset < units.count {
            let unit = units[offset]
            offset += 1
            if unit != 34 {
                // All JSON syntax outside strings is ASCII. Reject Foundation's trailing commas.
                guard unit < 128 else { return nil }
                if ![9, 10, 13, 32].contains(unit) {
                    if unit == 125 || unit == 93, previous == 44 { return nil }
                    previous = unit
                }
                output.append(UInt8(unit))
                continue
            }
            var string: [UInt16] = []
            var closed = false
            while offset < units.count {
                var character = units[offset]
                offset += 1
                if character == 34 { closed = true
                    break
                }
                guard character >= 32 else { return nil }
                if character == 92 {
                    guard let decoded = self.decodeJSONEscape(units, offset: &offset) else { return nil }
                    character = decoded
                }
                string.append(character)
            }
            guard closed else { return nil }
            output.append(34)
            output.append(contentsOf: self.encodeCodeUnits(string).utf8)
            if units[offset...].first(where: { ![9, 10, 13, 32].contains($0) }) == 58 {
                let position = String(offset, radix: 16)
                output.append(contentsOf: (":" + String(repeating: "0", count: 16 - position.count) + position).utf8)
            }
            output.append(34)
            previous = 34
        }
        return output
    }

    private static func decodeJSONEscape(_ units: [UInt16], offset: inout Int) -> UInt16? {
        guard offset < units.count else { return nil }
        let escape = units[offset]
        offset += 1
        switch escape {
        case 34, 47, 92: return escape
        case 98: return 8
        case 102: return 12
        case 110: return 10
        case 114: return 13
        case 116: return 9
        case 117:
            guard offset + 4 <= units.count else { return nil }
            var character: UInt16 = 0
            for digit in units[offset..<offset + 4] {
                guard let value = self.hexDigit(digit) else { return nil }
                character = (character << 4) | value
            }
            offset += 4
            return character
        default: return nil
        }
    }

    private static func credentialString(_ value: String) -> String? {
        // src/config/redact-sentinel.ts: display placeholders are never credentials.
        let trimmed = value.trimmingCharacters(in: self.whitespace)
        guard !trimmed.isEmpty, ![
            "__OPENCLAW_REDACTED__", "REDACTED", "xoxb-REDACTED", "xapp-REDACTED", "***",
            "[redacted]", "[REDACTED]", "<redacted>", "[REDACTED_PRIVATE_KEY]", "[REDACTED CREDENTIAL]",
        ].contains(trimmed) else { return nil }
        return value
    }

    /// Dispatch owns the descriptor until its cleanup callback, including timeout/cancellation.
    /// A stalled filesystem syscall cannot be forcibly interrupted; late opens are closed without
    /// reading, and late I/O callbacks cannot resume a completed continuation or publish a secret.
    /// Cleanup depends on the kernel returning; repeated requests can leave stalled workers outstanding.
    private final class SecureRead: @unchecked Sendable {
        private let lock = NSLock()
        private let queue = DispatchQueue(label: "ai.openclaw.file-secret", qos: .utility)
        private var continuation: CheckedContinuation<Data, Error>?
        private var finished = false
        private var channel: DispatchIO?
        private var cancelDeadline: (@Sendable () -> Void)?
        /// Accessed only by the operation's serial I/O queue.
        private var payload = Data()

        static func read(_ request: Request, deadline: Deadline) async throws -> Data {
            let operation = SecureRead()
            return try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { continuation in
                    operation.start(request, deadline: deadline, continuation: continuation)
                }
            } onCancel: {
                operation.finish(.failure(CancellationError()))
            }
        }

        private func start(
            _ request: Request, deadline: Deadline, continuation: CheckedContinuation<Data, Error>)
        {
            self.lock.lock()
            guard !self.finished else {
                self.lock.unlock()
                continuation.resume(throwing: CancellationError())
                return
            }
            self.continuation = continuation
            self.lock.unlock()
            let cancel = deadline(request.timeoutMs) { self.finish(.failure(Failure.timeout)) }
            self.lock.lock()
            if self.finished {
                self.lock.unlock()
                cancel()
                return
            }
            self.cancelDeadline = cancel
            self.lock.unlock()
            self.queue.async { self.open(request) }
        }

        private func finish(_ result: Result<Data, Error>) {
            self.lock.lock()
            guard !self.finished else {
                self.lock.unlock()
                return
            }
            self.finished = true
            let continuation = self.continuation
            self.continuation = nil
            let channel = self.channel
            self.channel = nil
            let cancel = self.cancelDeadline
            self.cancelDeadline = nil
            self.lock.unlock()
            cancel?()
            channel?.close(flags: .stop)
            continuation?.resume(with: result)
        }

        private func open(_ request: Request) {
            var before = stat()
            guard lstat(request.path, &before) == 0, before.st_mode & S_IFMT == S_IFREG else {
                self.finish(.failure(Failure.unreadable))
                return
            }
            let descriptor = Darwin.open(request.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
            guard descriptor >= 0 else {
                self.finish(.failure(Failure.unreadable))
                return
            }
            var opened = stat()
            var named = stat()
            guard fstat(descriptor, &opened) == 0, lstat(request.path, &named) == 0,
                  opened.st_mode & S_IFMT == S_IFREG, named.st_mode & S_IFMT == S_IFREG,
                  opened.st_dev == named.st_dev, opened.st_ino == named.st_ino,
                  opened.st_nlink <= 1, named.st_nlink <= 1,
                  opened.st_uid == geteuid(), opened.st_mode & 0o066 == 0
            else {
                Darwin.close(descriptor)
                self.finish(.failure(Failure.insecure))
                return
            }
            guard opened.st_size <= request.maxBytes else {
                Darwin.close(descriptor)
                self.finish(.failure(Failure.tooLarge))
                return
            }
            guard let realPath = realpath(request.path, nil) else {
                Darwin.close(descriptor)
                self.finish(.failure(Failure.unreadable))
                return
            }
            defer { free(realPath) }
            var canonical = stat()
            guard stat(realPath, &canonical) == 0,
                  canonical.st_dev == opened.st_dev, canonical.st_ino == opened.st_ino,
                  canonical.st_nlink <= 1
            else {
                Darwin.close(descriptor)
                self.finish(.failure(Failure.insecure))
                return
            }
            let identity = (opened.st_dev, opened.st_ino)
            self.lock.lock()
            guard !self.finished else {
                self.lock.unlock()
                Darwin.close(descriptor)
                return
            }
            let channel = DispatchIO(type: .random, fileDescriptor: descriptor, queue: self.queue) { _ in
                Darwin.close(descriptor)
            }
            self.channel = channel
            self.lock.unlock()
            channel.read(offset: 0, length: request.maxBytes + 1, queue: self.queue) { done, data, error in
                if let data { self.payload.append(contentsOf: data) }
                guard self.payload.count <= request.maxBytes else {
                    self.finish(.failure(Failure.tooLarge))
                    return
                }
                guard error == 0 else {
                    self.finish(.failure(Failure.unreadable))
                    return
                }
                guard done else { return }
                var final = stat()
                guard fstat(descriptor, &final) == 0, final.st_mode & S_IFMT == S_IFREG,
                      final.st_dev == identity.0, final.st_ino == identity.1, final.st_nlink <= 1
                else {
                    self.finish(.failure(Failure.insecure))
                    return
                }
                self.finish(.success(self.payload))
                self.payload.removeAll()
            }
        }
    }
}
