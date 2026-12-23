import Foundation
import OpenClawKit
import OpenClawProtocol
import Testing
@testable import OpenClawChatUI

@MainActor
struct ChatModelSignInTests {
    @Test func `key saves retain owner warnings and definite errors`() async throws {
        var fail = false
        let context = OpenClawChatModelSignInContext(
            agentID: "work", canSetAPIKey: true,
            request: { method, params in
                if method == "models.authStatus" {
                    return Data(#"{"providers":[{"provider":"fixture","displayName":"Fixture","status":"static"}],"providerCapabilities":[{"provider":"fixture","apiKeySupported":true}]}"#.utf8)
                }
                #expect(method == "models.authSetApiKey")
                #expect(params["agentId"]?.stringValue == "work")
                #expect(params["apiKey"]?.stringValue == "synthetic-private-key")
                #expect(params["provider"]?.stringValue == "fixture")
                if fail {
                    throw GatewayResponseError(method: method, code: "INVALID_REQUEST", message: "Choose the agent model first.", details: nil)
                }
                return Data(#"{"provider":"fixture","profileId":"fixture:manual","warning":"Saved, but selection has not been applied."}"#.utf8)
            }, isCurrent: { true })
        let model = ChatModelSignInModel(context: context, onAuthChanged: {})
        await model.refresh()
        #expect(await model.setAPIKey(provider: "fixture", key: "synthetic-private-key") == "Saved, but selection has not been applied.")
        fail = true
        #expect(await model.setAPIKey(provider: "fixture", key: "synthetic-private-key") == "Choose the agent model first.")
    }

    @Test func `lost connection retires sign-in even when captured cleanup cannot run`() async throws {
        var current = true
        var statusReads = 0
        var cleanupAttempts = 0
        var catalogRefreshes = 0
        let context = OpenClawChatModelSignInContext(
            agentID: "fixture-agent",
            request: { method, params in
                switch method {
                case "models.authStatus":
                    statusReads += 1
                    return Data(
                        #"{"providers":[],"providerCapabilities":[{"loginOptions":[{"id":"fixture/device","label":"Sign in"}]}]}"#
                            .utf8)
                case "models.authLogin":
                    return try JSONEncoder().encode(WizardStartResult(
                        sessionid: #require(params["sessionId"]?.stringValue), done: false,
                        step: WizardStep(id: "code", type: AnyCodable("note"), executor: AnyCodable("client"))))
                case "wizard.next":
                    current = false
                    throw CancellationError()
                case "wizard.cancel":
                    cleanupAttempts += 1
                    throw GatewayNodeSessionRequestError.routeChangedBeforeDispatch
                default:
                    Issue.record("Unexpected sign-in request: \(method)")
                    throw CancellationError()
                }
            },
            isCurrent: { current })
        let model = ChatModelSignInModel(context: context, onAuthChanged: { catalogRefreshes += 1 })
        await model.refresh()
        try await model.start(#require(model.authStatus?.loginOptions.first))
        #expect(model.sessionID != nil)
        await model.answer()
        #expect(model.outcome == .connectionChanged)
        await model.refresh()
        #expect(model.outcome == .connectionChanged)
        await model.reload()
        #expect(model.outcome == .connectionChanged)
        #expect(statusReads == 1)
        await model.close()

        #expect(model.sessionID == nil)
        #expect(model.step == nil)
        #expect(model.authStatus == nil)
        #expect(!model.busy)
        #expect(cleanupAttempts == 1)
        #expect(catalogRefreshes == 0)
    }

    @Test func `only a 127.0.0.1 redirect with a port is caught on the device`() {
        func caught(
            _ redirect: String,
            type: String = "text",
            state: String = "&state=made-up",
            authChoice: String = "google/google-ai-ultra") -> String?
        {
            let page = "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=\(redirect)\(state)"
            return ChatModelSignInModel.loopbackRedirect(
                of: WizardStep(
                    id: "paste", type: AnyCodable(type), executor: AnyCodable("client"), externalurl: page),
                authChoice: authChoice)
                .map { "\($0.port)\($0.path)" }
        }
        let google = "http%3A%2F%2F127.0.0.1%3A8787%2Foauth2callback"
        #expect(caught(google) == "8787/oauth2callback")
        #expect(caught("http%3A%2F%2F127.0.0.1%3A1456%2Foauth-callback", authChoice: "chutes/chutes") == nil)
        #expect(caught(google, state: "") == nil)
        #expect(caught("http%3A%2F%2F127.0.0.1%2Foauth2callback") == nil)
        #expect(caught("https%3A%2F%2Fgateway.example%2Foauth%2Fprovider%2Fcallback") == nil)
        #expect(caught("com.googleusercontent.apps.1-x%3A%2Foauth2redirect") == nil)
        #expect(caught(google, type: "note") == nil)
    }

    @Test func `the request line ends at its first newline across reads`() {
        var line = ChatModelSignInLoopback.RequestLine()
        #expect(line.append(Data("GET /oauth2".utf8)) == nil)
        #expect(line.append(Data("callback HTTP/1.1\r".utf8)) == nil)
        #expect(line.append(Data("\nHost: localhost\r\n".utf8)) == Data("GET /oauth2callback HTTP/1.1\r".utf8))
    }

    @Test func `the listener waits for the current attempt and closes idle connections on stop`() async throws {
        let page = try #require(URL(string: "https://accounts.google.com/o/oauth2/v2/auth"))
        let loopback = try ChatModelSignInLoopback(.init(url: page, port: 0, path: "/oauth2callback", state: "current"))
        try await loopback.start()
        defer { loopback.stop() }
        let port = try #require(loopback.port)

        func request(_ target: String) async throws -> String {
            let stream = URLSession.shared.streamTask(withHostName: "127.0.0.1", port: Int(port))
            stream.resume()
            defer { stream.cancel() }
            try await stream.write(Data("GET \(target) HTTP/1.1\r\n\r\n".utf8), timeout: 3)
            let (reply, _) = try await stream.readData(ofMinLength: 512, maxLength: 4096, timeout: 3)
            return try #require(reply.flatMap { String(bytes: $0, encoding: .utf8) })
        }
        let idle = URLSession.shared.streamTask(withHostName: "127.0.0.1", port: Int(port))
        idle.resume()
        defer { idle.cancel() }
        try await idle.write(Data("GET ".utf8), timeout: 3)
        for target in [
            "/favicon.ico", "/oauth2callback?code=test", "/oauth2callback?code=test&state=old",
            "/oauth2callback?state=current",
        ] {
            #expect(try await request(target).hasPrefix("HTTP/1.1 404"))
            #expect(loopback.redirect == nil)
        }
        let current = "/oauth2callback?code=test&state=current"
        #expect(try await request(current).hasPrefix("HTTP/1.1 302 Found\r\nLocation: ai.openclaw.signin://done"))
        #expect(loopback.redirect == "http://127.0.0.1:\(port)\(current)")
        loopback.stop()
        do {
            let (_, eof) = try await idle.readData(ofMinLength: 1, maxLength: 32, timeout: 3)
            #expect(eof)
        } catch let error as NSError {
            #expect(
                (error.domain == NSURLErrorDomain && error.code == URLError.networkConnectionLost.rawValue) ||
                    (error.domain == NSPOSIXErrorDomain && error.code == Int(ECONNRESET)))
        }
    }

    @Test func `closing during admission cancels the old wizard without publishing into the new session`() async throws {
        let started = AsyncStream<Void>.makeStream()
        var pendingLogin: CheckedContinuation<Data, Never>?
        var current = true
        var admitted = false
        var statusReads = 0
        var newSessionCatalogRefreshes = 0
        var cancelledSessionIDs: [String] = []
        let context = OpenClawChatModelSignInContext(
            agentID: "old-agent",
            request: { method, params in
                switch method {
                case "models.authStatus":
                    statusReads += 1
                    return Data(
                        #"{"providers":[],"providerCapabilities":[{"loginOptions":[{"id":"fixture/device","label":"Sign in"}]}]}"#
                            .utf8)
                case "models.authLogin":
                    return await withCheckedContinuation { continuation in
                        pendingLogin = continuation
                        started.continuation.yield()
                    }
                case "wizard.cancel":
                    try cancelledSessionIDs.append(#require(params["sessionId"]?.stringValue))
                    #expect(params["closeInput"]?.value as? Bool == true)
                    if !admitted {
                        throw GatewayResponseError(
                            method: method, code: "INVALID_REQUEST", message: "Not admitted yet",
                            details: ["code": AnyCodable("WIZARD_NOT_FOUND")])
                    }
                    return try JSONEncoder().encode(WizardStatusResult(status: AnyCodable("cancelled")))
                default:
                    Issue.record("Stale sign-in must not request \(method)")
                    throw CancellationError()
                }
            },
            isCurrent: { current })
        let model = ChatModelSignInModel(context: context, onAuthChanged: { newSessionCatalogRefreshes += 1 })
        await model.refresh()
        let option = try #require(model.authStatus?.loginOptions.first)
        let login = Task { await model.start(option) }
        var events = started.stream.makeAsyncIterator()
        _ = await events.next()
        let oldSessionID = try #require(model.sessionID)
        let response = try JSONEncoder().encode(WizardStartResult(sessionid: oldSessionID, done: false))
        current = false
        await model.close()
        admitted = true
        pendingLogin?.resume(returning: response)
        await login.value
        started.continuation.finish()

        #expect(cancelledSessionIDs == [oldSessionID, oldSessionID])
        #expect(model.sessionID == nil)
        #expect(model.step == nil)
        #expect(statusReads == 1)
        #expect(newSessionCatalogRefreshes == 0)
    }

    @Test(arguments: ["done", "error", "cancelled"])
    func `device code is not login completion and terminal errors still refresh published state`(
        terminalStatus: String) async throws
    {
        var loginFinished = false
        var catalogRefreshes = 0
        var statusReads = 0
        let context = OpenClawChatModelSignInContext(
            agentID: "fixture-agent",
            request: { method, params in
                switch method {
                case "models.authStatus":
                    #expect(params["agentId"]?.stringValue == "fixture-agent")
                    statusReads += 1
                    let status = loginFinished ? "ok" : "missing"
                    return Data("""
                    {"providers":[{"provider":"fixture","displayName":"Fixture","status":"\(status)"}],
                     "providerCapabilities":[{"loginOptions":[{"id":"fixture/device","label":"Sign in"}]}]}
                    """.utf8)
                case "models.authLogin":
                    #expect(params["agentId"]?.stringValue == "fixture-agent")
                    #expect(params["authChoice"]?.stringValue == "fixture/device")
                    return try JSONEncoder().encode(WizardStartResult(
                        sessionid: #require(params["sessionId"]?.stringValue), done: false))
                case "wizard.cancel":
                    #expect(terminalStatus == "cancelled")
                    return try JSONEncoder().encode(WizardStatusResult(status: AnyCodable("cancelled")))
                case "wizard.next":
                    if params["answer"] != nil {
                        loginFinished = true
                        return try JSONEncoder().encode(WizardNextResult(
                            done: true, status: AnyCodable(terminalStatus),
                            error: terminalStatus == "error" ? "Later setup failed" : nil))
                    }
                    return try JSONEncoder().encode(WizardNextResult(
                        done: false,
                        step: WizardStep(
                            id: "code", type: AnyCodable("note"), executor: AnyCodable("client"),
                            devicecode: ["code": AnyCodable("ABCD-1234")]),
                        status: AnyCodable("running")))
                default:
                    Issue.record("Unexpected sign-in request: \(method)")
                    throw CancellationError()
                }
            },
            isCurrent: { true })
        let model = ChatModelSignInModel(context: context, onAuthChanged: { catalogRefreshes += 1 })
        await model.refresh()
        let option = try #require(model.authStatus?.loginOptions.first)
        await model.start(option)

        #expect(parseWizardDeviceCode(model.step?.devicecode)?.code == "ABCD-1234")
        #expect(model.sessionID != nil)
        #expect(statusReads == 1)
        #expect(catalogRefreshes == 0)
        #expect(model.outcome == nil)

        if terminalStatus == "cancelled" {
            await model.cancel()
        } else {
            await model.answer()
        }

        #expect(model.sessionID == nil)
        #expect(model.step == nil)
        #expect(model.authStatus?.providers.first?.status == (terminalStatus == "cancelled" ? "missing" : "ok"))
        if terminalStatus == "done" {
            #expect(model.outcome == .finished)
        } else {
            guard case .ended = model.outcome else {
                Issue.record("Expected an ended outcome, got \(String(describing: model.outcome))")
                return
            }
        }
        #expect(statusReads == 2)
        #expect(catalogRefreshes == 1)
    }
}
