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
    }

    private static func isEnvAssignment(_ token: String) -> Bool {
        let pattern = #"^[A-Za-z_][A-Za-z0-9_]*=.*"#
        return token.range(of: pattern, options: .regularExpression) != nil
    }

    static func unwrapWithMetadata(
        _ command: [String],
        skippingEmptyArguments: Bool = false,
        loginPayload: Bool = false) -> UnwrapResult?
    {
        var idx = 1
        var expectsOptionValue = false
        var usesModifiers = false
        var changesDirectory = false
        var optionsAllowed = true
        while idx < command.count {
            let token = loginPayload ? command[idx] : command[idx].trimmingCharacters(in: .whitespacesAndNewlines)
            if token.isEmpty {
                guard skippingEmptyArguments else { return nil }
                idx += 1
                continue
            }
            if expectsOptionValue {
                expectsOptionValue = false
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
                if loginPayload { optionsAllowed = false }
                usesModifiers = true
                idx += 1
                continue
            }
            if optionsAllowed, token.hasPrefix("-") {
                let lower = token.lowercased()
                let flag = lower.split(separator: "=", maxSplits: 1).first.map(String.init) ?? lower
                if loginPayload, lower.hasPrefix("-s") || flag == "--split-string" { return nil }
                if loginPayload, token.hasPrefix("-C") || flag == "--chdir" { changesDirectory = true }
                if ExecEnvOptions.withValue.contains(flag), !ExecEnvOptions.flagOnly.contains(flag) {
                    expectsOptionValue = !lower.contains("=")
                } else if !ExecEnvOptions.flagOnly.contains(flag),
                          !ExecEnvOptions.inlineValuePrefixes.contains(where: { lower.hasPrefix($0) })
                {
                    return nil
                }
                usesModifiers = true
                idx += 1
                continue
            }
            break
        }
        if loginPayload, !expectsOptionValue, idx == command.count {
            return UnwrapResult(command: [], usesModifiers: usesModifiers)
        }
        guard !expectsOptionValue,
              idx < command.count,
              skippingEmptyArguments || !command[idx].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { return nil }
        return UnwrapResult(
            command: Array(command[idx...]), usesModifiers: usesModifiers, changesDirectory: changesDirectory)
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
