import Darwin
import Foundation
import Testing
@testable import OpenClaw

@Suite(.testWaitLimit)
struct BoundedProcessInputTests {
    @Test(arguments: [false, true])
    func `closed input does not terminate the caller`(capturingError: Bool) async {
        await #expect(processExitsWith: .success) { [capturingError] in
            signal(SIGPIPE, SIG_DFL)
            let input = Data(repeating: 65, count: 1024 * 1024)
            do {
                if capturingError {
                    _ = try await BoundedProcess.runCapturingError(
                        path: "/bin/sh",
                        arguments: ["-c", "exec 0<&-; /bin/sleep 1"],
                        environment: ["PATH": "/usr/bin:/bin"],
                        input: input,
                        outputLimit: 4096,
                        qualityOfService: .userInitiated,
                        timeout: 5)
                } else {
                    _ = try await BoundedProcess.run(
                        path: "/bin/sh",
                        arguments: ["-c", "exec 0<&-; /bin/sleep 1"],
                        input: input,
                        timeout: 5)
                }
            } catch let error as POSIXError where error.code == .EPIPE {
                return
            } catch {}
            exit(1)
        }
    }

    @Test(arguments: [0, 1024 * 1024])
    func `round trips input and closes EOF`(byteCount: Int) async throws {
        let input = Data(repeating: 65, count: byteCount)
        let result = try await BoundedProcess.runCapturingError(
            path: "/bin/sh",
            arguments: ["-c", "/bin/cat; printf diagnostic >&2"],
            environment: ["PATH": "/usr/bin:/bin"],
            input: input,
            outputLimit: byteCount + 1,
            qualityOfService: .userInitiated,
            timeout: 10)
        #expect(result.terminationStatus == 0)
        #expect(result.output == input)
        #expect(result.errorOutput == Data("diagnostic".utf8))
    }

    @Test(arguments: [false, true])
    func `empty input succeeds when the helper exits immediately`(capturingError: Bool) async throws {
        for _ in 0..<8 {
            let result = if capturingError {
                try await BoundedProcess.runCapturingError(
                    path: "/usr/bin/true",
                    arguments: [],
                    environment: ["PATH": "/usr/bin:/bin"],
                    input: Data(),
                    outputLimit: 4096,
                    qualityOfService: .userInitiated,
                    timeout: 10)
            } else {
                try await BoundedProcess.run(path: "/usr/bin/true", arguments: [], input: Data(), timeout: 10)
            }
            #expect(result.terminationStatus == 0)
            #expect(result.output.isEmpty)
        }
    }

    @Test func `complete input succeeds when the helper exits without waiting for EOF`() async throws {
        for _ in 0..<8 {
            let result = try await BoundedProcess.run(
                path: "/bin/sh",
                arguments: ["-c", "IFS= read -r line; printf %s \"$line\""],
                input: Data("complete\n".utf8),
                timeout: 10)
            #expect(result.terminationStatus == 0)
            #expect(result.output == Data("complete".utf8))
        }
    }

    @Test func `timeout wins over interrupted input`() async {
        await #expect(throws: BoundedProcessError.self) {
            try await BoundedProcess.run(
                path: "/bin/sleep",
                arguments: ["30"],
                input: Data(repeating: 65, count: 1024 * 1024),
                timeout: 0.1)
        }
    }

    @Test func `cancellation stops backpressured input`() async throws {
        let started = AsyncStream.makeStream(of: ChildProcessExit.self)
        let operation = Task {
            defer { started.continuation.finish() }
            return try await BoundedProcess.run(
                path: "/bin/sleep",
                arguments: ["30"],
                input: Data(repeating: 65, count: 1024 * 1024),
                whileRunning: { process in started.continuation.yield(process) },
                timeout: 30)
        }
        defer { operation.cancel() }
        var iterator = started.stream.makeAsyncIterator()
        let process = try #require(await iterator.next())
        operation.cancel()
        await #expect(throws: CancellationError.self) { try await operation.value }
        #expect(!process.isRunning)
    }

    @Test func `spawn failure closes input descriptors`() async {
        await #expect(processExitsWith: .success) {
            func openDescriptors() -> Int {
                (0..<1024).filter { fcntl(Int32($0), F_GETFD) != -1 }.count
            }
            _ = try? await BoundedProcess.run(path: "/openclaw-test/missing-executable", arguments: [], timeout: 1)
            let before = openDescriptors()
            for _ in 0..<10 {
                do {
                    _ = try await BoundedProcess.run(
                        path: "/openclaw-test/missing-executable",
                        arguments: [],
                        input: Data("input".utf8),
                        timeout: 1)
                    exit(1)
                } catch {}
            }
            exit(openDescriptors() == before ? 0 : 1)
        }
    }
}
