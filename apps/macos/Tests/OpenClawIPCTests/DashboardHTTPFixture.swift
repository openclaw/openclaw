import Foundation
import Network
import Security
import Testing

/// A test owns the listener until `stop()`, after closing its dashboard windows.
@MainActor
final class DashboardHTTPFixture {
    static let html = "<!doctype html><html><head><title>Dashboard fixture</title></head><body>Ready</body></html>"

    struct RawResponse: Sendable {
        let data: Data
        let keepConnectionOpen: Bool

        init(data: Data, keepConnectionOpen: Bool = false) {
            self.data = data
            self.keepConnectionOpen = keepConnectionOpen
        }
    }

    private let server: DashboardHTTPFixtureServer
    nonisolated let port: UInt16
    nonisolated let usesTLS: Bool

    private init(server: DashboardHTTPFixtureServer, port: UInt16, usesTLS: Bool) {
        self.server = server
        self.port = port
        self.usesTLS = usesTLS
    }

    /// A nonzero `port` reclaims an endpoint a stopped fixture released, so a
    /// test can bring a previously unreachable URL back.
    static func start(
        port: UInt16 = 0,
        html: String = DashboardHTTPFixture.html,
        contentSecurityPolicy: String = "default-src 'none'",
        beforeResponse: (@MainActor () async -> Void)? = nil,
        tlsIdentity: sec_identity_t? = nil,
        requestHandler: (@MainActor (String) -> String?)? = nil,
        rawResponseHandler: (@MainActor (String) -> RawResponse?)? = nil,
        transportResponseHandler: (@Sendable (String) -> RawResponse?)? = nil,
        onPostResponseData: (@Sendable (Data) -> Void)? = nil) async throws -> DashboardHTTPFixture
    {
        let parameters: NWParameters
        if let tlsIdentity {
            let tls = NWProtocolTLS.Options()
            sec_protocol_options_set_local_identity(tls.securityProtocolOptions, tlsIdentity)
            parameters = NWParameters(tls: tls)
        } else {
            parameters = .tcp
        }
        // The required endpoint alone selects the port; also passing it to `on:` throws.
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port) ?? .any)
        let listener = try NWListener(using: parameters)
        let responseHandler: (@MainActor (String) -> RawResponse?)? = if let rawResponseHandler {
            rawResponseHandler
        } else if let requestHandler {
            { request in
                requestHandler(request).map { RawResponse(data: Data($0.utf8)) }
            }
        } else {
            nil
        }
        precondition(transportResponseHandler == nil || (responseHandler == nil && beforeResponse == nil))
        let server = DashboardHTTPFixtureServer(
            listener: listener,
            html: html,
            contentSecurityPolicy: contentSecurityPolicy,
            beforeResponse: beforeResponse,
            requestHandler: responseHandler,
            transportResponseHandler: transportResponseHandler,
            onPostResponseData: onPostResponseData)
        server.start()
        do {
            try await server.changes.wait("dashboard fixture listener") {
                switch listener.state {
                case .ready, .failed, .cancelled: true
                default: false
                }
            }
            switch listener.state {
            case .ready:
                guard let port = listener.port, port.rawValue != 0 else {
                    throw URLError(.cannotFindHost)
                }
                return DashboardHTTPFixture(
                    server: server,
                    port: port.rawValue,
                    usesTLS: tlsIdentity != nil)
            case let .failed(error):
                throw error
            case .cancelled:
                throw CancellationError()
            default:
                throw URLError(.cannotFindHost)
            }
        } catch {
            server.stop()
            throw error
        }
    }

    nonisolated func url(_ path: String = "/") -> URL {
        URL(string: "\(self.usesTLS ? "https" : "http")://127.0.0.1:\(self.port)\(path)")!
    }

    nonisolated func websocketURL(_ path: String = "/") -> URL {
        URL(string: "\(self.usesTLS ? "wss" : "ws")://127.0.0.1:\(self.port)\(path)")!
    }

    var activeConnectionCount: Int {
        self.server.activeConnectionCount
    }

    func waitUntilIdle(_ stage: String, sourceLocation: SourceLocation = #_sourceLocation) async throws {
        try await self.server.changes.wait(stage, sourceLocation: sourceLocation) {
            self.server.activeConnectionCount == 0
        }
    }

    func stop() {
        self.server.stop()
    }
}

/// All mutable transport state belongs to queue; UI tests may block the main actor.
private final class DashboardHTTPFixtureServer: @unchecked Sendable {
    let changes = AsyncTestSignal()

    private struct Client {
        let connection: NWConnection
        let timeout: DispatchWorkItem
        var request = Data()
        var responseTask: Task<Void, Never>?
        var didRespond = false
    }

    private let queue = DispatchQueue(label: "DashboardHTTPFixture")
    private let listener: NWListener
    private let responseHTML: String
    private let contentSecurityPolicy: String
    private let beforeResponse: (@MainActor () async -> Void)?
    private let requestHandler: (@MainActor (String) -> DashboardHTTPFixture.RawResponse?)?
    private let transportResponseHandler: (@Sendable (String) -> DashboardHTTPFixture.RawResponse?)?
    private let onPostResponseData: (@Sendable (Data) -> Void)?
    private var clients: [UUID: Client] = [:]
    private var stopped = false

    init(
        listener: NWListener,
        html: String,
        contentSecurityPolicy: String,
        beforeResponse: (@MainActor () async -> Void)?,
        requestHandler: (@MainActor (String) -> DashboardHTTPFixture.RawResponse?)?,
        transportResponseHandler: (@Sendable (String) -> DashboardHTTPFixture.RawResponse?)?,
        onPostResponseData: (@Sendable (Data) -> Void)?)
    {
        self.listener = listener
        self.responseHTML = html
        self.contentSecurityPolicy = contentSecurityPolicy
        self.beforeResponse = beforeResponse
        self.requestHandler = requestHandler
        self.transportResponseHandler = transportResponseHandler
        self.onPostResponseData = onPostResponseData
        self.listener.stateUpdateHandler = { [changes = self.changes] _ in changes.notify() }
        // Network.framework requires the connection handler before listener.start.
        self.listener.newConnectionHandler = { [weak self] connection in
            guard let self else {
                connection.cancel()
                return
            }
            self.accept(connection)
        }
    }

    func start() {
        self.listener.start(queue: self.queue)
    }

    var activeConnectionCount: Int {
        self.queue.sync { self.clients.count }
    }

    func stop() {
        self.queue.sync {
            guard !self.stopped else { return }
            self.stopped = true
            self.listener.cancel()
            for id in Array(self.clients.keys) {
                self.close(id)
            }
        }
    }

    private func accept(_ connection: NWConnection) {
        guard !self.stopped, self.clients.count < 32 else {
            connection.cancel()
            return
        }
        let id = UUID()
        let timeout = DispatchWorkItem { [weak self] in self?.expire(id) }
        self.clients[id] = Client(connection: connection, timeout: timeout)
        connection.start(queue: self.queue)
        self.queue.asyncAfter(deadline: .now() + 5, execute: timeout)
        self.receive(id)
    }

    private func receive(_ id: UUID) {
        guard let client = self.clients[id] else { return }
        // One bounded request per connection; neither slow clients nor a partial
        // header can leave a receive alive beyond the connection's deadline.
        client.connection.receive(
            minimumIncompleteLength: 1,
            maximumLength: 8192 - client.request.count)
        { [weak self] data, _, complete, error in
            guard let self, var client = self.clients[id] else { return }
            if client.didRespond {
                if let data { self.onPostResponseData?(data) }
                if error != nil || complete {
                    self.close(id)
                } else {
                    self.receive(id)
                }
                return
            }
            if let data { client.request.append(data) }
            self.clients[id] = client
            if client.request.range(of: Data("\r\n\r\n".utf8)) != nil {
                if let transportResponseHandler = self.transportResponseHandler {
                    let request = String(data: client.request, encoding: .utf8) ?? ""
                    self.respond(id, response: transportResponseHandler(request))
                } else if self.beforeResponse != nil || self.requestHandler != nil {
                    let request = String(data: client.request, encoding: .utf8) ?? ""
                    self.clients[id]?.responseTask = Task { @MainActor [
                        weak self,
                        beforeResponse = self.beforeResponse,
                        requestHandler = self.requestHandler,
                    ] in
                        await beforeResponse?()
                        // stop/timeout may have retired this client while the hook waited.
                        guard !Task.isCancelled else { return }
                        let response = requestHandler?(request)
                        self?.queue.async { [weak self] in self?.respond(id, response: response) }
                    }
                } else {
                    self.respond(id)
                }
            } else if error != nil || complete || client.request.count >= 8192 {
                self.close(id)
            } else {
                self.receive(id)
            }
        }
    }

    private func respond(_ id: UUID, response: DashboardHTTPFixture.RawResponse? = nil) {
        guard let client = self.clients[id] else { return }
        let body = Data(self.responseHTML.utf8)
        // Existing callers stay inert; navigation tests explicitly opt into
        // their own scripts and loopback-only frame origins.
        let headers = [
            "HTTP/1.1 200 OK",
            "Content-Type: text/html; charset=utf-8",
            "Content-Length: \(body.count)",
            "Cache-Control: no-store",
            "Content-Security-Policy: \(self.contentSecurityPolicy)",
            "Connection: close",
        ].joined(separator: "\r\n") + "\r\n\r\n"
        let content = response?.data ?? (Data(headers.utf8) + body)
        self.clients[id]?.didRespond = true
        self.clients[id]?.request = Data()
        client.connection.send(content: content, completion: .contentProcessed { [weak self] error in
            if error == nil, response?.keepConnectionOpen == true {
                self?.receive(id)
            } else {
                self?.close(id)
            }
        })
    }

    private func expire(_ id: UUID) {
        guard let client = self.clients[id] else { return }
        // Complete requests held by a test's response hook belong to that test's lifetime.
        guard client.responseTask == nil || client.didRespond else { return }
        self.close(id)
    }

    private func close(_ id: UUID) {
        guard let client = self.clients.removeValue(forKey: id) else { return }
        self.changes.notify()
        client.timeout.cancel()
        client.responseTask?.cancel()
        client.connection.cancel()
    }
}
