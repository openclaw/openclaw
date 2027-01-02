import Foundation
import OpenClawChatUI
import UIKit

final class ChatLaunchRestore: @unchecked Sendable {
    struct Result: @unchecked Sendable {
        let databases: OpenClawClientDatabases
        let snapshot: OpenClawChatLaunchSnapshot?
        let portraits: [String: UIImage]
    }

    @MainActor var snapshotTask: Task<Void, Never>?
    private let lock = NSLock()
    private let finished = DispatchSemaphore(value: 0)
    private var result: Result?

    func finish(_ result: Result?) {
        self.lock.withLock { self.result = result }
        self.finished.signal()
    }

    @MainActor
    func wait(within limit: DispatchTimeInterval) -> Result? {
        guard self.finished.wait(timeout: .now() + limit) == .success else {
            self.snapshotTask?.cancel()
            return nil
        }
        return self.lock.withLock { self.result }
    }
}

final class EarlyDatabaseHooks: @unchecked Sendable {
    private let lock = NSLock()
    private weak var appModel: NodeAppModel?

    func attach(_ appModel: NodeAppModel) {
        self.lock.withLock { self.appModel = appModel }
    }

    func isWatchAdmissionPaused(_ id: String) -> Bool {
        let model = self.lock.withLock { self.appModel }
        return model?.isWatchAdmissionPaused(gatewayID: id) ?? false
    }

    func requestWatchImportIfNeeded() -> Bool {
        guard WatchMessageLegacyDefaults.hasQueuedMessages else { return false }
        let model = self.lock.withLock { self.appModel }
        Task { @MainActor in
            guard WatchMessageLegacyDefaults.hasQueuedMessages else { return }
            _ = try? await model?.refreshWatchMessageJournal()
        }
        return true
    }
}

struct EarlyChatLaunchRestore {
    let restore: ChatLaunchRestore
    let preparation: (id: UUID, task: Task<OpenClawClientDatabases?, Never>)
    let hooks: EarlyDatabaseHooks
}
