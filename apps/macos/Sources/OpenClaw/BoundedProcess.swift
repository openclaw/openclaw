import Darwin
import Foundation
import Subprocess

enum BoundedProcessError: Error {
    case timedOut
}

struct BoundedProcessResult: Sendable {
    var output: Data
    var terminationStatus: Int32
    var errorOutput = Data()
}

enum BoundedProcess {
    private static let outputLimit = 64 * 1024

    private struct Completion: Sendable {
        var timedOut: Bool
        var inputError: POSIXError?
    }

    static func run(
        path: String,
        arguments: [String],
        environment: [String: String]? = nil,
        workingDirectory: String? = nil,
        input: Data? = nil,
        outputLimit: Int = Self.outputLimit,
        standardError: some ErrorOutputProtocol = .combinedWithOutput,
        whileRunning: @escaping @Sendable (ChildProcessExit) async throws -> Void = { _ in },
        timeout: TimeInterval) async throws -> BoundedProcessResult
    {
        let inputPipe = try input.map(InputPipe.init)
        defer { inputPipe?.close() }
        let result = if let inputPipe {
            try await self.execute(
                path: path,
                arguments: arguments,
                environment: environment,
                workingDirectory: workingDirectory,
                input: .fileDescriptor(
                    .init(rawValue: inputPipe.reader.fileDescriptor),
                    closeAfterSpawningProcess: false),
                inputPipe: inputPipe,
                outputLimit: outputLimit,
                standardError: standardError,
                whileRunning: whileRunning,
                timeout: timeout)
        } else {
            try await self.execute(
                path: path,
                arguments: arguments,
                environment: environment,
                workingDirectory: workingDirectory,
                input: .none,
                outputLimit: outputLimit,
                standardError: standardError,
                whileRunning: whileRunning,
                timeout: timeout)
        }
        return self.result(result)
    }

    static func runCapturingError(
        path: String,
        arguments: [String],
        environment: [String: String],
        input: Data,
        outputLimit: Int,
        qualityOfService: PlatformOptions.QualityOfService,
        timeout: TimeInterval) async throws -> BoundedProcessResult
    {
        let inputPipe = try InputPipe(input)
        defer { inputPipe.close() }
        let result = try await self.execute(
            path: path,
            arguments: arguments,
            environment: environment,
            input: .fileDescriptor(.init(rawValue: inputPipe.reader.fileDescriptor), closeAfterSpawningProcess: false),
            inputPipe: inputPipe,
            outputLimit: outputLimit,
            standardError: .bytes(limit: 64 * 1024),
            qualityOfService: qualityOfService,
            timeout: timeout)
        var captured = self.result(result)
        captured.errorOutput = Data(result.standardError)
        return captured
    }

    private static func execute<StandardError: ErrorOutputProtocol>(
        path: String,
        arguments: [String],
        environment: [String: String]? = nil,
        workingDirectory: String? = nil,
        input: some InputProtocol,
        inputPipe: InputPipe? = nil,
        outputLimit: Int = Self.outputLimit,
        standardError: StandardError,
        qualityOfService: PlatformOptions.QualityOfService = .utility,
        whileRunning: @escaping @Sendable (ChildProcessExit) async throws -> Void = { _ in },
        timeout: TimeInterval) async throws -> ExecutionResult<Completion, BytesOutput, StandardError>
    {
        precondition(timeout > 0)
        var platformOptions = PlatformOptions()
        platformOptions.qualityOfService = qualityOfService
        platformOptions.createSession = true
        platformOptions.teardownSequence = [
            .send(
                signal: .kill,
                toProcessGroup: true,
                allowedDurationToNextStep: .zero),
        ]
        let configuration = Configuration(
            executable: .path(.init(path)),
            arguments: Arguments(arguments),
            environment: environment.map(ManagedProcess.environment(from:)) ?? .inherit,
            workingDirectory: workingDirectory.map { .init($0) },
            platformOptions: platformOptions)
        let executionResult = try await Subprocess.run(
            configuration,
            input: input,
            output: .bytes(limit: outputLimit),
            error: standardError)
        { execution in
            try? inputPipe?.reader.close()
            async let inputError: POSIXError? = {
                let error = await inputPipe?.write()
                if error != nil { try? execution.send(signal: .kill, toProcessGroup: true) }
                return error
            }()
            let exitSignal = ChildProcessExit(
                processIdentifier: pid_t(execution.processIdentifier.value))
            let timedOut = try await withThrowingTaskGroup(of: Bool?.self) { group in
                group.addTask {
                    let deadline = await exitSignal.wait(timeout: timeout)
                    try Task.checkCancellation()
                    // Terminate before joining the observer: its callback may be awaiting a busy UI actor.
                    let timedOut = deadline == .timedOut && !exitSignal.hasExited()
                    if timedOut {
                        try? execution.send(signal: .terminate, toProcessGroup: true)
                        let grace = AppTimeouts.milliseconds("macos.process.terminateGrace", default: 100)
                        try? await Task.sleep(for: .milliseconds(grace))
                    }
                    // The body still owns the unreaped leader, so its process-group ID cannot be reused.
                    try? execution.send(signal: .kill, toProcessGroup: true)
                    return timedOut
                }
                group.addTask {
                    try await whileRunning(exitSignal)
                    return nil
                }
                defer { group.cancelAll() }
                for try await outcome in group {
                    if let outcome { return outcome }
                }
                throw CancellationError()
            }
            inputPipe?.cancel()
            let error = await inputError
            try Task.checkCancellation()
            return Completion(timedOut: timedOut, inputError: error)
        }

        if executionResult.closureResult.timedOut {
            throw BoundedProcessError.timedOut
        }
        if let error = executionResult.closureResult.inputError { throw error }
        return executionResult
    }

    private static func result(
        _ executionResult: ExecutionResult<Completion, BytesOutput, some ErrorOutputProtocol>) -> BoundedProcessResult
    {
        let data = Data(executionResult.standardOutput)
        let terminationStatus = switch executionResult.terminationStatus {
        case let .exited(code), let .signaled(code):
            Int32(code)
        }
        return BoundedProcessResult(output: data, terminationStatus: terminationStatus)
    }
}

/// The dependency's array input creates an inaccessible pipe without F_SETNOSIGPIPE.
/// Own this pipe so a helper closing stdin returns EPIPE instead of terminating the app.
private final class InputPipe: @unchecked Sendable {
    let reader: FileHandle
    private let writer: FileHandle
    private let data: DispatchData
    private let queue = DispatchQueue(label: "ai.openclaw.bounded-process.input")
    // Mutable writer state is confined to queue; DispatchIO's cleanup returns descriptor ownership.
    private var channel: DispatchIO?
    private var cancelled = false
    private var writeError: Int32 = 0

    init(_ data: Data) throws {
        let pipe = Pipe()
        self.reader = pipe.fileHandleForReading
        self.writer = pipe.fileHandleForWriting
        self.data = data.withUnsafeBytes { DispatchData(bytes: $0) }
        guard self.writer.disableSIGPIPE(),
              fcntl(self.reader.fileDescriptor, F_SETFD, FD_CLOEXEC) != -1,
              fcntl(self.writer.fileDescriptor, F_SETFD, FD_CLOEXEC) != -1
        else {
            let error = POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
            try? self.reader.close()
            try? self.writer.close()
            throw error
        }
    }

    func write() async -> POSIXError? {
        await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                self.queue.async {
                    if self.data.isEmpty {
                        try? self.writer.close()
                        continuation.resume(returning: nil)
                        return
                    }
                    guard !self.cancelled else {
                        continuation.resume(returning: POSIXError(.ECANCELED))
                        return
                    }
                    let channel = DispatchIO(
                        type: .stream,
                        fileDescriptor: self.writer.fileDescriptor,
                        queue: self.queue)
                    { error in
                        try? self.writer.close()
                        self.channel = nil
                        let code = self.writeError == 0 ? error : self.writeError
                        let error = code == 0 ? nil : POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
                        continuation.resume(returning: error)
                    }
                    self.channel = channel
                    channel.write(offset: 0, data: self.data, queue: self.queue) { done, remaining, error in
                        guard done else { return }
                        self.writeError = error == ECANCELED && remaining?.isEmpty == true ? 0 : error
                        channel.close()
                    }
                }
            }
        } onCancel: {
            self.cancel()
        }
    }

    func cancel() {
        self.queue.async {
            self.cancelled = true
            self.channel?.close(flags: .stop)
        }
    }

    func close() {
        try? self.reader.close()
        self.queue.sync { try? self.writer.close() }
    }
}
