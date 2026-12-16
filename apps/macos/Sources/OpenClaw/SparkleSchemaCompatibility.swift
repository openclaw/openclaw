import Foundation

struct OpenClawSchemaVersions: Equatable, Sendable {
    let state: Int
    let agent: Int

    init(state: Int, agent: Int) {
        self.state = state
        self.agent = agent
    }

    init?(packageManifest data: Data) {
        guard let manifest = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let openclaw = manifest["openclaw"] as? [String: Any],
              let schemaVersions = openclaw["schemaVersions"] as? [String: Any],
              let state = Self.schemaVersion(schemaVersions["state"]),
              let agent = Self.schemaVersion(schemaVersions["agent"])
        else { return nil }
        self.init(state: state, agent: agent)
    }

    init?(appcastItemProperties properties: [AnyHashable: Any]) {
        guard let state = Self.schemaVersion(properties[SparkleSchemaCompatibility.stateElement]),
              let agent = Self.schemaVersion(properties[SparkleSchemaCompatibility.agentElement])
        else { return nil }
        self.init(state: state, agent: agent)
    }

    static func bundledRuntime(appBundleURL: URL) -> Self? {
        let manifest = appBundleURL
            .appendingPathComponent("Contents/Resources/runtime/lib/node_modules/openclaw/package.json")
        guard let data = try? Data(contentsOf: manifest) else { return nil }
        return Self(packageManifest: data)
    }

    private static func schemaVersion(_ value: Any?) -> Int? {
        let version: Int? = switch value {
        case let number as NSNumber where CFGetTypeID(number) == CFNumberGetTypeID():
            Int(exactly: number.doubleValue)
        case let text as String:
            Int(text.trimmingCharacters(in: .whitespacesAndNewlines))
        default:
            nil
        }
        guard let version, version >= 0 else { return nil }
        return version
    }
}

enum SparkleSchemaCompatibility {
    static let stateElement = "openclaw:stateSchemaVersion"
    static let agentElement = "openclaw:agentSchemaVersion"

    struct Refusal: LocalizedError, Equatable {
        let version: String
        let installed: OpenClawSchemaVersions
        let candidate: OpenClawSchemaVersions?

        var errorDescription: String? {
            guard let candidate else {
                return "OpenClaw \(self.version) does not declare which local data versions it supports, " +
                    "so it was not installed. Your current app keeps working. " +
                    "See https://docs.openclaw.ai/reference/database-schemas."
            }
            return "OpenClaw \(self.version) cannot open your local data, so it was not installed. " +
                "It supports state schema \(candidate.state) and agent schema \(candidate.agent); " +
                "this app uses state schema \(self.installed.state) and agent schema \(self.installed.agent). " +
                "Your current app keeps working. Update again when a compatible release is available. " +
                "See https://docs.openclaw.ai/reference/database-schemas."
        }
    }

    static func refusal(
        candidateVersion: String,
        candidateProperties: [AnyHashable: Any],
        installed: OpenClawSchemaVersions?) -> Refusal?
    {
        guard let installed else { return nil }
        guard let candidate = OpenClawSchemaVersions(appcastItemProperties: candidateProperties) else {
            return Refusal(version: candidateVersion, installed: installed, candidate: nil)
        }
        guard candidate.state >= installed.state, candidate.agent >= installed.agent else {
            return Refusal(version: candidateVersion, installed: installed, candidate: candidate)
        }
        return nil
    }
}
