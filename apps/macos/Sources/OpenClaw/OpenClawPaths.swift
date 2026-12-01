import Foundation

enum OpenClawEnv {
    static func path(_ key: String) -> String? {
        // Normalize env overrides once so UI + file IO stay consistent.
        guard let raw = getenv(key) else { return nil }
        return String(cString: raw).nonEmpty
    }
}

struct OpenClawPaths {
    let stateDirectory: URL
    let config: URL

    init(profile: AppProfile, environment: [String: String]) {
        // A profile switch must not carry the previous profile's paths into the child.
        let selected = profile == AppProfile(environment: environment) ? environment : [:]
        self.init(
            profile: profile,
            statePath: selected["OPENCLAW_STATE_DIR"]?.nonEmpty,
            configPath: selected["OPENCLAW_CONFIG_PATH"]?.nonEmpty)
    }

    private init(profile: AppProfile, statePath: String?, configPath: String?) {
        self.stateDirectory = statePath.map { URL(fileURLWithPath: $0, isDirectory: true) }
            ?? profile.stateDirectoryURL()
        self.config = configPath.map { URL(fileURLWithPath: $0) }
            ?? self.stateDirectory.appendingPathComponent("openclaw.json")
    }

    static var current: Self {
        Self(
            profile: .current,
            statePath: OpenClawEnv.path("OPENCLAW_STATE_DIR"),
            configPath: OpenClawEnv.path("OPENCLAW_CONFIG_PATH"))
    }

    static var stateDirURL: URL {
        self.current.stateDirectory
    }

    static var configURL: URL {
        self.current.config
    }

    func usesServicePaths(for profile: AppProfile) -> Bool {
        let standard = Self(profile: profile, statePath: nil, configPath: nil)
        func resolvedPath(_ url: URL) -> String {
            url.resolvingSymlinksInPath().standardizedFileURL.path
        }
        // Relative includes follow the selected file's parent, even when the file is a symlink.
        return resolvedPath(self.stateDirectory) == resolvedPath(standard.stateDirectory) &&
            resolvedPath(self.config.deletingLastPathComponent()) ==
            resolvedPath(standard.config.deletingLastPathComponent()) &&
            resolvedPath(self.config) == resolvedPath(standard.config)
    }
}
