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
