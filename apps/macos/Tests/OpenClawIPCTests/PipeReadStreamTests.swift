import Darwin
import Foundation
import Testing
@testable import OpenClaw

struct PipeReadStreamTests {
    @Test func `cancelled finish still joins reader cleanup`() async throws {
        let pipe = Pipe()
        let probe = PipeReadProbe()
        let entered = DispatchSemaphore(value: 0)
        let release = DispatchSemaphore(value: 0)
        let started = DispatchSemaphore(value: 0)
        let cancelledWaiterMayEnter = DispatchSemaphore(value: 0)
        let joined = DispatchSemaphore(value: 0)
        let reader = try PipeReadStream(
            handle: pipe.fileHandleForReading,
            onData: { data in
                probe.append(data)
                entered.signal()
                release.wait()
            },
            onClose: { probe.finish() })
        defer {
            release.signal()
            reader.close()
            try? pipe.fileHandleForWriting.close()
        }
        try pipe.fileHandleForReading.close()
        try pipe.fileHandleForWriting.write(contentsOf: Data("first".utf8))
        try #require(await Self.waitForSignal(entered))
        let waiters = (0..<2).map { index in
            Task {
                if index == 0 {
                    try #require(await Self.waitForSignal(cancelledWaiterMayEnter))
                }
                #expect(Task.isCancelled == (index == 0))
                started.signal()
                await reader.finish()
                joined.signal()
            }
        }
        waiters[0].cancel()
        cancelledWaiterMayEnter.signal()
        for _ in waiters {
            try #require(await Self.waitForSignal(started))
        }
        try #require(await !Self.waitForSignal(joined, timeout: 0.1))
        release.signal()
        for _ in waiters {
            try #require(await Self.waitForSignal(joined, timeout: 30))
        }
        for waiter in waiters {
            try await waiter.value
        }
        #expect(probe.finishCount == 1)
    }

    private static func waitForSignal(_ signal: DispatchSemaphore, timeout: TimeInterval = 2) async -> Bool {
        await withCheckedContinuation { continuation in
            DispatchQueue.global().async {
                continuation.resume(returning: signal.wait(timeout: .now() + timeout) == .success)
            }
        }
    }

    @Test func `finish drains only the pending bytes while the writer stays open`() async throws {
        var descriptors: [Int32] = [-1, -1]
        let created = socketpair(AF_UNIX, SOCK_STREAM, 0, &descriptors)
        try #require(created == 0)
        let input = FileHandle(fileDescriptor: descriptors[0], closeOnDealloc: true)
        let output = FileHandle(fileDescriptor: descriptors[1], closeOnDealloc: true)
        defer { try? output.close() }
        var readEventThreshold: Int32 = 8
        let configured = setsockopt(
            input.fileDescriptor, SOL_SOCKET, SO_RCVLOWAT,
            &readEventThreshold, socklen_t(MemoryLayout<Int32>.size))
        try #require(configured == 0)

        let probe = PipeReadProbe()
        let reader = try PipeReadStream(
            handle: input,
            maximumChunkBytes: 1,
            onData: { bytes in
                probe.append(bytes)
                if bytes.first == 1 {
                    do {
                        try output.write(contentsOf: Data([4]))
                    } catch {
                        Issue.record(error)
                    }
                }
            },
            onClose: { probe.finish() })
        defer { reader.close() }

        try output.write(contentsOf: Data([1, 2, 3]))
        let joined = DispatchSemaphore(value: 0)
        let closing = Task {
            await reader.finish()
            joined.signal()
        }
        try #require(await Self.waitForSignal(joined, timeout: 30))
        await closing.value

        #expect(probe.contents == Data([1, 2, 3]))
        #expect(probe.chunkSizes == [1, 1, 1])
        #expect(probe.finishCount == 1)
        var remaining = [UInt8](repeating: 0, count: 4)
        let count = remaining.withUnsafeMutableBytes {
            Darwin.recv(input.fileDescriptor, $0.baseAddress, $0.count, MSG_DONTWAIT)
        }
        #expect(count == 1)
        #expect(remaining[0] == 4)
    }

    @Test func `reader drains large child output in bounded chunks before closing`() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let payload = Data((0..<200_003).map { UInt8(truncatingIfNeeded: $0) })
        try payload.write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let pipe = Pipe()
        let probe = PipeReadProbe()
        let reader = try PipeReadStream(
            handle: pipe.fileHandleForReading,
            maximumChunkBytes: 4096,
            onData: { probe.append($0) },
            onClose: { probe.finish() })
        let child = Process()
        child.executableURL = URL(fileURLWithPath: "/bin/cat")
        child.arguments = [file.path]
        child.standardOutput = pipe
        child.standardError = FileHandle.nullDevice
        try child.run()
        defer {
            reader.close()
            try? pipe.fileHandleForReading.close()
            if child.isRunning {
                child.terminate()
            }
            child.waitUntilExit()
        }

        let closed = probe.finished.wait(timeout: .now() + 3) == .success
        #expect(closed)
        if !closed {
            child.terminate()
        }
        child.waitUntilExit()
        reader.close()

        #expect(child.terminationStatus == 0)
        #expect(probe.contents == payload)
        #expect(probe.chunkSizes.count > 1)
        #expect(probe.chunkSizes.allSatisfy { $0 > 0 && $0 <= 4096 })
        #expect(probe.finishCount == 1)
    }

    @Test(arguments: [false, true])
    func `reader survives original handle closure and releases its own descriptor`(dropOwner: Bool) throws {
        let pipe = Pipe()
        let probe = PipeReadProbe()
        var reader: PipeReadStream? = try PipeReadStream(
            handle: pipe.fileHandleForReading,
            onData: { probe.append($0) },
            onClose: { probe.finish() })
        defer {
            reader?.close()
            try? pipe.fileHandleForWriting.close()
        }
        #expect(pipe.fileHandleForWriting.disableSIGPIPE())
        try pipe.fileHandleForReading.close()
        try pipe.fileHandleForWriting.write(contentsOf: Data("still streaming".utf8))
        #expect(probe.received.wait(timeout: .now() + 2) == .success)
        #expect(probe.contents == Data("still streaming".utf8))

        let deadline = DispatchTime.now() + 2
        if dropOwner {
            reader = nil
        } else {
            reader?.close()
            reader?.close()
        }
        let closed = probe.finished.wait(timeout: deadline) == .success
        #expect(closed)

        var byte: UInt8 = 0
        var written: Int
        var writeError: Int32
        repeat {
            written = Darwin.write(pipe.fileHandleForWriting.fileDescriptor, &byte, 1)
            writeError = errno
            if written == -1 { break }
            Thread.sleep(forTimeInterval: 0.001)
        } while DispatchTime.now() < deadline
        #expect(written == -1)
        #expect(writeError == EPIPE)
        #expect(probe.finishCount == 1)
    }
}

private final class PipeReadProbe: @unchecked Sendable {
    let received = DispatchSemaphore(value: 0)
    let finished = DispatchSemaphore(value: 0)
    private let lock = NSLock()
    private var data = Data()
    private var sizes: [Int] = []
    private var closes = 0

    var contents: Data {
        self.lock.withLock { self.data }
    }

    var chunkSizes: [Int] {
        self.lock.withLock { self.sizes }
    }

    var finishCount: Int {
        self.lock.withLock { self.closes }
    }

    func append(_ chunk: Data) {
        self.lock.withLock {
            self.data.append(chunk)
            self.sizes.append(chunk.count)
        }
        self.received.signal()
    }

    func finish() {
        self.lock.withLock { self.closes += 1 }
        self.finished.signal()
    }
}
