import Foundation
import OpenClawKit
import OpenClawProtocol

struct ConfigSnapshot: Codable {
    struct Issue: Codable {
        let path: String
        let message: String
    }

    let path: String?
    let exists: Bool?
    let raw: String?
    let hash: String?
    let parsed: AnyCodable?
    let valid: Bool?
    let config: [String: AnyCodable]?
    let issues: [Issue]?
}

enum ConfigStore {
    /// A revision token is useful only with the document and Gateway that issued it.
    @MainActor
    struct Document {
        var root: [String: Any]
        fileprivate let origin: Origin
        fileprivate let hash: String?
        fileprivate var raw: String?
        fileprivate var baseline: [String: Any]?
        fileprivate let readError: Error?

        var isCurrent: Bool {
            self.origin.isCurrent
        }

        var selection: Selection {
            self.origin.selection
        }
    }

    /// The Gateway source a document or a user's choice belongs to. Anything taken under one
    /// selection never applies to another.
    struct Selection: Equatable {
        fileprivate let revision: UInt64?
        fileprivate let mode: AppState.ConnectionMode
        fileprivate let localURL: URL

        @MainActor
        static func current(gateway: GatewayConnection = .shared) -> Selection {
            Selection(
                revision: gateway.selectedEndpointRevision,
                mode: AppStateStore.shared.connectionMode,
                localURL: OpenClawPaths.configURL)
        }
    }

    @MainActor
    fileprivate final class Origin {
        let gateway: GatewayConnection
        let selection: Selection
        let allowsLocalFallback: Bool
        var lease: GatewayConnection.ServerLease?

        init(gateway: GatewayConnection) {
            self.gateway = gateway
            self.selection = .current(gateway: gateway)
            self.allowsLocalFallback = self.selection.mode != .remote
        }

        var selectionIsCurrent: Bool {
            Selection.current(gateway: self.gateway) == self.selection
        }

        var isCurrent: Bool {
            self.selectionIsCurrent && self.lease.map(self.gateway.serverLeaseMatchesCurrentRoute) != false
        }
    }

    struct Overrides {
        var loadLocal: (@MainActor @Sendable () -> [String: Any])?
        var saveLocal: (@MainActor @Sendable ([String: Any]) -> Void)?
        var loadRemote: (@MainActor @Sendable () async -> [String: Any])?
        var saveRemote: (@MainActor @Sendable ([String: Any]) async throws -> Void)?
        var saveGateway: (@MainActor @Sendable ([String: Any]) async throws -> Void)?
        #if DEBUG
        /// Isolates focused notification assertions without changing the production sender contract.
        var notificationCenter: NotificationCenter?
        #endif
    }

    #if DEBUG
    @TaskLocal static var scopedOverrides: Overrides?
    /// Only the standalone health-render process needs fixtures for detached view tasks.
    @MainActor static var processOverrides = Overrides()
    @MainActor private static var overrides: Overrides {
        self.scopedOverrides ?? self.processOverrides
    }
    #else
    private static let overrides = Overrides()
    #endif

    @MainActor
    static func load(gateway: GatewayConnection = .shared) async -> Document {
        let origin = Origin(gateway: gateway)
        let overrides = self.overrides
        let remote = !origin.allowsLocalFallback
        guard origin.selectionIsCurrent else {
            return Document(root: [:], origin: origin, hash: nil, readError: self.sourceChanged())
        }
        if let load = remote ? overrides.loadRemote : nil {
            let root = await load()
            return Document(root: root, origin: origin, hash: nil, readError: nil)
        }
        if !remote, let load = overrides.loadLocal {
            return Document(root: load(), origin: origin, hash: nil, readError: nil)
        }
        do {
            let lease = try await gateway.acquireServerLease()
            guard origin.selectionIsCurrent else { throw self.sourceChanged() }
            origin.lease = lease
            let snapshot: ConfigSnapshot = try await gateway.requestDecoded(
                method: .configGet, params: nil, timeoutMs: 8000, ifCurrentRoute: lease.route)
            guard origin.isCurrent else { throw self.sourceChanged() }
            let root = snapshot.config?.mapValues { $0.foundationValue } ?? [:]
            let raw = snapshot.raw ?? (snapshot.exists == false || root.isEmpty ? "{}" : nil)
            return Document(
                root: root,
                origin: origin,
                hash: snapshot.hash,
                raw: raw,
                baseline: root,
                readError: nil)
        } catch {
            guard !remote, origin.isCurrent, self.permitsLocalFallback(after: error) else {
                return Document(root: [:], origin: origin, hash: nil, readError: error)
            }
            // An offline local document remains a local-file edit; a later
            // connection must not lend it a different document's revision token.
            origin.lease = nil
            return Document(root: OpenClawConfigFile.loadDict(), origin: origin, hash: nil, readError: nil)
        }
    }

    @MainActor
    static func save(_ document: Document, allowGatewayAuthMutation: Bool = false) async throws {
        let origin = document.origin
        guard origin.isCurrent else { throw self.sourceChanged() }
        if let error = document.readError { throw error }
        let overrides = self.overrides
        if !origin.allowsLocalFallback {
            if let save = overrides.saveRemote {
                try await save(document.root)
            } else {
                try await self.saveToGateway(document, overrides: overrides)
            }
            guard origin.isCurrent else { throw self.sourceChanged() }
        } else if let save = overrides.saveLocal {
            save(document.root)
        } else if origin.lease == nil, overrides.saveGateway == nil {
            try self.saveLocal(document, allowGatewayAuthMutation: allowGatewayAuthMutation)
        } else {
            // A Gateway-loaded root holds config.get's redacted secrets, which only config.set
            // restores; a failed Gateway save must never reach the local file writer.
            try await self.saveToGateway(document, overrides: overrides)
        }
        guard origin.selectionIsCurrent else { throw self.sourceChanged() }
        #if DEBUG
        let notificationCenter = overrides.notificationCenter ?? .default
        #else
        let notificationCenter = NotificationCenter.default
        #endif
        notificationCenter.post(name: .openclawConfigDidChange, object: nil)
    }

    @MainActor
    private static func saveLocal(_ document: Document, allowGatewayAuthMutation: Bool) throws {
        guard document.origin.isCurrent else { throw self.sourceChanged() }
        guard OpenClawConfigFile.saveDict(
            document.root, preserveExistingKeys: true, allowGatewayAuthMutation: allowGatewayAuthMutation)
        else {
            throw NSError(domain: "ConfigStore", code: 2, userInfo: [
                NSLocalizedDescriptionKey: "Local config write rejected to protect gateway auth/mode.",
            ])
        }
    }

    private static func sourceChanged() -> Error {
        NSError(domain: "ConfigStore", code: 3, userInfo: [
            NSLocalizedDescriptionKey: "Gateway changed since this config was loaded. Reload it before saving.",
        ])
    }

    private static func permitsLocalFallback(after error: Error) -> Bool {
        if error is CancellationError || error is GatewayConnectAuthError ||
            (error as? GatewayResponseError)?.isAuthorizationFailure == true
        {
            return false
        }
        let nsError = error as NSError
        let message = "\(nsError.domain) \(nsError.localizedDescription)".lowercased()
        let blockedFragments = [
            "invalid_request",
            "invalid request",
            "invalid config",
            "config changed since last load",
            "base hash",
            "basehash",
            "unauthorized",
            "token mismatch",
            "auth",
        ]
        return !blockedFragments.contains { message.contains($0) }
    }

    @MainActor
    private static func saveToGateway(_ document: Document, overrides: Overrides) async throws {
        if let save = overrides.saveGateway {
            try await save(document.root)
            return
        }
        guard let lease = document.origin.lease, document.isCurrent else { throw self.sourceChanged() }
        let data: Data
        let method: String
        var replacePaths: [String] = []
        if let source = document.raw {
            data = try ConfigJSONWriter.data(withJSONObject: document.root, preserving: source)
            method = GatewayConnection.Method.configSet.rawValue
        } else {
            // Redaction can intentionally withhold raw source. Patch only edits
            // onto the Gateway-owned source rather than guessing its key order.
            guard let baseline = document.baseline else { throw self.sourceChanged() }
            let patch = ConfigMergePatch.between(baseline, and: document.root)
            data = try JSONSerialization.data(withJSONObject: patch.root, options: [.sortedKeys])
            method = "config.patch"
            replacePaths = patch.replacePaths
        }
        guard let raw = String(data: data, encoding: .utf8) else {
            throw NSError(domain: "ConfigStore", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Failed to encode config.",
            ])
        }
        var params: [String: AnyCodable] = ["raw": AnyCodable(raw)]
        if let hash = document.hash { params["baseHash"] = AnyCodable(hash) }
        if !replacePaths.isEmpty { params["replacePaths"] = AnyCodable(replacePaths) }
        _ = try await document.origin.gateway.request(
            method: method,
            params: params,
            timeoutMs: 10000,
            ifCurrentRoute: lease.route)
    }
}

extension Notification.Name {
    static let openclawConfigDidChange = Notification.Name("openclaw.config.did-change")
}
