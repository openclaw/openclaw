import Foundation
import Network
import Synchronization

/// Listens on `127.0.0.1:<port>` while a sign-in page is open and keeps the first request to the page's
/// redirect path. Its reply sends the page to `callbackScheme`, which closes the web authentication session.
final class ChatModelSignInLoopback: Sendable {
    static let callbackScheme = "ai.openclaw.signin"

    private let listener: NWListener
    private let received = Mutex<String?>(nil)

    var redirect: String? {
        self.received.withLock { $0 }
    }

    init(port: UInt16, path: String) throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port) ?? .any)
        parameters.allowLocalEndpointReuse = true
        self.listener = try NWListener(using: parameters)
        self.listener.newConnectionHandler = { [weak self] connection in
            connection.start(queue: .global())
            connection.receive(minimumIncompleteLength: 1, maximumLength: 16384) { data, _, _, _ in
                let line = data.flatMap { String(bytes: $0, encoding: .utf8) }?
                    .split(whereSeparator: \.isNewline).first?.split(separator: " ") ?? []
                let response: String
                if line.count == 3, line[0] == "GET", URLComponents(string: String(line[1]))?.path == path {
                    self?.received.withLock { $0 = $0 ?? "http://127.0.0.1:\(port)\(line[1])" }
                    response = "HTTP/1.1 302 Found\r\nLocation: \(Self.callbackScheme)://done\r\n"
                } else {
                    response = "HTTP/1.1 404 Not Found\r\n"
                }
                connection.send(
                    content: Data((response + "Content-Length: 0\r\nConnection: close\r\n\r\n").utf8),
                    completion: .contentProcessed { _ in connection.cancel() })
            }
        }
    }

    /// Returns once the port is bound; throws when it can't be (another app holds it).
    func start() async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            self.listener.stateUpdateHandler = { [listener] state in
                let result: Result<Void, Error>
                switch state {
                case .ready: result = .success(())
                case let .failed(error), let .waiting(error): result = .failure(error)
                case .cancelled: result = .failure(CancellationError())
                default: return
                }
                listener.stateUpdateHandler = nil
                if case .failure = result { listener.cancel() }
                continuation.resume(with: result)
            }
            self.listener.start(queue: .global())
        }
    }

    func stop() {
        self.listener.cancel()
    }
}
