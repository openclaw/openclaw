import Foundation
import Synchronization

public protocol WebSocketTasking: AnyObject {
    var state: URLSessionTask.State { get }
    var response: URLResponse? { get }
    func resume()
    func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?)
    func send(_ message: URLSessionWebSocketTask.Message) async throws
    func sendPing(pongReceiveHandler: @escaping @Sendable (Error?) -> Void)
    func receive() async throws -> URLSessionWebSocketTask.Message
    func receive(completionHandler: @escaping @Sendable (Result<URLSessionWebSocketTask.Message, Error>) -> Void)
}

extension WebSocketTasking {
    public var response: URLResponse? {
        nil
    }
}

extension URLSessionWebSocketTask: WebSocketTasking {}

public final class WebSocketRequestLifetime: @unchecked Sendable {
    private let lock = NSLock()
    private var finished = false
    private var onFinish: (@Sendable () -> Void)?

    public init() {}

    public func performIfActive(
        _ enqueue: () -> Void,
        onFinish: @escaping @Sendable () -> Void) -> Bool
    {
        self.lock.lock()
        defer { self.lock.unlock() }
        guard !self.finished else { return false }
        enqueue()
        self.onFinish = onFinish
        return true
    }

    public func finish() {
        self.lock.lock()
        guard !self.finished else { self.lock.unlock()
            return
        }
        self.finished = true
        let action = self.onFinish
        self.onFinish = nil
        self.lock.unlock()
        action?()
    }
}

// periphery:ignore - Native transports implement caller-owned request lifetime handling.
public protocol WebSocketRequestSending: WebSocketTasking {
    // periphery:ignore - The erased request adapter dispatches through this optional transport seam.
    func sendRequest(_ message: URLSessionWebSocketTask.Message, lifetime: WebSocketRequestLifetime) async throws
}

public struct WebSocketTaskBox: @unchecked Sendable {
    public static let pingTimeout: Duration = .seconds(10)

    public let task: any WebSocketTasking
    public init(task: any WebSocketTasking) {
        self.task = task
    }

    public var state: URLSessionTask.State {
        self.task.state
    }

    public var response: URLResponse? {
        self.task.response
    }

    public func resume() {
        self.task.resume()
    }

    public func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        self.task.cancel(with: closeCode, reason: reason)
    }

    public func send(_ message: URLSessionWebSocketTask.Message) async throws {
        try await self.task.send(message)
    }

    public func sendRequest(
        _ message: URLSessionWebSocketTask.Message,
        lifetime: WebSocketRequestLifetime) async throws
    {
        if let transport = self.task as? any WebSocketRequestSending {
            try await transport.sendRequest(message, lifetime: lifetime)
        } else {
            try await self.task.send(message)
        }
    }

    public func receive() async throws -> URLSessionWebSocketTask.Message {
        try await self.task.receive()
    }

    public func receive(
        completionHandler: @escaping @Sendable (Result<URLSessionWebSocketTask.Message, Error>) -> Void)
    {
        self.task.receive(completionHandler: completionHandler)
    }

    public func sendPing(timeout: Duration = WebSocketTaskBox.pingTimeout) async throws {
        try await self.sendPing(timeout: timeout, onLatePong: {})
    }

    func sendPing(
        timeout: Duration,
        extendIfActive: @escaping @Sendable () async -> Bool = { false },
        onLatePong: @escaping @Sendable () -> Void = {}) async throws
    {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let didResume = Mutex(false)
            let finish: @Sendable (Error?) -> Void = { error in
                let first = didResume.withLock { resumed in
                    guard !resumed else { return false }
                    resumed = true
                    return true
                }
                if first {
                    ThrowingContinuationSupport.resumeVoid(continuation, error: error)
                } else if error == nil {
                    onLatePong()
                }
            }
            let deadline = Task {
                do {
                    let limit = ContinuousClock.now + Self.pingTimeout
                    try await Task.sleep(for: timeout)
                    if timeout < Self.pingTimeout, await extendIfActive() {
                        try await Task.sleep(until: limit, clock: .continuous)
                    }
                } catch {
                    return
                }
                finish(URLError(.timedOut))
            }
            self.task.sendPing { error in
                deadline.cancel()
                finish(error)
            }
        }
    }
}

enum WebSocketGatewayRoleError: Error { case incompatibleRole }

public protocol WebSocketSessioning: AnyObject {
    var requiredGatewayRole: String? { get }
    func makeWebSocketTask(url: URL) -> WebSocketTaskBox
    func makeWebSocketTask(request: URLRequest) -> WebSocketTaskBox
}

extension WebSocketSessioning {
    public var requiredGatewayRole: String? {
        nil
    }

    public func makeWebSocketTask(request: URLRequest) -> WebSocketTaskBox {
        guard let url = request.url else { preconditionFailure("WebSocket request URL is required") }
        return self.makeWebSocketTask(url: url)
    }
}

extension URLSession: WebSocketSessioning {
    public func makeWebSocketTask(url: URL) -> WebSocketTaskBox {
        self.makeWebSocketTask(request: URLRequest(url: url))
    }

    public func makeWebSocketTask(request: URLRequest) -> WebSocketTaskBox {
        let task = self.webSocketTask(with: request)
        task.maximumMessageSize = 16 * 1024 * 1024
        return WebSocketTaskBox(task: task)
    }
}

public struct WebSocketSessionBox: @unchecked Sendable {
    public let session: any WebSocketSessioning

    public init(session: any WebSocketSessioning) {
        self.session = session
    }
}
