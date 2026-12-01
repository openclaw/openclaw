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

    init(
        profile: AppProfile,
        environment: [String: String],
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser)
    {
        // A profile switch must not carry the previous profile's paths into the child.
        let selected = profile == AppProfile(environment: environment) ? environment : [:]
        self.stateDirectory = selected["OPENCLAW_STATE_DIR"]?.nonEmpty.map {
            URL(fileURLWithPath: $0, isDirectory: true)
        } ?? profile.stateDirectoryURL(homeDirectory: homeDirectory)
        self.config = selected["OPENCLAW_CONFIG_PATH"]?.nonEmpty.map { URL(fileURLWithPath: $0) }
            ?? self.stateDirectory.appendingPathComponent("openclaw.json")
    }

    static var current: Self {
        Self(profile: .current, environment: ProcessInfo.processInfo.environment)
    }

    static var stateDirURL: URL {
        self.current.stateDirectory
    }

    static var configURL: URL {
        self.current.config
    }

    func usesServicePaths(for profile: AppProfile) -> Bool {
        self.matches(Self(profile: profile, environment: [:], homeDirectory: LaunchAgentPlist.homeDirectoryURL))
    }

    private func matches(_ other: Self) -> Bool {
        func resolvedPath(_ url: URL) -> String {
            url.resolvingSymlinksInPath().standardizedFileURL.path
        }
        // Relative includes follow the selected file's parent, even when the file is a symlink.
        return resolvedPath(self.stateDirectory) == resolvedPath(other.stateDirectory) &&
            resolvedPath(self.config.deletingLastPathComponent()) ==
            resolvedPath(other.config.deletingLastPathComponent()) &&
            resolvedPath(self.config) == resolvedPath(other.config)
    }
}
