import Foundation
import Observation
import OpenClawKit
import OpenClawProtocol
import SwiftUI

public enum OpenClawChatModelSignInReconnect: Sendable {
    case waiting
    /// Another Gateway or login took over.
    case replaced
    case ready(OpenClawChatModelSignInContext)
}

/// Requests stay bound to the agent and physical connection captured when the sheet opens.
public struct OpenClawChatModelSignInContext: Sendable {
    public let agentID: String
    public let canRemoveSignIn: Bool
    public let canStartSignIn: Bool
    public let canSetAPIKey: Bool
    public let canCheckConnection: Bool
    public let request: @MainActor @Sendable (String, [String: AnyCodable]) async throws -> Data
    public internal(set) var isCurrent: @MainActor @Sendable () async -> Bool
    public internal(set) var reconnect: @MainActor @Sendable () async -> OpenClawChatModelSignInReconnect

    public init(
        agentID: String,
        canRemoveSignIn: Bool = false,
        canStartSignIn: Bool = true,
        canSetAPIKey: Bool = false,
        canCheckConnection: Bool = false,
        request: @escaping @MainActor @Sendable (String, [String: AnyCodable]) async throws -> Data,
        isCurrent: @escaping @MainActor @Sendable () async -> Bool,
        reconnect: @escaping @MainActor @Sendable () async -> OpenClawChatModelSignInReconnect = { .replaced })
    {
        self.agentID = agentID
        self.canRemoveSignIn = canRemoveSignIn
        self.canStartSignIn = canStartSignIn
        self.canSetAPIKey = canSetAPIKey
        self.canCheckConnection = canCheckConnection
        self.request = request
        self.isCurrent = isCurrent
        self.reconnect = reconnect
    }
}

struct ChatModelAuthStatus: Decodable {
    struct Capability: Decodable {
        /// The provider these options sign in to; the phone groups options by it.
        let provider: String?
        let loginOptions: [LoginOption]?
        let apiKeySupported: Bool?
    }

    struct LoginOption: Decodable, Identifiable, Equatable {
        let id: String
        let label: String
        let hint: String?
        let groupLabel: String?
        var kind: String?
    }

    struct Expiry: Decodable, Equatable {
        /// Milliseconds since 1970.
        let at: Double
    }

    struct Profile: Decodable, Equatable {
        let profileId: String
        let type: String?
        let status: String?
        let displayName: String?
        let email: String?
        let planLabel: String?
        let expiry: Expiry?
        /// Only saved sign-ins this server can remove carry it.
        let logoutSupported: Bool?
        var source: String?
        var provider: String?

        var isUsable: Bool {
            self.status != "expired" && self.status != "missing"
        }
    }

    struct Usage: Decodable, Equatable {
        struct Window: Decodable, Equatable {
            let label: String
            let usedPercent: Double
            let resetAt: Double?
        }

        let windows: [Window]
        let plan: String?
        let authProfileId: String?
    }

    struct NativeAuth: Decodable, Equatable {
        let kind: String?
        let plan: String?
    }

    struct APIKey: Decodable, Equatable {
        /// "config" or "env".
        let source: String?
    }

    struct Provider: Decodable, Identifiable {
        let provider: String
        /// The credential owner when it differs from `provider`, such as a CLI-backed runtime.
        let authProvider: String?
        let displayName: String
        let status: String
        let expiry: Expiry?
        let profiles: [Profile]?
        let nativeAuth: NativeAuth?
        let apiKey: APIKey?
        let usage: Usage?
        var id: String {
            self.provider
        }

        var statusLabel: String {
            switch self.status {
            case "ok", "static": String(localized: "Connected")
            case "expiring": String(localized: "Sign-in expires soon")
            case "expired": String(localized: "Sign-in expired")
            case "missing": String(localized: "Sign-in needed")
            default: String(localized: "Status unavailable")
            }
        }
    }

    let providers: [Provider]
    let providerCapabilities: [Capability]?
    let unavailable: [String: AnyCodable]?

    var loginOptions: [LoginOption] {
        var seen = Set<String>()
        return (self.providerCapabilities ?? []).flatMap { $0.loginOptions ?? [] }
            .filter { seen.insert($0.id).inserted }
    }
}

/// What the last load, sign-in or sign-out came to. Each platform words it for its own screen.
enum ChatModelSignInOutcome: Equatable {
    /// Account status could not be read.
    case loadFailed
    /// The server has not finished preparing account status.
    case statusNotReady
    /// The server refused to start the sign-in.
    case startFailed
    /// The connection the sheet opened on is gone; nothing more can be sent on it.
    case connectionChanged
    /// A step failed in transit.
    case stopped
    case cancelUnconfirmed
    case finished
    /// The sign-in ended without finishing: cancelled, or failed with the server's reason.
    case ended(status: String?, error: String?)
    /// The server no longer has the sign-in, so its result is unknown.
    case unconfirmed
    /// It ended, and the status read after it failed.
    case endedStatusUnknown
    /// The server rejected an answer and asks the same step again.
    case stepError(String)
    case signOutFailed
}

@MainActor
@Observable
final class ChatModelSignInModel {
    private(set) var authStatus: ChatModelAuthStatus?
    private(set) var step: WizardStep?
    private(set) var sessionID: String?
    private(set) var busy = false
    private(set) var cancelling = false
    private(set) var outcome: ChatModelSignInOutcome?
    /// The option of the sign-in running now, or of the last one, so its outcome shows under it.
    private(set) var attempt: ChatModelAuthStatus.LoginOption?
    /// The provider whose sign-out is in flight.
    private(set) var signingOut: String?
    var text = ""
    var selection = 0
    var confirmation = false
    private var context: OpenClawChatModelSignInContext
    private let onAuthChanged: @MainActor () async -> Void
    var onSignedIn: ((String) -> Void)?
    private var closed = false
    private var cancelRequested = false
    private var isRestarting = false
    private var accountsBeforeSignIn: Set<String> = []
    private var accountLookup: Task<Bool, Never>?
    private let retryDelay: Duration

    init(
        context: OpenClawChatModelSignInContext,
        retryDelay: Duration = .seconds(1),
        onAuthChanged: @escaping @MainActor () async -> Void)
    {
        self.context = context
        self.retryDelay = retryDelay
        self.onAuthChanged = onAuthChanged
    }

    func refresh() async {
        guard !self.busy, self.sessionID == nil, !self.closed else { return }
        self.busy = true
        defer { self.busy = false }
        do {
            try await self.readStatus()
        } catch {
            let current = await self.context.isCurrent()
            guard !self.closed else { return }
            if current {
                self.outcome = .loadFailed
            } else {
                self.authStatus = nil
                self.outcome = .connectionChanged
            }
        }
    }

    /// Pull to refresh on the phone: a load problem from before gives way to the fresh read.
    func reload() async {
        switch self.outcome {
        case .loadFailed, .statusNotReady: self.outcome = nil
        default: break
        }
        await self.refresh()
    }

    func start(_ option: ChatModelAuthStatus.LoginOption) async {
        guard self.canStartSignIn, !self.busy, !self.closed, self.sessionID == nil,
              self.authStatus?.loginOptions.contains(where: { $0.id == option.id }) == true
        else { return }
        let id = UUID().uuidString
        self.sessionID = id
        self.cancelRequested = false
        self.outcome = nil
        self.attempt = option
        self.accountsBeforeSignIn = self.usableAccounts(of: option)
        self.step = nil
        await self.run(id) {
            let data: Data
            do {
                try await self.requireConnection(id)
                data = try await self.context.request("models.authLogin", [
                    "sessionId": AnyCodable(id), "agentId": AnyCodable(self.context.agentID),
                    "authChoice": AnyCodable(option.id),
                ])
            } catch let error as GatewayResponseError {
                if self.sessionID == id { self.sessionID = nil }
                self.outcome = .startFailed
                throw error
            } catch let error as GatewayNodeSessionRequestError {
                if self.sessionID == id { self.sessionID = nil }
                self.outcome = .connectionChanged
                throw error
            }
            let result = try JSONDecoder().decode(WizardStartResult.self, from: data)
            if self.closed || self.cancelRequested {
                try await self.closeSession(id)
            } else {
                guard await self.context.isCurrent(), !self.closed else { throw CancellationError() }
                try await self.advance(id, result: WizardNextResult(
                    done: result.done, step: result.step, status: result.status, error: result.error))
            }
        }
    }

    func answer() async {
        guard let id = self.sessionID, !self.busy, !self.cancelling, !self.closed else { return }
        self.cancelRequested = false
        if self.outcome == .cancelUnconfirmed { self.outcome = nil }
        var params = ["sessionId": AnyCodable(id)]
        if let step = self.step, wizardStepExecutor(step) != "gateway" {
            let value: AnyCodable?
            switch wizardStepType(step) {
            case "text": value = AnyCodable(self.text)
            case "confirm": value = AnyCodable(self.confirmation)
            case "select":
                let options = parseWizardOptions(step.options)
                value = options.indices.contains(self.selection) ? options[self.selection].value : nil
            default: value = nil
            }
            var answer = ["stepId": AnyCodable(step.id)]
            if let value { answer["value"] = value }
            params["answer"] = AnyCodable(answer)
        }
        await self.run(id) {
            try await self.requireConnection(id)
            let data = try await self.request("wizard.next", params)
            try await self.advance(id, result: JSONDecoder().decode(WizardNextResult.self, from: data))
        }
    }

    /// The Google AI Ultra sign-in page that returns to `http://127.0.0.1:<port>` can return to this device, wherever
    /// the
    /// Gateway runs, so the app listens there while the page is open.
    static func loopbackRedirect(of step: WizardStep, authChoice: String?) -> ChatModelSignInLoopback.Redirect? {
        guard authChoice == "google/google-ai-ultra" else { return nil }
        guard wizardStepType(step) == "text", wizardStepExecutor(step) != "gateway",
              let url = step.externalurl.flatMap(URL.init(string:)), url.scheme == "https" || url.scheme == "http",
              let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let state = query.first(where: { $0.name == "state" })?.value, !state.isEmpty,
              query.filter({ $0.name == "state" }).count == 1,
              let redirect = query.first(where: { $0.name == "redirect_uri" })?.value
                  .flatMap(URLComponents.init(string:)),
                  redirect.scheme == "http", redirect.host == "127.0.0.1",
                  let port = redirect.port.flatMap(UInt16.init(exactly:)), port > 0
        else { return nil }
        return .init(
            url: url,
            port: port,
            path: redirect.percentEncodedPath.isEmpty ? "/" : redirect.percentEncodedPath,
            state: state)
    }

    /// The redirect answers only the step whose page produced it, as a paste would.
    func answerRedirect(_ redirect: String, stepID: String) async {
        guard self.step?.id == stepID else { return }
        self.text = redirect
        await self.answer()
    }

    func cancel() async {
        guard let id = self.sessionID, !self.cancelling else { return }
        self.cancelRequested = true
        if let accountLookup {
            self.isRestarting = false
            accountLookup.cancel()
            return
        }
        self.cancelling = true
        if self.outcome == .cancelUnconfirmed { self.outcome = nil }
        defer { self.cancelling = false }
        do {
            try await self.closeSession(id)
        } catch where Self.isUnknownSession(error) && (!self.busy || self.step != nil) {
            if await self.retireIfContextLost(id) { return }
            self.cancelling = false
            self.busy = true
            defer { self.busy = false }
            await self.finish(id, .unconfirmed)
        } catch {
            if await !self.canCancelLater(), await self.retireIfContextLost(id) { return }
            if self.sessionID == id, !self.closed {
                self.outcome = .cancelUnconfirmed
            }
        }
    }

    func restart() async {
        guard !self.isRestarting else { return }
        self.isRestarting = true
        defer { self.isRestarting = false }
        await self.cancel()
        guard self.isRestarting, let attempt = self.attempt,
              self.usableAccounts(of: attempt).isSubset(of: self.accountsBeforeSignIn)
        else { return }
        await self.start(attempt)
    }

    private func canCancelLater() async -> Bool {
        switch await self.context.reconnect() {
        case .waiting: true
        case let .ready(context): context.canStartSignIn
        case .replaced: false
        }
    }

    /// Removes the provider's saved sign-ins the server marked removable, then reads status again.
    func signOut(provider: String, profileIDs: [String]) async {
        guard !self.busy, self.sessionID == nil, !self.closed, !profileIDs.isEmpty else { return }
        self.busy = true
        self.signingOut = provider
        self.outcome = nil
        self.attempt = nil
        defer {
            self.busy = false
            self.signingOut = nil
        }
        do {
            _ = try await self.request("models.authLogout", [
                "agentId": AnyCodable(self.context.agentID), "provider": AnyCodable(provider),
                "profileIds": AnyCodable(profileIDs.map(AnyCodable.init)),
            ])
            try await self.readStatus()
            if await self.context.isCurrent(), !self.closed { await self.onAuthChanged() }
        } catch {
            guard !self.closed else { return }
            if await !(self.context.isCurrent()) {
                self.authStatus = nil
                self.outcome = .connectionChanged
            } else {
                self.outcome = .signOutFailed
            }
        }
    }

    var canStartSignIn: Bool {
        self.context.canStartSignIn
    }

    func canRemoveSignIn(provider: String, profileID: String) -> Bool {
        self.context.canRemoveSignIn && self.authStatus?.providers.first { $0.provider == provider }?
            .profiles?.contains { $0.profileId == profileID && $0.logoutSupported == true } == true
    }

    func removeSignIn(provider: String, profileID: String) async {
        guard self.canRemoveSignIn(provider: provider, profileID: profileID) else { return }
        await self.signOut(provider: provider, profileIDs: [profileID])
    }

    var canCheckConnection: Bool {
        self.context.canCheckConnection
    }

    var canSetAPIKey: Bool {
        self.context.canSetAPIKey
    }

    /// A successful probe proves at least one route works, not that all accounts work.
    func checkConnection(provider: String) async -> String {
        struct Receipt: Decodable {
            let status: String
            let error: String?
        }
        guard self.canCheckConnection, !self.busy, self.sessionID == nil else {
            return String(localized: "Can’t check the connection right now.")
        }
        self.busy = true
        defer { self.busy = false }
        do {
            let data = try await request("models.probe", [
                "provider": AnyCodable(provider), "agentId": AnyCodable(context.agentID),
            ])
            let receipt = try JSONDecoder().decode(Receipt.self, from: data)
            if receipt.status == "ok" {
                return String(localized: "Provider responded.")
            }
            return receipt.error?.trimmedNonEmpty ?? String(localized: "Couldn’t verify the connection.")
        } catch {
            return String(localized: "Couldn’t verify the connection.")
        }
    }

    /// Sets the provider’s key, not an arbitrary named profile. The secret is never retained by the model.
    func setAPIKey(provider: String, key: String) async -> (message: String, needsRetry: Bool) {
        struct Receipt: Decodable {
            let provider: String
            let profileId: String
            let warning: String?
            let billingRouteWarnings: [String]?
        }
        guard self.canSetAPIKey, !self.busy, self.sessionID == nil, let key = key.trimmedNonEmpty,
              authStatus?.providerCapabilities?.contains(where: {
                  $0.provider == provider && $0.apiKeySupported == true
              }) == true
        else { return (String(localized: "Can’t update the API key right now."), true) }
        self.busy = true
        defer { self.busy = false }
        var wasSent = false
        for _ in 0..<2 {
            guard await self.waitForConnection(), self.canSetAPIKey else { break }
            wasSent = true
            do {
                let data = try await self.request("models.authSetApiKey", [
                    "provider": AnyCodable(provider), "agentId": AnyCodable(self.context.agentID),
                    "apiKey": AnyCodable(key),
                ])
                let receipt = try JSONDecoder().decode(Receipt.self, from: data)
                do { try await self.readStatus() } catch { self.outcome = .loadFailed }
                if await self.context.isCurrent(), !self.closed {
                    self.onSignedIn?(provider)
                    await self.onAuthChanged()
                }
                let saved = receipt.warning?.trimmedNonEmpty != nil
                    ? String(localized: "API key saved, but some provider settings couldn’t be updated.")
                    : String(localized: "API key saved.")
                // Billing-route notices come from the Gateway and describe a successful save.
                let notices = (receipt.billingRouteWarnings ?? []).compactMap(\.trimmedNonEmpty)
                return (([saved] + notices).joined(separator: "\n"), false)
            } catch is GatewayResponseError {
                break
            } catch {
                continue
            }
        }
        let isReplaced = self.outcome == .connectionChanged
        let message = if wasSent {
            String(localized: "Couldn’t confirm whether the API key was saved. Refresh before trying again.")
        } else if isReplaced {
            String(localized: "The connection changed. Close sign-in and open it again.")
        } else {
            String(localized: "Couldn’t save the API key. Try again.")
        }
        return (message, !isReplaced)
    }

    private func waitForConnection() async -> Bool {
        for _ in 0..<30 where !self.closed && !Task.isCancelled {
            if await self.context.isCurrent() { return true }
            switch await self.context.reconnect() {
            case .waiting: try? await Task.sleep(for: self.retryDelay)
            case .replaced:
                self.authStatus = nil
                self.outcome = .connectionChanged
                return false
            case let .ready(context): self.context = context
            }
        }
        return false
    }

    private func readSavedAccounts(reconnect: () async -> Bool) async -> Bool {
        for _ in 0..<30 where !self.closed {
            if await !(self.context.isCurrent()), await !reconnect() { return false }
            do {
                if try await self.readStatus() { return true }
            } catch {
                if await self.context.isCurrent() { return false }
            }
            if Task.isCancelled { return false }
            try? await Task.sleep(for: self.retryDelay)
        }
        return false
    }

    private func usableAccounts(of option: ChatModelAuthStatus.LoginOption) -> Set<String> {
        guard let provider = self.provider(of: option) else { return [] }
        return Set(self.profiles(of: provider).filter { $0.isUsable && ($0.provider ?? provider) == provider }
            .map(\.profileId))
    }

    private func profiles(of provider: String?) -> [ChatModelAuthStatus.Profile] {
        (self.authStatus?.providers ?? []).filter { $0.provider == provider || $0.authProvider == provider }
            .flatMap { $0.profiles ?? [] }
    }

    private func provider(of option: ChatModelAuthStatus.LoginOption) -> String? {
        self.authStatus?.providerCapabilities?.first {
            $0.loginOptions?.contains { $0.id == option.id } == true
        }?.provider
    }

    func close() async {
        self.closed = true
        await self.cancel()
    }

    private func run(_ id: String, operation: () async throws -> Void) async {
        self.busy = true
        defer { self.busy = false }
        do {
            try await operation()
        } catch {
            if await self.resume(id, after: error) || self.cancelling || self.outcome == .cancelUnconfirmed { return }
            let cancellationAlreadyRequested = self.cancelRequested
            if await self.retireIfContextLost(id) {
                if !cancellationAlreadyRequested { try? await self.closeSession(id) }
            } else if !self.closed, self.sessionID == id, !self.cancelRequested {
                self.outcome = .stopped
            }
        }
    }

    private func resume(_ id: String, after failure: any Error) async -> Bool {
        var failure = failure
        var wasRefused = false
        while self.sessionID == id, !self.cancelRequested, !self.closed {
            if Self.isUnknownSession(failure) {
                await self.finish(id, .unconfirmed)
                return true
            }
            if await self.context.isCurrent() {
                guard failure is GatewayResponseError, !wasRefused else { return false }
                wasRefused = true
            } else {
                guard await self.reconnect(id) else { return false }
                wasRefused = false
            }
            do {
                let data = try await self.request("wizard.next", ["sessionId": AnyCodable(id)])
                let result = try JSONDecoder().decode(WizardNextResult.self, from: data)
                if wasRefused, !result.done, result.step?.id == self.step?.id { return false }
                try await self.advance(id, result: result)
                return true
            } catch {
                failure = error
            }
        }
        return false
    }

    private func requireConnection(_ id: String) async throws {
        if await !(self.context.isCurrent()), await !(self.reconnect(id)) { throw CancellationError() }
        guard !self.closed else { throw CancellationError() }
    }

    private func reconnect(_ id: String, leaving: Bool = false) async -> Bool {
        var attempts = 0
        while self.sessionID == id, leaving || !self.cancelRequested && !self.closed, !Task.isCancelled {
            switch await self.context.reconnect() {
            case .waiting:
                attempts += 1
                if leaving, attempts > (self.closed ? 1500 : 10) { return false }
                try? await Task.sleep(for: self.retryDelay)
            case .replaced:
                return false
            case let .ready(context):
                guard context.canStartSignIn, self.sessionID == id, leaving || !self.cancelRequested
                else { return false }
                self.context = context
                return true
            }
        }
        return false
    }

    private static func isUnknownSession(_ error: any Error) -> Bool {
        (error as? GatewayResponseError)?.details["code"]?.stringValue == "WIZARD_NOT_FOUND"
    }

    private func retireIfContextLost(_ id: String) async -> Bool {
        guard await !(self.context.isCurrent()) else { return false }
        guard self.sessionID == id else { return true }
        // Pending admission retains its captured id and still closes any late server session.
        self.cancelRequested = true
        self.sessionID = nil
        self.step = nil
        self.authStatus = nil
        self.outcome = .connectionChanged
        return true
    }

    private func advance(_ id: String, result first: WizardNextResult) async throws {
        var result = first
        while !self.closed, self.sessionID == id, !self.cancelRequested {
            if result.done {
                await self.finish(id, status: wizardStatusString(result.status), error: result.error)
                return
            }
            let preservesInput = self.step?.id == result.step?.id
            self.step = result.step
            self.outcome = result.error.map { .stepError($0) }
            if !preservesInput {
                self.text = anyCodableString(result.step?.initialvalue)
                self.confirmation = anyCodableBool(result.step?.initialvalue)
                self.selection = parseWizardOptions(result.step?.options).firstIndex {
                    anyCodableEqual($0.value, result.step?.initialvalue)
                } ?? 0
            }
            if let step = result.step, wizardStepExecutor(step) != "gateway" { return }
            let data = try await self.request("wizard.next", ["sessionId": AnyCodable(id)])
            result = try JSONDecoder().decode(WizardNextResult.self, from: data)
        }
    }

    private func closeSession(_ id: String) async throws {
        if await !(self.context.isCurrent()) { _ = await self.reconnect(id, leaving: true) }
        let data = try await self.context.request("wizard.cancel", [
            "sessionId": AnyCodable(id), "closeInput": AnyCodable(true),
        ])
        let result = try JSONDecoder().decode(WizardStatusResult.self, from: data)
        await self.finish(id, status: wizardStatusString(result.status), error: result.error)
    }

    private func finish(_ id: String, status: String?, error: String?) async {
        if status == "cancelled", !self.cancelRequested {
            await self.finish(id, .ended(status: nil, error: nil))
            return
        }
        await self.finish(id, error == nil && status == "done" ? .finished : .ended(status: status, error: error))
    }

    private func finish(_ id: String, _ outcome: ChatModelSignInOutcome) async {
        guard self.sessionID == id, self.accountLookup == nil else { return }
        self.step = nil
        var isSettled = false
        if outcome == .unconfirmed {
            let leaving = self.cancelRequested
            self.outcome = nil
            let lookup = Task { await self.readSavedAccounts { await self.reconnect(id, leaving: leaving) } }
            self.accountLookup = lookup
            let hasRead = await lookup.value
            self.accountLookup = nil
            if await self.retireIfContextLost(id) { return }
            isSettled = hasRead && (leaving || self.attempt.map {
                !self.usableAccounts(of: $0).isSubset(of: self.accountsBeforeSignIn)
            } == true)
        }
        self.sessionID = nil
        guard await self.context.isCurrent(), !self.closed else { return }
        self.outcome = isSettled ? nil : outcome
        // Native login publishes credentials before settling, including writes followed by errors.
        if outcome != .unconfirmed {
            do { try await self.readStatus() } catch { self.outcome = .endedStatusUnknown }
        }
        if await self.context.isCurrent(), !self.closed {
            if case .finished = self.outcome, let option = self.attempt,
               let provider = self.provider(of: option) { self.onSignedIn?(provider) }
            await self.onAuthChanged()
        }
    }

    @discardableResult
    private func readStatus() async throws -> Bool {
        let data = try await self.request("models.authStatus", ["agentId": AnyCodable(self.context.agentID)])
        let status = try JSONDecoder().decode(ChatModelAuthStatus.self, from: data)
        guard status.unavailable == nil else {
            // Status is still being prepared; keep the last usable account data.
            if self.accountLookup == nil, self.outcome != .unconfirmed { self.outcome = .statusNotReady }
            return false
        }
        self.authStatus = status
        switch self.outcome {
        case .loadFailed, .statusNotReady, .endedStatusUnknown: self.outcome = nil
        default: break
        }
        return true
    }

    private func request(_ method: String, _ params: [String: AnyCodable]) async throws -> Data {
        guard await self.context.isCurrent(), !self.closed else { throw CancellationError() }
        let data = try await self.context.request(method, params)
        guard await self.context.isCurrent(), !self.closed else { throw CancellationError() }
        return data
    }
}

#if os(macOS)
@MainActor
struct OpenClawChatModelSignInSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State private var model: ChatModelSignInModel

    init(context: OpenClawChatModelSignInContext, onAuthChanged: @escaping @MainActor () async -> Void) {
        self._model = State(initialValue: ChatModelSignInModel(context: context, onAuthChanged: onAuthChanged))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Model sign-in").font(OpenClawChatTypography.heading(level: 2))
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let step = self.model.step {
                        self.wizardStep(step)
                    } else if self.model.sessionID == nil {
                        self.accounts
                    }
                    if self.model.busy || self.model.cancelling { ProgressView() }
                    if let message = self.model.outcome.map(Self.message) {
                        Text(message).font(OpenClawChatTypography.callout).textSelection(.enabled)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack {
                Button { self.dismiss() } label: {
                    Text("Close").font(OpenClawChatTypography.body)
                }
                if self.model.sessionID != nil {
                    Button { Task { await self.model.cancel() } } label: {
                        Text("Cancel sign-in").font(OpenClawChatTypography.body)
                    }.disabled(self.model.cancelling)
                } else {
                    Button { Task { await self.model.refresh() } } label: {
                        Text("Refresh").font(OpenClawChatTypography.body)
                    }.disabled(self.model.busy)
                }
            }
        }
        .padding(24)
        .frame(idealWidth: 460, idealHeight: 480)
        .task { await self.model.refresh() }
        .onDisappear { Task { await self.model.close() } }
    }

    private static func message(_ outcome: ChatModelSignInOutcome) -> String {
        switch outcome {
        case .loadFailed:
            String(localized: "Could not load sign-in options. Check the connection or update your Gateway.")
        case .statusNotReady:
            String(localized: "Account status is not ready. Refresh after setup finishes.")
        case .startFailed:
            String(localized: "Sign-in could not start. Refresh the options or use Models in the web app.")
        case .connectionChanged:
            String(localized: "The connection changed. Close sign-in and open it again.")
        case .stopped:
            String(localized: "Sign-in stopped. Check the connection, then cancel this attempt and retry.")
        case .cancelUnconfirmed:
            String(localized: "Cancellation is not confirmed. Check the connection and try Cancel again.")
        case .finished:
            String(localized: "Sign-in finished.")
        case .ended:
            String(localized: "Sign-in ended. Review the account status before trying again.")
        case .unconfirmed:
            String(localized: "Couldn’t confirm the last sign-in. If something’s missing, sign in again.")
        case .endedStatusUnknown:
            String(localized: "Sign-in ended, but account status could not be loaded. Refresh to check it.")
        case let .stepError(message):
            message
        case .signOutFailed:
            // macOS offers no sign-out; kept for completeness.
            String(localized: "Sign-in ended. Review the account status before trying again.")
        }
    }

    private var accounts: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(self.model.authStatus?.providers ?? []) { provider in
                HStack {
                    Text(provider.displayName).font(OpenClawChatTypography.body)
                    Spacer()
                    Text(provider.statusLabel).font(OpenClawChatTypography.caption)
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("model-auth-provider-\(provider.id)")
            }
            ForEach(self.model.authStatus?.loginOptions ?? []) { option in
                Button { Task { await self.model.start(option) } } label: {
                    VStack(alignment: .leading) {
                        Text(option.label).font(OpenClawChatTypography.body)
                        if let hint = option.hint { Text(hint).font(OpenClawChatTypography.caption) }
                    }
                }.disabled(self.model.busy)
            }
            if self.model.authStatus?.loginOptions.isEmpty == true {
                Text("No native sign-in options are available. Open Models in the web app, or update the Gateway.")
                    .font(OpenClawChatTypography.callout)
            }
        }
    }

    @ViewBuilder
    private func wizardStep(_ step: WizardStep) -> some View {
        @Bindable var model = self.model
        if let title = step.title { Text(title).font(OpenClawChatTypography.headline) }
        if let message = step.message {
            Text(message).font(OpenClawChatTypography.callout).textSelection(.enabled)
        }
        if let code = parseWizardDeviceCode(step.devicecode) {
            Text(code.code).font(OpenClawChatTypography.mono(size: 24, weight: .semibold, relativeTo: .title2))
                .textSelection(.enabled)
            if let message = code.message { Text(message).font(OpenClawChatTypography.callout) }
        }
        if let rawURL = step.externalurl, let url = URL(string: rawURL),
           url.scheme == "https" || url.scheme == "http", url.host != nil
        {
            Link(destination: url) {
                Text("Open sign-in page").font(OpenClawChatTypography.body)
            }
            .accessibilityIdentifier("model-auth-external-url")
        }
        if wizardStepExecutor(step) != "gateway" {
            switch wizardStepType(step) {
            case "text":
                if step.sensitive == true {
                    SecureField(text: $model.text) {
                        Text(step.placeholder ?? String(localized: "Value")).font(OpenClawChatTypography.body)
                    }.font(OpenClawChatTypography.body)
                } else {
                    TextField(text: $model.text) {
                        Text(step.placeholder ?? String(localized: "Value")).font(OpenClawChatTypography.body)
                    }.font(OpenClawChatTypography.body)
                }
            case "confirm":
                Toggle(isOn: $model.confirmation) {
                    Text("Confirm").font(OpenClawChatTypography.body)
                }
                #if os(iOS)
                .tint(OpenClawChatTheme.switchOn)
                #endif
            case "select":
                Picker(selection: $model.selection) {
                    ForEach(Array(parseWizardOptions(step.options).enumerated()), id: \.offset) { index, option in
                        Text(option.label).font(OpenClawChatTypography.body).tag(index)
                    }
                } label: {
                    Text("Option").font(OpenClawChatTypography.body)
                }
            default: EmptyView()
            }
            Button { Task { await self.model.answer() } } label: {
                Text("Continue").font(OpenClawChatTypography.body)
            }.disabled(self.model.busy || self.model.cancelling)
        }
    }
}
#endif
