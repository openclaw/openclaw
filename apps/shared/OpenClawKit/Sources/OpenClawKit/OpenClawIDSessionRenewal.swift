import Foundation
import Synchronization

/// Where an app keeps its Discovery session and the issuer refresh token that renews it.
public protocol OpenClawIDSessionStorage: Sendable {
    /// The saved session with its refresh token, expired or not.
    func load() -> OpenClawIDDiscoverySession?
    /// Saves the session and its refresh token together; nil deletes both.
    func save(_ session: OpenClawIDDiscoverySession?)
}

/// The Discovery session and the refresh token as two device-only Keychain items of one service.
public struct OpenClawIDSessionKeychainStore: OpenClawIDSessionStorage {
    public let service: String

    public init(service: String) {
        self.service = service
    }

    public func load() -> OpenClawIDDiscoverySession? {
        guard let text = GenericPasswordKeychainStore.loadString(service: self.service, account: "discovery"),
              let fields = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
              let token = fields["token"] as? String, let account = fields["account_id"] as? String,
              let expires = (fields["expires_at"] as? NSNumber)?.int64Value
        else { return nil }
        return .init(
            token: token,
            accountID: account,
            email: fields["email"] as? String,
            expiresAt: expires,
            refreshToken: GenericPasswordKeychainStore.loadString(service: self.service, account: "refresh"))
    }

    public func save(_ session: OpenClawIDDiscoverySession?) {
        guard let session else {
            GenericPasswordKeychainStore.delete(service: self.service, account: "refresh")
            GenericPasswordKeychainStore.delete(service: self.service, account: "discovery")
            return
        }
        if let refreshToken = session.refreshToken {
            GenericPasswordKeychainStore.saveString(refreshToken, service: self.service, account: "refresh")
        } else {
            GenericPasswordKeychainStore.delete(service: self.service, account: "refresh")
        }
        var fields: [String: Any] = [
            "token": session.token, "account_id": session.accountID, "expires_at": session.expiresAt,
        ]
        fields["email"] = session.email
        guard let data = try? JSONSerialization.data(withJSONObject: fields),
              let text = String(data: data, encoding: .utf8) else { return }
        GenericPasswordKeychainStore.saveString(text, service: self.service, account: "discovery")
    }
}

/// Keeps one saved Discovery session alive with its issuer refresh token. Renewal, the reaction
/// to a refused session and sign-out run one at a time, so a refresh token is spent at most once.
public actor OpenClawIDSessionRenewal {
    /// A session with less than this many seconds left is renewed.
    public static let lead: Int64 = 3600
    /// A held ID token with less than this many seconds left is replaced by a new refresh.
    public static let idTokenLead: Int64 = 300

    /// An ID token from a refresh whose Discovery session was not created yet, with the refresh
    /// token it was issued beside.
    private struct HeldIDToken {
        let token: String
        let expiresAt: Int64
        let refreshToken: String
    }

    private let storage: any OpenClawIDSessionStorage
    private let issuer: OpenClawIDIssuer
    private let discovery: OpenClawIDDiscoveryAccount
    private let now: @Sendable () -> Int64
    private var running: Task<OpenClawIDDiscoverySession?, Never>?
    private var held: HeldIDToken?
    /// Counts sign-ins saved through `replace(with:)`. Held while storage is checked and written,
    /// so a sign-in is never overwritten by a renewal or sign-out that read the storage before it.
    private let signIns = Mutex<UInt64>(0)

    public init(
        storage: any OpenClawIDSessionStorage,
        issuer: OpenClawIDIssuer,
        discovery: OpenClawIDDiscoveryAccount,
        now: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970) })
    {
        self.storage = storage
        self.issuer = issuer
        self.discovery = discovery
        self.now = now
    }

    /// The saved session, renewed first when it is missing or within `lead` of expiry. A failed
    /// renewal keeps everything for the next call; a refused refresh token deletes the session.
    public func session() async -> OpenClawIDDiscoverySession? {
        if let running { return await running.value }
        return await self.exclusive { await $0.renew(refused: nil) }
    }

    /// Discovery refused `session`. While it is still the saved one, it is renewed regardless of
    /// its expiry, or deleted when it has no refresh token.
    public func refused(_ session: OpenClawIDDiscoverySession) async -> OpenClawIDDiscoverySession? {
        await self.exclusive { await $0.renew(refused: session.token) }
    }

    /// Saves a newly signed-in session. A refresh token it replaces is revoked at the issuer in
    /// the background; saving never waits for the issuer.
    public nonisolated func replace(with session: OpenClawIDDiscoverySession?) {
        let replaced = self.signIns.withLock { count in
            let replaced = self.storage.load()?.refreshToken
            self.storage.save(session)
            count &+= 1
            return replaced
        }
        guard let replaced, replaced != session?.refreshToken else { return }
        let issuer = self.issuer
        Task.detached { try? await issuer.revoke(replaced) }
    }

    /// Revokes the refresh token at the issuer, then deletes the session and the token. Deletion
    /// does not depend on the issuer answering. A sign-in saved after sign-out was asked for is
    /// kept and not revoked.
    public func signOut() async {
        let requested = self.signIns.withLock { $0 }
        _ = await self.exclusive { renewal in
            renewal.held = nil
            guard let saved = renewal.signIns.withLock({ $0 == requested ? renewal.storage.load() : nil }) else {
                return nil
            }
            if let token = saved.refreshToken { try? await renewal.issuer.revoke(token) }
            renewal.signIns.withLock { count in
                if count == requested { renewal.storage.save(nil) }
            }
            return nil
        }
    }

    private func exclusive(
        _ work: @escaping @Sendable (isolated OpenClawIDSessionRenewal) async -> OpenClawIDDiscoverySession?)
        async -> OpenClawIDDiscoverySession?
    {
        while let running {
            _ = await running.value
        }
        let task = Task {
            let result = await work(self)
            self.running = nil
            return result
        }
        self.running = task
        return await task.value
    }

    private func renew(refused: String?) async -> OpenClawIDDiscoverySession? {
        guard let saved = self.storage.load() else { return nil }
        let usable = self.usable(saved, refused: refused)
        if usable != nil, saved.expiresAt > self.now() + Self.lead { return saved }
        guard let spent = saved.refreshToken else {
            if saved.token == refused { self.commit(nil, ifToken: saved.token) }
            return usable
        }
        let idToken: String
        let rotated: String
        if let held = self.held, held.refreshToken == spent, held.expiresAt > self.now() + Self.idTokenLead {
            // Discovery failed after the last refresh: retry it with that ID token, spending nothing.
            (idToken, rotated) = (held.token, spent)
        } else {
            self.held = nil
            let tokens: OpenClawIDIssuerTokens
            do {
                tokens = try await self.issuer.refresh(spent)
            } catch OpenClawIDIssuerError.invalidGrant {
                guard self.commit(nil, ifRefreshToken: spent) else { return self.current(refused: refused) }
                return nil
            } catch {
                return usable
            }
            (idToken, rotated) = (tokens.idToken, tokens.refreshToken ?? spent)
            // A sign-in that saved another session while the issuer answered wins.
            guard let current = self.storage.load(),
                  self.commit(current.with(refreshToken: rotated), ifRefreshToken: spent)
            else { return self.current(refused: refused) }
            self.held = Self.expiry(of: idToken).map { .init(token: idToken, expiresAt: $0, refreshToken: rotated) }
        }
        let renewed: OpenClawIDDiscoverySession
        do {
            renewed = try await self.discovery.createSession(idToken: idToken, refreshToken: rotated)
        } catch {
            return usable
        }
        self.held = nil
        guard self.commit(renewed, ifRefreshToken: rotated) else { return self.current(refused: refused) }
        return renewed
    }

    /// Saves `session` only while the stored refresh token is still `refreshToken`.
    @discardableResult
    private func commit(_ session: OpenClawIDDiscoverySession?, ifRefreshToken refreshToken: String) -> Bool {
        self.signIns.withLock { _ in
            guard self.storage.load()?.refreshToken == refreshToken else { return false }
            self.storage.save(session)
            return true
        }
    }

    /// Saves `session` only while the stored session is still the one with `token`.
    private func commit(_ session: OpenClawIDDiscoverySession?, ifToken token: String) {
        self.signIns.withLock { _ in
            if self.storage.load()?.token == token { self.storage.save(session) }
        }
    }

    private func usable(_ session: OpenClawIDDiscoverySession, refused: String?) -> OpenClawIDDiscoverySession? {
        session.expiresAt > self.now() && session.token != refused ? session : nil
    }

    /// The ID token's `exp` claim, read without verification: Discovery verifies the token itself.
    static func expiry(of idToken: String) -> Int64? {
        let parts = idToken.split(separator: ".")
        guard parts.count == 3 else { return nil }
        var text = parts[1].replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        text += String(repeating: "=", count: (4 - text.count % 4) % 4)
        guard let data = Data(base64Encoded: text),
              let claims = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return nil }
        return (claims["exp"] as? NSNumber)?.int64Value
    }

    private func current(refused: String?) -> OpenClawIDDiscoverySession? {
        self.storage.load().flatMap { self.usable($0, refused: refused) }
    }
}
