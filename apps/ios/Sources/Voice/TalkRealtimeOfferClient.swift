import Foundation
import OpenClawKit

enum TalkRealtimeOfferClient {
    static func exchange(
        _ sdp: String,
        session: TalkRealtimeClientSession,
        gateway: GatewayNodeSession,
        route: GatewayNodeSessionRoute) async throws -> String
    {
        let rawURL = session.offerUrl ?? "https://api.openai.com/v1/realtime/calls"
        guard let url = await gateway.resolveGatewayHTTPURL(rawURL, relativeToGatewayContextOf: route),
              let authorization = await gateway.httpResourceAuthorization(ifCurrentRoute: route)
        else { throw CancellationError() }
        let gatewayAuthority = GatewayTLSAuthority(url: authorization.url)
        let offerAuthority = GatewayTLSAuthority(url: url)
        let isGatewayHTTPS = authorization.url.scheme?.lowercased() == "wss" &&
            url.scheme?.lowercased() == "https" &&
            gatewayAuthority?.host == offerAuthority?.host && gatewayAuthority?.port == offerAuthority?.port
        let transport = GatewayTLSPinningSession(
            params: GatewayTLSParams(
                required: url.scheme?.lowercased() == "https",
                expectedFingerprint: isGatewayHTTPS ? authorization.tlsFingerprint : nil,
                allowTOFU: false,
                storeKey: nil),
            allowsRedirects: false,
            allowsStoredCredentials: false)
        defer { transport.finishTasksAndInvalidate() }
        var request = URLRequest(url: url)
        if let timeout = NativeTimeouts.overrideMilliseconds("ios.talk.offerHTTP") {
            request.timeoutInterval = Double(timeout) / 1000
        }
        request.httpMethod = "POST"
        request.setValue("Bearer \(session.clientSecret)", forHTTPHeaderField: "Authorization")
        request.setValue("application/sdp", forHTTPHeaderField: "Content-Type")
        request.httpBody = sdp.data(using: .utf8)
        for (key, value) in session.offerHeaders ?? [:] {
            request.setValue(value, forHTTPHeaderField: key)
        }
        guard await gateway.currentRoute() == route else { throw CancellationError() }
        let (data, response) = try await transport.data(for: request, maximumBytes: 256 * 1024)
        guard await gateway.currentRoute() == route else { throw CancellationError() }
        guard let http = response as? HTTPURLResponse else {
            throw Self.failure(5, "OpenAI realtime offer returned a non-HTTP response")
        }
        guard (200..<300).contains(http.statusCode) else {
            let body = String(data: data, encoding: .utf8) ?? ""
            throw Self.failure(http.statusCode, "OpenAI realtime offer failed: \(http.statusCode) \(body)")
        }
        guard let answer = String(data: data, encoding: .utf8),
              !answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { throw Self.failure(6, "OpenAI realtime offer returned an empty SDP answer") }
        return answer
    }

    private static func failure(_ code: Int, _ message: String) -> NSError {
        NSError(domain: "TalkRealtimeWebRTC", code: code, userInfo: [NSLocalizedDescriptionKey: message])
    }
}
