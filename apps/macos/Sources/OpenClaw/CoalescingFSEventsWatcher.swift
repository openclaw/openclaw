import CoreServices
import Foundation

final class CoalescingFSEventsWatcher: @unchecked Sendable {
    private final class StreamContext {
        weak var watcher: CoalescingFSEventsWatcher?

        init(watcher: CoalescingFSEventsWatcher) {
            self.watcher = watcher
        }
    }

    private let queue: DispatchQueue
    private let queueKey = DispatchSpecificKey<UInt8>()
    // Stream lifecycle and pending notifications belong to the event queue.
    private var stream: FSEventStreamRef?
    private var pending: DispatchWorkItem?

    typealias EventFilter = @Sendable (_ path: String, _ mustScanSubdirectories: Bool) -> Bool

    private let paths: [String]
    private let shouldNotify: EventFilter?
    private let onChange: () -> Void
    private let coalesceDelay: TimeInterval

    init(
        paths: [String],
        queue: DispatchQueue,
        coalesceDelay: TimeInterval = 0.12,
        shouldNotify: EventFilter? = nil,
        onChange: @escaping () -> Void)
    {
        self.paths = paths
        self.queue = queue
        self.coalesceDelay = coalesceDelay
        self.shouldNotify = shouldNotify
        self.onChange = onChange
        self.queue.setSpecific(key: self.queueKey, value: 1)
    }

    deinit {
        self.stop()
        self.queue.setSpecific(key: self.queueKey, value: nil)
    }

    @discardableResult
    func start() -> Bool {
        self.onQueue {
            self.startStream()
            return self.stream != nil
        }
    }

    func stop() {
        self.onQueue {
            self.pending?.cancel()
            self.pending = nil
            guard let stream = self.stream else { return }
            self.stream = nil
            FSEventStreamStop(stream)
            FSEventStreamInvalidate(stream)
            FSEventStreamRelease(stream)
        }
    }

    private func onQueue<T>(_ action: () -> T) -> T {
        // A callback can stop or release its watcher on this same queue.
        if DispatchQueue.getSpecific(key: self.queueKey) != nil {
            action()
        } else {
            self.queue.sync(execute: action)
        }
    }

    private func startStream() {
        guard self.stream == nil else { return }

        let streamContext = StreamContext(watcher: self)
        let retainedContext = Unmanaged.passRetained(streamContext)
        var context = FSEventStreamContext(
            version: 0,
            info: retainedContext.toOpaque(),
            retain: nil,
            release: { pointer in
                guard let pointer else { return }
                Unmanaged<StreamContext>.fromOpaque(pointer).release()
            },
            copyDescription: nil)

        let paths = self.paths as CFArray
        let flags = FSEventStreamCreateFlags(
            kFSEventStreamCreateFlagFileEvents |
                kFSEventStreamCreateFlagWatchRoot |
                kFSEventStreamCreateFlagUseCFTypes |
                kFSEventStreamCreateFlagNoDefer)

        guard let stream = FSEventStreamCreate(
            kCFAllocatorDefault,
            Self.callback,
            &context,
            paths,
            FSEventStreamEventId(kFSEventStreamEventIdSinceNow),
            0.05,
            flags)
        else {
            retainedContext.release()
            return
        }

        self.stream = stream
        FSEventStreamSetDispatchQueue(stream, self.queue)
        if FSEventStreamStart(stream) == false {
            self.stream = nil
            FSEventStreamInvalidate(stream)
            FSEventStreamRelease(stream)
        }
    }
}

extension CoalescingFSEventsWatcher {
    private static let callback: FSEventStreamCallback = { _, info, numEvents, eventPaths, eventFlags, _ in
        guard let info else { return }
        let context = Unmanaged<StreamContext>.fromOpaque(info).takeUnretainedValue()
        context.watcher?.handleEvents(
            numEvents: numEvents,
            eventPaths: eventPaths,
            eventFlags: eventFlags)
    }

    private func handleEvents(
        numEvents: Int,
        eventPaths: UnsafeMutableRawPointer,
        eventFlags: UnsafePointer<FSEventStreamEventFlags>)
    {
        guard self.stream != nil, numEvents > 0, self.pending == nil else { return }
        if let shouldNotify {
            let paths = unsafeBitCast(eventPaths, to: NSArray.self)
            let invalidateRoot = UInt32(
                kFSEventStreamEventFlagUserDropped | kFSEventStreamEventFlagKernelDropped |
                    kFSEventStreamEventFlagRootChanged)
            let relevant = (0..<numEvents).contains { index in
                let flags = eventFlags[index]
                // Lost events and a moved watch root both require checking the watched path.
                if flags & invalidateRoot != 0 { return true }
                guard let path = paths[index] as? String else { return true }
                return shouldNotify(path, flags & UInt32(kFSEventStreamEventFlagMustScanSubDirs) != 0)
            }
            guard relevant else { return }
        }

        let notification = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.pending = nil
            self.onChange()
        }
        self.pending = notification
        self.queue.asyncAfter(deadline: .now() + self.coalesceDelay, execute: notification)
    }
}
