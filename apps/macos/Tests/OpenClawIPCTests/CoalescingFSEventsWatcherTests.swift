import Foundation
import os
import Testing
@testable import OpenClaw

@Suite(.testWaitLimit)
struct CoalescingFSEventsWatcherTests {
    @Test(arguments: [false, true])
    func `stop discards coalesced events and a new stream can notify`(restartImmediately: Bool) async throws {
        let dir = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appendingPathComponent("watched.txt")
        let accepted = AsyncTestGate()
        let delivered = AsyncTestGate()
        let releaseFirstEvent = DispatchSemaphore(value: 0)
        let holdFirstEvent = OSAllocatedUnfairLock(initialState: true)
        let pastDeadline = AsyncTestGate()
        let queue = DispatchQueue(label: "ai.openclaw.tests.coalescing-watcher")
        let notifications = OSAllocatedUnfairLock(initialState: 0)
        let enabled = OSAllocatedUnfairLock(initialState: true)
        let watcher = CoalescingFSEventsWatcher(
            paths: [dir.path],
            queue: queue,
            coalesceDelay: 1,
            shouldNotify: { path, _ in
                guard enabled.withLock({ $0 }), path.hasSuffix("/watched.txt") else { return false }
                let hold = holdFirstEvent.withLock { first in
                    let hold = first
                    first = false
                    return hold
                }
                if hold {
                    accepted.open()
                    releaseFirstEvent.wait()
                }
                return true
            },
            onChange: {
                notifications.withLock { $0 += 1 }
                delivered.open()
            })
        watcher.start()
        defer {
            releaseFirstEvent.signal()
            watcher.stop()
        }
        try "first".write(to: file, atomically: false, encoding: .utf8)
        try await accepted.wait("accepted file event")
        let sawEvent = !Task.isCancelled
        try #require(sawEvent)
        #expect(notifications.withLock { $0 } == 0)

        // Queue stop before the handler resumes and schedules its pending notification.
        queue.async {
            watcher.stop()
            enabled.withLock { $0 = false }
            if restartImmediately {
                watcher.start()
            }
            queue.asyncAfter(deadline: .now() + 1.2) { pastDeadline.open() }
        }
        releaseFirstEvent.signal()
        try await pastDeadline.wait("old stream coalescing deadline")
        #expect(notifications.withLock { $0 } == 0)

        if !restartImmediately {
            watcher.start()
        }
        enabled.withLock { $0 = true }
        try "second write".write(to: file, atomically: false, encoding: .utf8)
        try await delivered.wait("coalesced notification")
        let sawNotification = !Task.isCancelled
        #expect(sawNotification)
    }

    @Test func `a started stream does not retain its watcher`() async throws {
        let dir = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: dir) }
        var watcher: CoalescingFSEventsWatcher? = CoalescingFSEventsWatcher(
            paths: [dir.path],
            queue: DispatchQueue(label: "ai.openclaw.tests.watcher-lifetime"),
            onChange: {})
        weak var releasedWatcher = watcher
        watcher?.start()
        watcher = nil
        defer { releasedWatcher?.stop() }
        try await TestWait.state("released file watcher") { releasedWatcher == nil }
        #expect(releasedWatcher == nil)
    }
}
