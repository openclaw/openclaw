import Foundation

final class ConfigFileWatcher: @unchecked Sendable {
    private let watcher: CoalescingFSEventsWatcher

    init(url: URL, onChange: @escaping () -> Void) {
        let watchedDirPath = url.deletingLastPathComponent().path
        let targetPath = url.path
        let targetName = url.lastPathComponent
        self.watcher = CoalescingFSEventsWatcher(
            paths: [watchedDirPath],
            queue: DispatchQueue(label: "ai.openclaw.configwatcher"),
            shouldNotify: { path, _ in
                path == targetPath || path.hasSuffix("/\(targetName)") || path == watchedDirPath
            },
            onChange: onChange)
    }

    func start() {
        self.watcher.start()
    }

    func stop() {
        self.watcher.stop()
    }
}
