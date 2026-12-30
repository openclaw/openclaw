import Foundation
import Network
import Synchronization

/// Receives this attempt's OAuth return and redirects the web authentication session back to the app.
final class ChatModelSignInLoopback: Sendable {
    static let callbackScheme = "ai.openclaw.signin"

    private static let emptyBody = "Content-Length: 0\r\nConnection: close\r\n\r\n"
    private static let returnToApp = Data(("HTTP/1.1 302 Found\r\nLocation: \(callbackScheme)://done\r\n" + emptyBody)
        .utf8)
    private static let notFound = Data(("HTTP/1.1 404 Not Found\r\n" + emptyBody).utf8)

    struct Redirect: Sendable {
        let url: URL
        let port: UInt16
        let path: String
        let state: String

        func callbackTarget(for line: Data) -> String? {
            guard let request = String(bytes: line, encoding: .utf8) else { return nil }
            let fields = request.split(separator: " ")
            guard fields.count == 3, fields[0] == "GET",
                  let target = URLComponents(string: String(fields[1])), target.scheme == nil, target.host == nil,
                  target.percentEncodedPath == self.path, let query = target.queryItems,
                  query.filter({ $0.name == "state" }) == [URLQueryItem(name: "state", value: self.state)]
            else { return nil }
            let result = query.filter { $0.name == "code" || $0.name == "error" }
            guard result.count == 1, result[0].value?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            else { return nil }
            return String(fields[1])
        }
    }

    struct RequestLine {
        private var bytes = Data()

        var remaining: Int {
            16 * 1024 - self.bytes.count
        }

        mutating func append(_ part: Data) -> Data? {
            let end = part.firstIndex(of: 0x0A) ?? part.endIndex
            self.bytes.append(part[..<end])
            return end < part.endIndex ? self.bytes : nil
        }
    }

    private struct State {
        var stopped = false
        var clients: [NWConnection] = []
        var redirect: String?
    }

    private let listener: NWListener
    private let state = Mutex(State())

    var redirect: String? {
        self.state.withLock { $0.redirect }
    }

    var port: UInt16? {
        self.listener.port?.rawValue
    }

    init(_ redirect: Redirect) throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(
            host: "127.0.0.1", port: NWEndpoint.Port(rawValue: redirect.port) ?? .any)
        parameters.allowLocalEndpointReuse = true
        self.listener = try NWListener(using: parameters)
        self.listener.newConnectionHandler = { [weak self] connection in
            guard let self, self.state.withLock({ state in
                guard !state.stopped, state.clients.count < 4 else { return false }
                state.clients.append(connection)
                return true
            }) else {
                connection.cancel()
                return
            }
            connection.start(queue: .global())
            DispatchQueue.global().asyncAfter(deadline: .now() + 10) { [weak self, weak connection] in
                if let connection { self?.close(connection) }
            }
            self.receiveRequestLine(on: connection, redirect: redirect, prefix: RequestLine())
        }
    }

    private func receiveRequestLine(on connection: NWConnection, redirect: Redirect, prefix: RequestLine) {
        connection
            .receive(minimumIncompleteLength: 1, maximumLength: prefix.remaining) { [weak self] data, _, done, error in
                guard let self else {
                    connection.cancel()
                    return
                }
                var line = prefix
                if let bytes = data.flatMap({ line.append($0) }) {
                    let target = redirect.callbackTarget(for: bytes)
                    let accepted = self.state.withLock { state in
                        guard let target, let port = self.port, state.clients.contains(where: { $0 === connection })
                        else { return false }
                        state.redirect = state.redirect ?? "http://127.0.0.1:\(port)\(target)"
                        return true
                    }
                    connection.send(
                        content: accepted ? Self.returnToApp : Self.notFound,
                        completion: .contentProcessed { [weak self] _ in self?.close(connection) })
                } else if !done, error == nil, data?.isEmpty == false, line.remaining > 0 {
                    self.receiveRequestLine(on: connection, redirect: redirect, prefix: line)
                } else {
                    self.close(connection)
                }
            }
    }

    private func close(_ connection: NWConnection) {
        self.state.withLock { $0.clients.removeAll { $0 === connection } }
        connection.cancel()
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
        self.state.withLock { state in
            state.stopped = true
            for client in state.clients {
                client.cancel()
            }
            state.clients.removeAll()
        }
    }

    deinit { self.stop() }
}
