#if canImport(CFNetwork)
import CFNetwork
import Foundation
import Network

struct GatewayPinnedHTTP: Sendable {
    enum Result: Sendable {
        case redirect(URL)
        case response(Data, HTTPURLResponse)
    }

    private let connection: NWConnection
    private let timeout: TimeInterval

    static func load(
        _ request: URLRequest,
        url: URL,
        parameters: NWParameters,
        file: URL?,
        maximumBytes: Int?,
        allowsRedirects: Bool) async throws -> Result
    {
        guard let authority = GatewayTLSAuthority(url: url),
              let port = UInt16(exactly: authority.port), port != 0,
              let endpointPort = NWEndpoint.Port(rawValue: port)
        else { throw URLError(.badURL) }
        let connection = NWConnection(host: NWEndpoint.Host(authority.host), port: endpointPort, using: parameters)
        let transfer = Self(connection: connection, timeout: request.timeoutInterval)
        try Task.checkCancellation()
        connection.startGateway(queue: DispatchQueue(label: "ai.openclaw.gateway.https"))
        defer { connection.forceCancel() }
        do {
            let handle = try file.map { try FileHandle(forReadingFrom: $0) }
            defer { try? handle?.close() }
            try await transfer.sendHeaders(request, url: url, handle: handle)
            if let handle { return try await transfer.upload(handle, url: url) }
            return try await transfer.read(
                url: url,
                maximumBytes: request.httpMethod == "HEAD" ? nil : maximumBytes,
                allowsRedirects: allowsRedirects && (request.httpMethod == "GET" || request.httpMethod == "HEAD"))
        } catch let error as NWError {
            throw URLError(.networkConnectionLost, userInfo: [NSUnderlyingErrorKey: error])
        }
    }

    private func write(_ data: Data) async throws {
        try await AsyncTimeout.withTimeout(
            seconds: self.timeout,
            onTimeout: { URLError(.timedOut) },
            operation: { try await self.connection.sendGatewayData(data) })
    }

    private func sendHeaders(_ request: URLRequest, url: URL, handle: FileHandle?) async throws {
        guard let host = url.host, request.httpBodyStream == nil else { throw URLError(.badURL) }
        // RFC 9112 §6.1 forbids chunked responses to HTTP/1.0 requests. Use one connection per request.
        let message = CFHTTPMessageCreateRequest(
            nil, (request.httpMethod ?? "GET") as CFString, url as CFURL, kCFHTTPVersion1_0).takeRetainedValue()
        for (key, value) in GatewayCustomHeaders.sanitized(request.allHTTPHeaderFields ?? [:])
            where key.lowercased() != "transfer-encoding"
        {
            CFHTTPMessageSetHeaderFieldValue(message, key as CFString, value as CFString)
        }
        let address = host + (url.port.map { ":\($0)" } ?? "")
        CFHTTPMessageSetHeaderFieldValue(message, "Host" as CFString, address as CFString)
        CFHTTPMessageSetHeaderFieldValue(message, "Connection" as CFString, "close" as CFString)
        CFHTTPMessageSetHeaderFieldValue(message, "Accept-Encoding" as CFString, "identity" as CFString)
        if let handle {
            let length = try handle.seekToEnd()
            try handle.seek(toOffset: 0)
            CFHTTPMessageSetHeaderFieldValue(message, "Content-Length" as CFString, String(length) as CFString)
        } else if let body = request.httpBody {
            CFHTTPMessageSetBody(message, body as CFData)
            CFHTTPMessageSetHeaderFieldValue(message, "Content-Length" as CFString, String(body.count) as CFString)
        }
        guard let bytes = CFHTTPMessageCopySerializedMessage(message)?.takeRetainedValue() else {
            throw URLError(.badURL)
        }
        try await self.write(bytes as Data)
    }

    private func upload(_ handle: FileHandle, url: URL) async throws -> Result {
        try await withThrowingTaskGroup(of: Result.self) { group in
            group.addTask {
                try await Self(connection: self.connection, timeout: 0).read(url: url, maximumBytes: nil)
            }
            group.addTask {
                while let chunk = try handle.read(upToCount: 64 * 1024), !chunk.isEmpty {
                    do {
                        try await self.write(chunk)
                    } catch is NWError {
                        break
                    }
                }
                try await Task.sleep(for: .seconds(self.timeout))
                throw URLError(.timedOut)
            }
            defer { group.cancelAll() }
            guard let response = try await group.next() else { throw CancellationError() }
            return response
        }
    }

    private func read(url: URL, maximumBytes: Int?, allowsRedirects: Bool = false) async throws -> Result {
        let message = CFHTTPMessageCreateEmpty(nil, false).takeRetainedValue()
        var received = 0
        var ended = false
        repeat {
            let (bytes, complete) = try await self.receive()
            received += bytes.count
            ended = complete
            guard received <= 128 * 1024, bytes.withUnsafeBytes({ buffer in
                guard let base = buffer.bindMemory(to: UInt8.self).baseAddress else { return false }
                return CFHTTPMessageAppendBytes(message, base, bytes.count)
            }) else { throw URLError(.cannotParseResponse) }
        } while !ended && !CFHTTPMessageIsHeaderComplete(message)

        guard let response = Self.response(message, url: url) else {
            throw URLError(.badServerResponse)
        }
        if allowsRedirects, [301, 302, 303, 307, 308].contains(response.statusCode),
           let location = response.value(forHTTPHeaderField: "Location"),
           let next = URL(string: location, relativeTo: url)?.absoluteURL,
           GatewayTLSAuthority(url: next) == GatewayTLSAuthority(url: url)
        {
            return .redirect(next)
        }
        guard let maximumBytes, ![204, 304].contains(response.statusCode) else { return .response(Data(), response) }
        guard response.value(forHTTPHeaderField: "Transfer-Encoding") == nil else {
            throw URLError(.cannotDecodeContentData)
        }

        var body = CFHTTPMessageCopyBody(message)?.takeRetainedValue() as Data? ?? Data()
        let length = response.expectedContentLength
        guard length <= maximumBytes, body.count <= maximumBytes else {
            throw GatewayBoundedDataError.responseTooLarge(maximumBytes: maximumBytes)
        }
        while !ended, length < 0 || body.count < length {
            let (bytes, complete) = try await self.receive()
            guard bytes.count <= maximumBytes - body.count else {
                throw GatewayBoundedDataError.responseTooLarge(maximumBytes: maximumBytes)
            }
            body.append(bytes)
            ended = complete
        }
        guard length < 0 || length == body.count else { throw URLError(.badServerResponse) }
        return .response(body, response)
    }

    static func response(_ message: CFHTTPMessage, url: URL) -> HTTPURLResponse? {
        guard CFHTTPMessageIsHeaderComplete(message),
              let headers = CFHTTPMessageCopyAllHeaderFields(message)?.takeRetainedValue() as? [String: String]
        else { return nil }
        return HTTPURLResponse(
            url: url,
            statusCode: CFHTTPMessageGetResponseStatusCode(message),
            httpVersion: nil,
            headerFields: headers)
    }

    private func receive() async throws -> (Data, Bool) {
        try await AsyncTimeout.withTimeout(
            seconds: self.timeout,
            onTimeout: { URLError(.timedOut) },
            operation: {
                try await withCheckedThrowingContinuation { continuation in
                    self.connection
                        .receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { data, _, done, error in
                            if let error {
                                continuation.resume(throwing: error)
                            } else {
                                continuation.resume(returning: (data ?? Data(), done))
                            }
                        }
                }
            })
    }
}
#endif
