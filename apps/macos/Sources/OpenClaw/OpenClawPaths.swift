import Foundation

enum OpenClawEnv {
    static func path(_ key: String) -> String? {
        // Normalize env overrides once so UI + file IO stay consistent.
        guard let raw = getenv(key) else { return nil }
        return String(cString: raw).nonEmpty
    }
}

enum OpenClawPaths {
    static var stateDirURL: URL {
        if let override = OpenClawEnv.path("OPENCLAW_STATE_DIR") {
            return URL(fileURLWithPath: override, isDirectory: true)
        }
        return AppProfile.current.stateDirectoryURL()
    }

    static var configURL: URL {
        self.configURL(stateDirectory: self.stateDirURL, environment: ProcessInfo.processInfo.environment)
    }

    static func configURL(
        stateDirectory: URL,
        environment: [String: String],
        profile: AppProfile? = nil) -> URL
    {
        // An explicit profile switch must not carry the previous profile's config into the child.
        if profile == nil || profile == AppProfile(environment: environment),
           let selected = self.configOverride(in: environment)
        {
            return selected
        }
        return stateDirectory.appendingPathComponent("openclaw.json")
    }

    static func configOverride(in environment: [String: String]) -> URL? {
        if let path = environment["OPENCLAW_CONFIG_PATH"]?.nonEmpty { return URL(fileURLWithPath: path) }
        return environment["OPENCLAW_STATE_DIR"]?.nonEmpty.map {
            URL(fileURLWithPath: $0, isDirectory: true).appendingPathComponent("openclaw.json")
        }
    }
}
