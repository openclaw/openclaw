import Foundation

enum ExecCommandToken {
    static func basenameLower(_ token: String) -> String {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let normalized = trimmed.replacingOccurrences(of: "\\", with: "/")
        return normalized.split(separator: "/").last.map { String($0).lowercased() } ?? normalized.lowercased()
    }
}

enum ExecEnvInvocationUnwrapper {
    static let maxWrapperDepth = 4

    struct UnwrapResult {
        let command: [String]
        let usesModifiers: Bool
        var changesDirectory = false
        var changesLookup = false
    }

    private static func isEnvAssignment(_ token: String) -> Bool {
        let pattern = #"^[A-Za-z_][A-Za-z0-9_]*=.*"#
        return token.range(of: pattern, options: .regularExpression) != nil
    }

    private struct Options {
        var expectsValue = false
        var changesDirectory = false
        var changesLookup = false
        var requiresAbsoluteUtility = false

        mutating func consume(_ token: String, loginPayload: Bool) -> Bool {
            if loginPayload, !token.hasPrefix("--") {
                let flags = token.dropFirst().prefix { $0 == "v" || $0 == "i" || $0 == "0" }
                if flags.contains(where: { $0 != "v" }) { self.changesLookup = true }
                let option = token[flags.endIndex...]
                guard let name = option.first else { return true }
                switch name {
                case "P": self.requiresAbsoluteUtility = true
                case "C": self.changesDirectory = true
                case "u": self.changesLookup = true
                default: return false
                }
                self.expectsValue = option.count == 1
                return true
            }
            self.changesLookup = true
            let lower = token.lowercased()
            let flag = lower.split(separator: "=", maxSplits: 1).first.map(String.init) ?? lower
            if loginPayload, flag == "--split-string" { return false }
            if loginPayload, flag == "--chdir" { self.changesDirectory = true }
            if ExecEnvOptions.withValue.contains(flag), !ExecEnvOptions.flagOnly.contains(flag) {
                self.expectsValue = !lower.contains("=")
            } else if !ExecEnvOptions.flagOnly.contains(flag),
                      !ExecEnvOptions.inlineValuePrefixes.contains(where: { lower.hasPrefix($0) })
            {
                return false
            }
            return true
        }
    }

    static func unwrapWithMetadata(
        _ command: [String],
        skippingEmptyArguments: Bool = false,
        loginPayload: Bool = false) -> UnwrapResult?
    {
        var idx = 1
        var options = Options()
        var usesModifiers = false
        var optionsAllowed = true
        while idx < command.count {
            let token = loginPayload ? command[idx] : command[idx].trimmingCharacters(in: .whitespacesAndNewlines)
            if token.isEmpty {
                guard skippingEmptyArguments else { return nil }
                idx += 1
                continue
            }
            if options.expectsValue {
                options.expectsValue = false
                usesModifiers = true
                idx += 1
                continue
            }
            if optionsAllowed, token == "--" {
                idx += 1
                guard loginPayload else { break }
                optionsAllowed = false
                continue
            }
            if optionsAllowed, token == "-" {
                options.changesLookup = true
                usesModifiers = true
                idx += 1
                guard loginPayload else { break }
                optionsAllowed = false
                continue
            }
            let assignment = loginPayload
                ? command[idx].contains("=") && (!optionsAllowed || !command[idx].hasPrefix("-"))
                : self.isEnvAssignment(token)
            if assignment {
                if token.hasPrefix("PATH=") { options.changesLookup = true }
                if loginPayload { optionsAllowed = false }
                usesModifiers = true
                idx += 1
                continue
            }
            if optionsAllowed, token.hasPrefix("-") {
                usesModifiers = true
                idx += 1
                guard options.consume(token, loginPayload: loginPayload) else { return nil }
                continue
            }
            break
        }
        if loginPayload, !options.expectsValue, idx == command.count {
            return UnwrapResult(command: [], usesModifiers: usesModifiers)
        }
        guard !options.expectsValue,
              idx < command.count,
              !options.requiresAbsoluteUtility || command[idx].hasPrefix("/"),
              skippingEmptyArguments || !command[idx].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { return nil }
        return UnwrapResult(
            command: Array(command[idx...]),
            usesModifiers: usesModifiers,
            changesDirectory: options.changesDirectory,
            changesLookup: options.changesLookup || options.changesDirectory)
    }

    static func unwrapDispatchWrappersForResolution(_ command: [String]) -> [String] {
        var current = command
        for _ in 0..<self.maxWrapperDepth {
            guard let token = current.first?.trimmingCharacters(in: .whitespacesAndNewlines), !token.isEmpty else {
                break
            }
            guard ExecCommandToken.basenameLower(token) == "env" else {
                break
            }
            guard let unwrapped = unwrapWithMetadata(current) else {
                break
            }
            if unwrapped.usesModifiers {
                break
            }
            current = unwrapped.command
        }
        return current
    }
}
