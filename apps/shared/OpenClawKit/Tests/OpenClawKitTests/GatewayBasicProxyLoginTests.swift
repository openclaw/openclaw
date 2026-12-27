import Foundation
import Testing
@testable import OpenClawKit

struct GatewayBasicProxyLoginTests {
    @Test func `login authorizes only its confirmed HTTPS mount`() throws {
        let login = try GatewayBasicProxyLogin(
            url: #require(URL(string: "wss://Gateway.Example:8443/claw")),
            username: "alice", password: "synthetic:password")
        let headers = try login.headers(
            for: #require(URL(string: "https://gateway.example:8443/claw/media?id=1")),
            customHeaders: ["X-Deployment": "fixture"])
        #expect(headers == [
            "X-Deployment": "fixture",
            "Authorization": "Basic YWxpY2U6c3ludGhldGljOnBhc3N3b3Jk",
        ])
        for target in [
            "http://gateway.example:8443/claw", "https://other.example:8443/claw",
            "https://gateway.example/claw", "https://gateway.example:8443/claw-other",
            "https://gateway.example:8443/claw/%2e%2e/private",
            "https://user@gateway.example:8443/claw",
        ] {
            #expect(throws: GatewayProxyLoginError.invalidDestination) {
                try login.headers(for: #require(URL(string: target)), customHeaders: [:])
            }
        }
        #expect(throws: GatewayProxyLoginError.authorizationConflict) {
            try login.headers(for: login.destination, customHeaders: ["authorization": "Bearer synthetic"])
        }
        let removed = try GatewayBasicProxyLogin(url: login.destination, username: "alice", password: nil)
        #expect(throws: GatewayProxyLoginError.loginRequired) {
            try removed.headers(for: login.destination, customHeaders: [:])
        }
    }

    @Test func `proxy status distinguishes credentials from retryable outage`() throws {
        let url = try #require(URL(string: "https://gateway.example/claw"))
        func response(_ status: Int, challenge: String? = nil) throws -> HTTPURLResponse {
            try #require(HTTPURLResponse(
                url: url, statusCode: status, httpVersion: nil,
                headerFields: challenge.map { ["WWW-Authenticate": $0] }))
        }
        #expect(try GatewayProxyLoginError.rejection(
            response(401, challenge: "Basic realm=\"fixture\""),
            hasLogin: false)
            == .loginRequired)
        #expect(try GatewayProxyLoginError.rejection(
            response(401, challenge: "Basic realm=\"fixture\""),
            hasLogin: true)
            == .loginRejected)
        for status in [502, 503] {
            let error = try #require(GatewayProxyLoginError.rejection(response(status), hasLogin: true))
            let problem = try #require(GatewayConnectionProblemMapper.map(error: error))
            #expect(problem.retryable && !problem.pauseReconnect && problem.owner == .network)
        }
        #expect(try GatewayProxyLoginError.rejection(response(302), hasLogin: true) == .redirect)
        #expect(try GatewayProxyLoginError.rejection(response(403), hasLogin: true) == .httpRejected(403))
        #expect(try GatewayProxyLoginError.rejection(response(407), hasLogin: true) == .unsupported)
    }
}
