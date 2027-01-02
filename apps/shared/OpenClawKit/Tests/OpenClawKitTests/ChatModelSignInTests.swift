import Foundation
import OpenClawKit
import OpenClawProtocol
import Testing
@testable import OpenClawChatUI

@MainActor
struct ChatModelSignInTests {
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

    enum Return: CaseIterable {
        case finished, failed, unfinished, forgotten, forgottenWhilePreparing, replyLost, withoutAdmin, otherLogin
    }

    @Test(arguments: Return.allCases)
    func `a sign-in continues on the next connection of the same login`(_ kind: Return) async throws {
        var connection = 1
        var methods: [String] = []
        var reconnects = 0
        var signedIn: [String] = []
        func reply(_ method: String, _ params: [String: AnyCodable], on bound: Int) throws -> Data {
            methods.append("\(bound) \(method)")
            let id = params["sessionId"]?.stringValue
            func next(_ json: String) -> Data {
                Data(json.utf8)
            }
            switch method {
            case "models.authStatus" where kind == .forgottenWhilePreparing && bound == 2:
                return next(#"{"providers":[],"unavailable":{"reason":"starting"}}"#)
            case "models.authStatus":
                return next(#"""
                {"providers":[{"provider":"fixture","displayName":"Fixture","status":"ok",
                "profiles":[{"profileId":"fixture:older"}]}],
                "providerCapabilities":[{"provider":"fixture","loginOptions":[{"id":"fixture/device","label":"Sign in"}]}]}
                """#)
            case "models.authLogin":
                return try JSONEncoder().encode(WizardStartResult(
                    sessionid: #require(id), done: false,
                    step: WizardStep(id: "code", type: AnyCodable("progress"), executor: AnyCodable("gateway"))))
            case "wizard.next" where bound == 1:
                connection = 2
                throw GatewayNodeSessionRequestError.routeChangedBeforeDispatch
            case "wizard.next" where kind == .replyLost && bound == 2:
                connection = 3
                throw CancellationError()
            case "wizard.next" where kind == .forgotten || kind == .forgottenWhilePreparing || kind == .replyLost:
                throw GatewayResponseError(
                    method: method, code: "INVALID_REQUEST", message: "wizard not found",
                    details: ["code": AnyCodable("WIZARD_NOT_FOUND")])
            case "wizard.next" where kind == .failed:
                return next(#"{"done":true,"status":"error","error":"Denied"}"#)
            case "wizard.next" where kind == .unfinished && methods.count(where: { $0 == "2 wizard.next" }) == 1:
                return next(#"{"done":false,"step":{"id":"code","type":"progress","executor":"gateway"}}"#)
            case "wizard.next":
                return next(#"{"done":true,"status":"done"}"#)
            default:
                throw CancellationError()
            }
        }
        func context(_ bound: Int) -> OpenClawChatModelSignInContext {
            OpenClawChatModelSignInContext(
                agentID: "fixture-agent",
                canStartSignIn: bound == 1 || kind != .withoutAdmin,
                request: { try reply($0, $1, on: bound) },
                isCurrent: { connection == bound },
                reconnect: {
                    reconnects += 1
                    if reconnects == 1 { return .waiting }
                    return kind == .otherLogin ? .replaced : .ready(context(connection))
                })
        }
        let model = ChatModelSignInModel(context: context(1), retryDelay: .zero, onAuthChanged: {})
        model.onSignedIn = { signedIn.append($0) }
        await model.refresh()
        try await model.start(#require(model.authStatus?.loginOptions.first))

        let asked = methods.filter { $0.hasSuffix("wizard.next") }
        #expect(model.sessionID == nil)
        #expect(!model.busy)
        #expect(signedIn == (kind == .finished || kind == .unfinished ? ["fixture"] : []))
        switch kind {
        case .finished:
            #expect(model.outcome == .finished)
            #expect(asked == ["1 wizard.next", "2 wizard.next"])
        case .failed:
            #expect(model.outcome == .ended(status: "error", error: "Denied"))
        case .unfinished:
            #expect(model.outcome == .finished)
            #expect(asked == ["1 wizard.next", "2 wizard.next", "2 wizard.next"])
        case .forgottenWhilePreparing:
            #expect(model.outcome == .unconfirmed)
        case .forgotten:
            #expect(model.outcome == .unconfirmed)
            #expect(methods.last == "2 models.authStatus")
            #expect(model.authStatus?.providers.first?.profiles?.first?.profileId == "fixture:older")
        case .replyLost:
            #expect(model.outcome == .unconfirmed)
            #expect(asked == ["1 wizard.next", "2 wizard.next", "3 wizard.next"])
        case .withoutAdmin, .otherLogin:
            #expect(model.outcome == .connectionChanged)
            #expect(model.authStatus == nil)
            #expect(asked == ["1 wizard.next"])
        }
    }

    enum Saved: String, CaseIterable {
        case newAccount = #"{"profileId":"fixture:old","status":"expired"},{"profileId":"fixture:new","status":"ok"}"#
        case worksAgain = #"{"profileId":"fixture:old","status":"ok","expiry":{"at":9}}"#
        case nothing = #"{"profileId":"fixture:old","status":"expired"}"#
        case otherProvider = "other"
        case keyOfAlias = "alias"
    }

    @Test(arguments: Saved.allCases)
    func `a forgotten sign-in shows a new account and asks otherwise`(_ saved: Saved) async throws {
        var statusReads = 0
        var signedIn: [String] = []
        let context = OpenClawChatModelSignInContext(agentID: "fixture-agent", request: { method, params in
            switch method {
            case "models.authLogin":
                return try JSONEncoder().encode(WizardStartResult(
                    sessionid: #require(params["sessionId"]?.stringValue), done: false,
                    step: WizardStep(id: "code", type: AnyCodable("progress"), executor: AnyCodable("gateway"))))
            case "models.authStatus":
                statusReads += 1
                if statusReads == 2 || statusReads == 4 {
                    return Data(#"{"providers":[],"unavailable":{"reason":"starting"}}"#.utf8)
                }
                let added = statusReads > 1 && [.otherProvider, .keyOfAlias].contains(saved)
                let alias = saved == .keyOfAlias ? #""authProvider":"fixture","# : ""
                let profiles = statusReads == 1 || added ? Saved.nothing.rawValue : saved.rawValue
                let owner = saved == .keyOfAlias ? #""provider":"other","# : ""
                let other = added ? #"{"profileId":"other:new",\#(owner)"status":"ok"}"# : ""
                return Data(#"""
                {"providers":[{"provider":"fixture","displayName":"Fixture","status":"ok","profiles":[\#(profiles)]},
                {"provider":"other",\#(alias)"displayName":"Other","status":"ok","profiles":[\#(other)]}],
                "providerCapabilities":[{"provider":"fixture","loginOptions":[{"id":"fixture/device","label":"Sign in"}]}]}
                """#.utf8)
            default:
                throw GatewayResponseError(
                    method: method, code: "INVALID_REQUEST", message: "wizard not found",
                    details: ["code": AnyCodable("WIZARD_NOT_FOUND")])
            }
        }, isCurrent: { true })
        let model = ChatModelSignInModel(context: context, retryDelay: .zero, onAuthChanged: {})
        model.onSignedIn = { signedIn.append($0) }
        await model.refresh()
        try await model.start(#require(model.authStatus?.loginOptions.first))

        #expect(statusReads == 3)
        #expect(model.outcome == ([.newAccount, .worksAgain].contains(saved) ? nil : .unconfirmed))
        #expect(model.sessionID == nil)
        #expect(signedIn.isEmpty)
        if saved == .nothing {
            await model.refresh()
            #expect(statusReads == 4)
            #expect(model.outcome == .unconfirmed)
        }
    }

    enum LookupStop: CaseIterable {
        case cancel, cancelAgain, closeAfterCancel
    }

    @Test(.timeLimit(.minutes(1)), arguments: LookupStop.allCases)
    func `Cancel ends an account lookup that gets no answer`(_ kind: LookupStop) async throws {
        var statusReads = 0
        var stopsWaiting = false
        let (lookups, lookupStarted) = AsyncStream<Void>.makeStream()
        let context = OpenClawChatModelSignInContext(agentID: "fixture-agent", request: { method, params in
            if method == "models.authLogin" {
                return try JSONEncoder().encode(WizardStartResult(
                    sessionid: #require(params["sessionId"]?.stringValue), done: false,
                    step: WizardStep(
                        id: "code",
                        type: AnyCodable("progress"),
                        executor: AnyCodable(kind == .cancel ? "gateway" : "client"))))
            }
            guard method == "models.authStatus" else {
                throw GatewayResponseError(
                    method: method, code: "INVALID_REQUEST", message: "wizard not found",
                    details: ["code": AnyCodable("WIZARD_NOT_FOUND")])
            }
            statusReads += 1
            if statusReads == 2 {
                lookupStarted.finish()
                do { try await Task.sleep(for: .seconds(5)) } catch {
                    stopsWaiting = true
                    throw error
                }
            }
            return Data(#"""
            {"providers":[],
            "providerCapabilities":[{"provider":"fixture","loginOptions":[{"id":"fixture/device","label":"Sign in"}]}]}
            """#.utf8)
        }, isCurrent: { true })
        let model = ChatModelSignInModel(context: context, retryDelay: .zero, onAuthChanged: {})
        await model.refresh()
        let option = try #require(model.authStatus?.loginOptions.first)
        let signIn = Task {
            await model.start(option)
            if kind != .cancel { await model.cancel() }
        }
        for await _ in lookups {}
        #expect(model.busy && !model.cancelling)
        if kind == .closeAfterCancel { await model.close() } else { await model.cancel() }
        await signIn.value

        #expect(stopsWaiting)
        #expect(model.outcome == (kind == .closeAfterCancel ? nil : .unconfirmed))
        #expect(model.sessionID == nil)
        #expect(!model.busy)
    }

    @Test(arguments: [false, true])
    func `Cancel checks the accounts of a forgotten sign-in`(wasSaved: Bool) async throws {
        var statusReads = 0
        let context = OpenClawChatModelSignInContext(agentID: "fixture-agent", request: { method, params in
            switch method {
            case "models.authLogin":
                return try JSONEncoder().encode(WizardStartResult(
                    sessionid: #require(params["sessionId"]?.stringValue), done: false,
                    step: WizardStep(id: "code", type: AnyCodable("text"), executor: AnyCodable("client"))))
            case "models.authStatus":
                statusReads += 1
                if statusReads == 2 { return Data(#"{"providers":[],"unavailable":{"reason":"starting"}}"#.utf8) }
                let profiles = wasSaved && statusReads > 1 ? #"{"profileId":"fixture:new","status":"ok"}"# : ""
                return Data(#"""
                {"providers":[{"provider":"fixture","displayName":"Fixture","status":"ok","profiles":[\#(profiles)]}],
                "providerCapabilities":[{"provider":"fixture","loginOptions":[{"id":"fixture/device","label":"Sign in"}]}]}
                """#.utf8)
            default:
                throw GatewayResponseError(
                    method: method, code: "INVALID_REQUEST", message: "wizard not found",
                    details: ["code": AnyCodable("WIZARD_NOT_FOUND")])
            }
        }, isCurrent: { true })
        let model = ChatModelSignInModel(context: context, retryDelay: .zero, onAuthChanged: {})
        await model.refresh()
        try await model.start(#require(model.authStatus?.loginOptions.first))
        #expect(model.step?.id == "code")
        await model.cancel()

        #expect(statusReads == 3)
        #expect(model.outcome == nil)
        #expect(model.authStatus?.providers.first?.profiles?.isEmpty == !wasSaved)
        #expect(model.sessionID == nil)
        #expect(!model.cancelling)
    }

    enum AccountCheck: CaseIterable {
        case failed, foundAccount, cancelled
    }

    @Test(.timeLimit(.minutes(1)), arguments: AccountCheck.allCases)
    func `Try again starts a forgotten sign-in over unless the account check settles it`(
        _ check: AccountCheck) async throws
    {
        var logins = 0
        var statusReads = 0
        var cancelSignIn: () async -> Void = {}
        var tapAgain: () async -> Void = {}
        let context = OpenClawChatModelSignInContext(agentID: "fixture-agent", request: { method, params in
            switch method {
            case "models.authLogin":
                logins += 1
                return try JSONEncoder().encode(WizardStartResult(
                    sessionid: #require(params["sessionId"]?.stringValue), done: false,
                    step: WizardStep(id: "code", type: AnyCodable("text"), executor: AnyCodable("client"))))
            case "models.authStatus":
                statusReads += 1
                if statusReads > 1, check != .foundAccount {
                    if check == .cancelled { await cancelSignIn() }
                    throw CancellationError()
                }
                let profiles = statusReads > 1 ? #"{"profileId":"fixture:new","status":"ok"}"# : ""
                return Data(#"""
                {"providers":[{"provider":"fixture","displayName":"Fixture","status":"ok","profiles":[\#(profiles)]}],
                "providerCapabilities":[{"provider":"fixture","loginOptions":[{"id":"fixture/device","label":"Sign in"}]}]}
                """#.utf8)
            case "wizard.cancel":
                await tapAgain()
                throw GatewayResponseError(
                    method: method, code: "INVALID_REQUEST", message: "wizard not found",
                    details: ["code": AnyCodable("WIZARD_NOT_FOUND")])
            default:
                throw GatewayResponseError(method: method, code: "UNAVAILABLE", message: "stopped", details: nil)
            }
        }, isCurrent: { true })
        let model = ChatModelSignInModel(context: context, retryDelay: .zero, onAuthChanged: {})
        cancelSignIn = { await model.cancel() }
        tapAgain = { await model.restart() }
        await model.refresh()
        try await model.start(#require(model.authStatus?.loginOptions.first))
        await model.answer()
        #expect(model.outcome == .stopped)
        await model.restart()

        #expect(logins == (check == .failed ? 2 : 1))
        #expect(model.step?.id == (check == .failed ? "code" : nil))
        #expect(model.outcome == (check == .cancelled ? .unconfirmed : nil))
        #expect(!model.busy)
    }

    enum KeySave: CaseIterable {
        case connectedAgain, neverConnected, otherLogin, answerLost, answerLostTwice, refusedLater, noLongerAllowed
    }

    @Test(arguments: KeySave.allCases)
    func `an API key is saved again until the Gateway answers`(_ kind: KeySave) async {
        var connection = 1
        var saves = 0
        var signedIn: [String] = []
        func context(_ bound: Int) -> OpenClawChatModelSignInContext {
            OpenClawChatModelSignInContext(
                agentID: "fixture-agent",
                canSetAPIKey: bound == 1 || kind != .noLongerAllowed,
                request: { method, params in
                    guard method == "models.authSetApiKey" else {
                        return Data(#"""
                        {"providers":[],"providerCapabilities":[{"provider":"fixture","apiKeySupported":true}]}
                        """#.utf8)
                    }
                    saves += 1
                    #expect(params["apiKey"]?.value as? String == "test-key")
                    if kind == .refusedLater, saves == 2 {
                        throw GatewayResponseError(
                            method: method, code: "FORBIDDEN", message: "missing scope", details: nil)
                    }
                    if kind == .connectedAgain || (kind == .answerLost && saves == 2) {
                        return Data(#"{"provider":"fixture","profileId":"fixture:manual"}"#.utf8)
                    }
                    connection += 1
                    throw CancellationError()
                },
                isCurrent: { connection == bound },
                reconnect: {
                    switch kind {
                    case .neverConnected: .waiting
                    case .otherLogin: .replaced
                    default: .ready(context(connection))
                    }
                })
        }
        let model = ChatModelSignInModel(context: context(1), retryDelay: .zero, onAuthChanged: {})
        model.onSignedIn = { signedIn.append($0) }
        await model.refresh()
        if [.connectedAgain, .neverConnected, .otherLogin].contains(kind) { connection = 2 }
        let result = await model.setAPIKey(provider: "fixture", key: "test-key")

        let isSaved = [.connectedAgain, .answerLost].contains(kind)
        let expected = switch kind {
        case .connectedAgain, .answerLost: "API key saved."
        case .neverConnected: "Couldn’t save the API key. Try again."
        case .otherLogin: "The connection changed. Close sign-in and open it again."
        case .answerLostTwice, .refusedLater, .noLongerAllowed:
            "Couldn’t confirm whether the API key was saved. Refresh before trying again."
        }
        let expectedSaves = switch kind {
        case .neverConnected, .otherLogin: 0
        case .connectedAgain, .noLongerAllowed: 1
        case .answerLost, .answerLostTwice, .refusedLater: 2
        }
        #expect(saves == expectedSaves)
        #expect(result.message == expected)
        #expect(result.needsRetry == (!isSaved && kind != .otherLogin))
        #expect(signedIn == (isSaved ? ["fixture"] : []))
        #expect(!model.busy)
    }

    enum Refusal: CaseIterable {
        case expired, movedOn, stillWaiting, refusedAgain
    }

    @Test(arguments: Refusal.allCases)
    func `a refused answer asks the Gateway where the sign-in stands`(_ kind: Refusal) async throws {
        var reads = 0
        let context = OpenClawChatModelSignInContext(agentID: "fixture-agent", request: { method, params in
            func step(_ id: String) -> Data {
                Data(#"{"done":false,"step":{"id":"\#(id)","type":"text","executor":"client"}}"#.utf8)
            }
            let refusal = GatewayResponseError(
                method: method, code: "INVALID_REQUEST", message: "wizard not running", details: nil)
            switch method {
            case "models.authStatus":
                return Data(
                    #"{"providers":[],"providerCapabilities":[{"loginOptions":[{"id":"fixture/key","label":"Sign in"}]}]}"#
                        .utf8)
            case "models.authLogin":
                return try JSONEncoder().encode(WizardStartResult(
                    sessionid: #require(params["sessionId"]?.stringValue), done: false,
                    step: WizardStep(id: "paste", type: AnyCodable("text"), executor: AnyCodable("client"))))
            case "wizard.next" where params["answer"] != nil:
                throw refusal
            case "wizard.next":
                reads += 1
                switch kind {
                case .expired: return Data(#"{"done":true,"status":"cancelled","error":"cancelled"}"#.utf8)
                case .movedOn: return step("code")
                case .stillWaiting: return step("paste")
                case .refusedAgain: throw refusal
                }
            default:
                throw CancellationError()
            }
        }, isCurrent: { true })
        let model = ChatModelSignInModel(context: context, onAuthChanged: {})
        await model.refresh()
        try await model.start(#require(model.authStatus?.loginOptions.first))
        #expect(model.step?.id == "paste")
        await model.answer()

        #expect(reads == 1)
        #expect(!model.busy)
        switch kind {
        case .expired:
            #expect(model.outcome == .ended(status: nil, error: nil))
            #expect(model.sessionID == nil)
        case .movedOn:
            #expect(model.outcome == nil)
            #expect(model.step?.id == "code")
        case .stillWaiting, .refusedAgain:
            #expect(model.outcome == .stopped)
            #expect(model.step?.id == "paste")
        }
    }

    enum Leaving: CaseIterable {
        case cancel, close, cancelWhileReconnecting, cancelForgotten
    }

    @Test(arguments: Leaving.allCases)
    func `leaving a sign-in ends it on the next connection`(_ kind: Leaving) async throws {
        var connection = 1
        var online = false
        var reconnects = 0
        var asked: [String] = []
        let waits = kind == .cancelWhileReconnecting || kind == .cancelForgotten
        func context(_ bound: Int) -> OpenClawChatModelSignInContext {
            OpenClawChatModelSignInContext(
                agentID: "fixture-agent",
                request: { method, params in
                    if waits, method == "wizard.next" { connection = 2 }
                    guard connection == bound else { throw GatewayNodeSessionRequestError.routeChangedBeforeDispatch }
                    asked.append("\(bound) \(method)")
                    switch method {
                    case "models.authStatus":
                        return Data(
                            #"{"providers":[],"providerCapabilities":[{"loginOptions":[{"id":"fixture/paste","label":"Sign in"}]}]}"#
                                .utf8)
                    case "models.authLogin":
                        return try JSONEncoder().encode(WizardStartResult(
                            sessionid: #require(params["sessionId"]?.stringValue), done: false,
                            step: WizardStep(
                                id: "step", type: AnyCodable(waits ? "progress" : "text"),
                                executor: AnyCodable(waits ? "gateway" : "client"))))
                    case "wizard.cancel" where kind == .cancelForgotten:
                        throw GatewayResponseError(
                            method: method, code: "INVALID_REQUEST", message: "wizard not found",
                            details: ["code": AnyCodable("WIZARD_NOT_FOUND")])
                    case "wizard.cancel":
                        return Data(#"{"status":"cancelled"}"#.utf8)
                    default:
                        throw CancellationError()
                    }
                },
                isCurrent: { connection == bound },
                reconnect: {
                    reconnects += 1
                    return online ? .ready(context(connection)) : .waiting
                })
        }
        let model = ChatModelSignInModel(context: context(1), onAuthChanged: {})
        await model.refresh()
        let option = try #require(model.authStatus?.loginOptions.first)
        let start = Task { await model.start(option) }
        if waits { while reconnects == 0 {
            await Task.yield()
        } } else { await start.value }
        connection = 2
        let before = reconnects
        let leave = Task {
            online = kind == .cancelForgotten
            if kind == .close {
                await model.close()
            } else {
                await model.cancel()
            }
        }
        while reconnects == before {
            await Task.yield()
        }
        if !online { #expect(model.sessionID != nil) }
        online = true
        await leave.value
        await start.value

        #expect(asked.filter { $0.hasSuffix("wizard.cancel") } == ["2 wizard.cancel"])
        #expect(!asked.contains("2 wizard.next"))
        #expect(model.sessionID == nil)
        if kind != .close {
            #expect(model.outcome == (kind == .cancelForgotten ? nil : .ended(status: "cancelled", error: nil)))
        }
    }

    @Test(arguments: [false, true])
    func `cancelling gives up when the connection stays away`(_ closes: Bool) async throws {
        var connection = 1
        var online = false
        var reconnects = 0
        var cancels = 0
        func context(_ bound: Int) -> OpenClawChatModelSignInContext {
            OpenClawChatModelSignInContext(
                agentID: "fixture-agent",
                request: { method, params in
                    guard connection == bound else { throw GatewayNodeSessionRequestError.routeChangedBeforeDispatch }
                    switch method {
                    case "models.authStatus":
                        return Data(
                            #"{"providers":[],"providerCapabilities":[{"loginOptions":[{"id":"fixture/paste","label":"Sign in"}]}]}"#
                                .utf8)
                    case "models.authLogin":
                        return try JSONEncoder().encode(WizardStartResult(
                            sessionid: #require(params["sessionId"]?.stringValue), done: false,
                            step: WizardStep(id: "step", type: AnyCodable("text"), executor: AnyCodable("client"))))
                    case "wizard.cancel":
                        cancels += 1
                        return Data(#"{"status":"cancelled"}"#.utf8)
                    default:
                        throw CancellationError()
                    }
                },
                isCurrent: { connection == bound },
                reconnect: {
                    reconnects += 1
                    return online ? .ready(context(connection)) : .waiting
                })
        }
        let model = ChatModelSignInModel(context: context(1), retryDelay: .milliseconds(1), onAuthChanged: {})
        await model.refresh()
        try await model.start(#require(model.authStatus?.loginOptions.first))
        connection = 2

        if closes {
            await model.close()
            #expect(reconnects > 1400)
            #expect(cancels == 0)
            return
        }
        await model.cancel()
        #expect(reconnects < 20)
        #expect(model.outcome == .cancelUnconfirmed)
        #expect(!model.cancelling)
        #expect(model.step != nil)
        online = true
        await model.answer()
        #expect(model.outcome == .stopped)
        await model.cancel()
        #expect(cancels == 1)
        #expect(model.sessionID == nil)
        #expect(model.outcome == .ended(status: "cancelled", error: nil))
    }

    @Test func `an answer waits for the next connection and keeps what was typed`() async throws {
        var connection = 1
        var answers: [String] = []
        func context(_ bound: Int) -> OpenClawChatModelSignInContext {
            OpenClawChatModelSignInContext(
                agentID: "fixture-agent",
                request: { method, params in
                    switch method {
                    case "models.authStatus":
                        return Data(
                            #"{"providers":[],"providerCapabilities":[{"loginOptions":[{"id":"fixture/paste","label":"Sign in"}]}]}"#
                                .utf8)
                    case "models.authLogin":
                        return try JSONEncoder().encode(WizardStartResult(
                            sessionid: #require(params["sessionId"]?.stringValue), done: false,
                            step: WizardStep(id: "paste", type: AnyCodable("text"), executor: AnyCodable("client"))))
                    case "wizard.next":
                        let answer = params["answer"]?.dictionaryValue?["value"]?.stringValue
                        answers.append("\(bound) \(answer ?? "none")")
                        if bound == 2 {
                            connection = 3
                            throw CancellationError()
                        }
                        return Data(
                            #"{"done":false,"step":{"id":"paste","type":"text","executor":"client"}}"#.utf8)
                    default:
                        throw CancellationError()
                    }
                },
                isCurrent: { connection == bound },
                reconnect: { .ready(context(connection)) })
        }
        let model = ChatModelSignInModel(context: context(1), onAuthChanged: {})
        await model.refresh()
        try await model.start(#require(model.authStatus?.loginOptions.first))
        model.text = "made-up-code"
        connection = 2
        await model.answer()

        #expect(answers == ["2 made-up-code", "3 none"])
        #expect(model.sessionID != nil)
        #expect(model.step?.id == "paste")
        #expect(model.text == "made-up-code")
        #expect(model.outcome == nil)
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
