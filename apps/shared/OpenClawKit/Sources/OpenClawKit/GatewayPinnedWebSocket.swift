#if canImport(CFNetwork)
import CFNetwork
#endif
import Foundation
import Network
import os

final class GatewayPinnedWebSocket: WebSocketRequestSending, Sendable {
    private let upgrade = OSAllocatedUnfairLock<HTTPURLResponse?>(initialState: nil)
    var response: URLResponse? {
        self.upgrade.withLock { $0 }
    }

    private let connection: NWConnection?
    private let queue = DispatchQueue(label: "ai.openclaw.gateway.socket")

    init(request: URLRequest, parameters: (URL) -> NWParameters) {
        guard let url = request.url, url.scheme?.lowercased() == "wss", url.host != nil else {
            self.connection = nil
            return
        }
        let options = NWProtocolWebSocket.Options()
        options.autoReplyPing = true
        options.maximumMessageSize = 16 * 1024 * 1024
        options.setAdditionalHeaders((request.allHTTPHeaderFields ?? [:]).map { ($0.key, $0.value) })
        let stack = parameters(url)
        #if canImport(CFNetwork)
        let observer = NWProtocolFramer.Options(definition: .init(implementation: GatewayUpgradeObserver.self))
        observer["response"] = { [upgrade = self.upgrade] (message: CFHTTPMessage) in
            let response = GatewayPinnedHTTP.response(message, url: url)
            upgrade.withLock { $0 = response }
        }
        stack.defaultProtocolStack.applicationProtocols.insert(observer, at: 0)
        #endif
        stack.defaultProtocolStack.applicationProtocols.insert(options, at: 0)
        self.connection = NWConnection(to: .url(url), using: stack)
    }

    var state: URLSessionTask.State {
        guard let connection else { return .completed }
        switch connection.state {
        case .setup: return .suspended
        case .cancelled, .failed: return .completed
        default: return .running
        }
    }

    func resume() {
        self.connection?.startGateway(queue: self.queue)
    }

    func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        guard let connection else { return }
        guard connection.state == .ready,
              let code = try? NWProtocolWebSocket.CloseCode(rawValue: UInt16(closeCode.rawValue))
        else {
            connection.forceCancel()
            return
        }
        let close = NWProtocolWebSocket.Metadata(opcode: .close)
        close.closeCode = code
        let context = NWConnection.ContentContext(identifier: "close", isFinal: true, metadata: [close])
        connection.send(content: reason, contentContext: context, completion: .contentProcessed { _ in
            connection.cancel()
        })
    }

    func send(_ message: URLSessionWebSocketTask.Message) async throws {
        try await self.sendRequest(message, lifetime: WebSocketRequestLifetime())
    }

    func sendRequest(_ message: URLSessionWebSocketTask.Message, lifetime: WebSocketRequestLifetime) async throws {
        let data: Data
        let opcode: NWProtocolWebSocket.Opcode
        switch message {
        case let .string(text):
            data = Data(text.utf8)
            opcode = .text
        case let .data(bytes):
            data = bytes
            opcode = .binary
        @unknown default:
            throw URLError(.unsupportedURL)
        }
        guard let connection else { throw URLError(.badURL) }
        let context = NWConnection.ContentContext(
            identifier: "message", metadata: [NWProtocolWebSocket.Metadata(opcode: opcode)])
        try await connection.sendGatewayData(data, context: context, lifetime: lifetime)
    }

    func sendPing(pongReceiveHandler: @escaping @Sendable (Error?) -> Void) {
        guard let connection else { return pongReceiveHandler(URLError(.badURL)) }
        let ping = NWProtocolWebSocket.Metadata(opcode: .ping)
        ping.setPongHandler(self.queue) { pongReceiveHandler($0) }
        let context = NWConnection.ContentContext(identifier: "ping", metadata: [ping])
        connection.send(content: nil, contentContext: context, completion: .contentProcessed { error in
            if let error { pongReceiveHandler(error) }
        })
    }

    func receive() async throws -> URLSessionWebSocketTask.Message {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                self.receive { continuation.resume(with: $0) }
            }
        } onCancel: {
            self.connection?.forceCancel()
        }
    }

    func receive(completionHandler: @escaping @Sendable (Result<URLSessionWebSocketTask.Message, Error>) -> Void) {
        guard let connection else { return completionHandler(.failure(URLError(.badURL))) }
        connection.receiveMessage { data, context, _, error in
            let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition)
                as? NWProtocolWebSocket.Metadata
            guard error == nil, let metadata else {
                return completionHandler(.failure(URLError(.networkConnectionLost)))
            }
            switch metadata.opcode {
            case .ping, .pong:
                self.receive(completionHandler: completionHandler)
            case .text:
                guard let text = String(data: data ?? Data(), encoding: .utf8) else {
                    return completionHandler(.failure(URLError(.cannotDecodeContentData)))
                }
                completionHandler(.success(.string(text)))
            case .binary:
                completionHandler(.success(.data(data ?? Data())))
            default:
                completionHandler(.failure(URLError(.networkConnectionLost)))
            }
        }
    }
}

extension NWConnection {
    func startGateway(queue: DispatchQueue) {
        self.stateUpdateHandler = { [weak self] state in
            switch state {
            case .failed, .waiting(.tls):
                self?.forceCancel()
            default:
                break
            }
        }
        self.start(queue: queue)
    }

    func sendGatewayData(
        _ data: Data,
        context: ContentContext = .defaultMessage,
        lifetime: WebSocketRequestLifetime? = nil) async throws
    {
        try Task.checkCancellation()
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            func enqueue() {
                self.send(content: data, contentContext: context, completion: .contentProcessed { error in
                    ThrowingContinuationSupport.resumeVoid(continuation, error: error)
                })
            }
            guard let lifetime else { return enqueue() }
            if !lifetime.performIfActive(enqueue, onFinish: {}) {
                continuation.resume(throwing: CancellationError())
            }
        }
    }
}

#if canImport(CFNetwork)
/// NWProtocolWebSocket exposes only accept/reject. Peek at the upgrade for proxy diagnostics,
/// leaving the original bytes and all subsequent frames to the system WebSocket implementation.
private final class GatewayUpgradeObserver: NWProtocolFramerImplementation {
    static let label = "Gateway upgrade"
    private let capture: ((CFHTTPMessage) -> Void)?
    private let header = CFHTTPMessageCreateEmpty(nil, false).takeRetainedValue()
    private var observed = 0

    init(framer: NWProtocolFramer.Instance) {
        self.capture = framer.options["response"] as? (CFHTTPMessage) -> Void
    }

    func start(framer: NWProtocolFramer.Instance) -> NWProtocolFramer.StartResult {
        framer.passThroughOutput()
        return .ready
    }

    func handleInput(framer: NWProtocolFramer.Instance) -> Int {
        while true {
            var length = 0
            var parsed = false
            _ = framer.parseInput(minimumIncompleteLength: 1, maximumLength: 16 * 1024) { bytes, _ in
                guard let bytes, let base = bytes.bindMemory(to: UInt8.self).baseAddress else { return 0 }
                length = bytes.count
                parsed = CFHTTPMessageAppendBytes(self.header, base, length)
                return 0
            }
            guard length > 0 else { return 1 }
            self.observed += length
            let complete = CFHTTPMessageIsHeaderComplete(self.header)
            if complete { self.capture?(self.header) }
            let message = NWProtocolFramer.Message(instance: framer)
            guard framer.deliverInputNoCopy(length: length, message: message, isComplete: false) else { return 0 }
            if complete || !parsed || self.observed >= 128 * 1024 {
                framer.passThroughInput()
                return 0
            }
        }
    }

    func handleOutput(
        framer _: NWProtocolFramer.Instance,
        message _: NWProtocolFramer.Message,
        messageLength _: Int,
        isComplete _: Bool) {}
    func wakeup(framer _: NWProtocolFramer.Instance) {}
    func stop(framer _: NWProtocolFramer.Instance) -> Bool {
        true
    }

    func cleanup(framer _: NWProtocolFramer.Instance) {}
}
#endif
