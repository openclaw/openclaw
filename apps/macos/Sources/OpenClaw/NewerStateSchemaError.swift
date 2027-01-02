import Foundation

/// The bundled CLI refused to open data written by a newer build.
struct NewerStateSchemaError: LocalizedError {
    let required: Int
    let supported: Int

    init?(diagnostic: String) {
        self.init(
            diagnostic: diagnostic,
            pattern: #/uses newer schema version ([0-9]+); this build supports ([0-9]+)/#)
    }

    init?(credentialDiagnostic diagnostic: String) {
        guard let header = diagnostic.range(of: "OpenClaw database schema(s) are newer than this build.") else {
            self.init(diagnostic: diagnostic)
            return
        }
        self.init(
            diagnostic: String(diagnostic[header.upperBound...]),
            pattern: #/uses schema ([0-9]+); this build supports ([0-9]+);/#)
    }

    private init?(diagnostic: String, pattern: Regex<(Substring, Substring, Substring)>) {
        guard let match = diagnostic.firstMatch(of: pattern),
              let required = Int(match.1), let supported = Int(match.2), required > supported
        else { return nil }
        self.required = required
        self.supported = supported
    }

    var errorDescription: String? {
        "This app supports schema \(self.supported), but your local data requires schema \(self.required). " +
            "Install a compatible OpenClaw app for your Gateway's release channel, then reopen it. " +
            "Do not delete your data or credentials."
    }
}
