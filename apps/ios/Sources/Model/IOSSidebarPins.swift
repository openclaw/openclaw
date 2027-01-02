import CryptoKit
import Foundation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol

/// Personal Pinned placements, in the desktop's saved order. Rail shortcuts, pages and people are not chat pins.
struct IOSSidebarPins: Equatable {
    static let preferenceKey = "ui.railShortcuts"
    private static let defaultEntries = ["route:cron", "route:plugins", "route:usage"]
    let positions: [String: Int]

    var orderedKeys: [String] {
        self.positions.sorted { $0.value < $1.value }.map(\.key)
    }

    init(entries: [String] = []) {
        self.positions = Dictionary(entries.enumerated().compactMap { index, entry in
            guard entry.hasPrefix("session:"), let key = String(entry.dropFirst(8)).trimmedNonEmpty else { return nil }
            return (key, index)
        }, uniquingKeysWith: min)
    }

    func project(_ session: OpenClawChatSessionEntry) -> OpenClawChatSessionEntry {
        var row = session
        row.pinned = self.positions[row.key] != nil
        row.pinnedAt = nil // Session-wide metadata is not this profile's placement.
        return row
    }

    typealias Request = @MainActor (OpenClawChatGatewayRequest) async throws -> Data

    @MainActor static func read(using request: Request) async throws -> [String]? {
        struct Reply: Decodable {
            let status: String
            let entries: [String: [String]]?
        }
        let data = try await request(.init(
            method: "users.prefs.get",
            params: ["keys": .init([self.preferenceKey])],
            timeoutMs: 8000))
        let reply = try JSONDecoder().decode(Reply.self, from: data)
        guard reply.status == "ok", let entries = reply.entries else { throw CocoaError(.featureUnsupported) }
        return entries[self.preferenceKey]
    }

    /// Change one reference, never overwrite another client's placement or replace unrelated shortcuts.
    @MainActor static func set(_ key: String, pinned: Bool, using request: Request) async throws -> Self {
        struct Reply: Decodable { let status: String }
        for attempt in 0...1 {
            let stored = try await self.read(using: request)
            var entries = stored ?? self.defaultEntries
            let ref = "session:\(key)"
            guard entries.contains(ref) != pinned else { return Self(entries: entries) }
            if pinned { entries.append(ref) } else { entries.removeAll { $0 == ref } }
            let expected: AnyCodable = stored.map(AnyCodable.init) ?? .init(NSNull())
            let data = try await request(.init(
                method: "users.prefs.set",
                params: [
                    "entries": .init([self.preferenceKey: entries]),
                    "expectedEntries": .init([self.preferenceKey: expected]),
                ],
                timeoutMs: 8000))
            switch try JSONDecoder().decode(Reply.self, from: data).status {
            case "ok": return Self(entries: entries)
            case "conflict" where attempt == 0: continue
            case "conflict": throw CocoaError(.fileWriteFileExists)
            default: throw CocoaError(.featureUnsupported)
            }
        }
        throw CocoaError(.fileWriteUnknown)
    }
}

/// A previously confirmed drawer can survive a socket change, never a change of viewer.
struct IOSSidebarOwner: Equatable {
    let gatewayOwner: String
    let agentID: String
    let profileID: String
}

struct IOSConfirmedSidebar {
    let snapshot: ChatSessionRosterSnapshot
    let owner: IOSSidebarOwner
    let pins: IOSSidebarPins
    let binding: String

    static func load(
        from store: OpenClawChatSQLiteTranscriptCache,
        gatewayOwner: String,
        agentID: String,
        binding: String,
        profileID: String?) async -> Self?
    {
        guard let cached = await store.loadSidebarSessions(
            agentID: agentID, credentialBinding: binding, profileID: profileID) else { return nil }
        return Self(
            snapshot: .init(sessions: cached.rows, isCached: true, isComplete: false),
            owner: .init(gatewayOwner: gatewayOwner, agentID: agentID, profileID: cached.roster.profileID),
            pins: IOSSidebarPins(entries: cached.roster.pinKeys.map { "session:\($0)" }),
            binding: binding)
    }
}

extension NodeAppModel {
    var sidebarOwner: IOSSidebarOwner? {
        guard self.chatTranscriptCacheGatewayID != nil else { return nil }
        let gatewayOwner = self.chatViewModelOwnerID
        let cached = self.cachedSidebarOwner
        guard let profileID = self.sidebarProfileID ?? (self.isOperatorGatewayConnected ? nil : cached?.profileID)
        else { return nil }
        if self.sidebarProfileID == nil {
            guard cached?.gatewayOwner == gatewayOwner,
                  self.chatDeliveryAgentId == nil || cached?.agentID == self.chatDeliveryAgentId else { return nil }
        }
        if let agentID = self.chatDeliveryAgentId {
            return IOSSidebarOwner(gatewayOwner: gatewayOwner, agentID: agentID, profileID: profileID)
        }
        if self.sidebarProfileID == nil, case .connecting = self.connection.operator { return cached }
        // Foreground reconnect briefly clears the default agent. This fallback is for display, not routing.
        guard case .connecting(reconnect: true) = self.connection.operator,
              let previous = self.personalPinsOwner, previous.gatewayOwner == gatewayOwner,
              previous.profileID == profileID else { return nil }
        return previous
    }

    /// The credential binding is only a selector for offline display; it never admits an RPC.
    var sidebarCredentialBinding: String? {
        guard let gatewayID = self.chatTranscriptCacheGatewayID else { return nil }
        return self.sidebarCredentialBinding(for: gatewayID, config: self.activeGatewayConnectConfig)
    }

    func mediaCredentialBinding(for gatewayID: String, fresh: Bool = false) -> String? {
        let authority = self.operatorAuthorityGeneration
        let revision = GatewaySettingsStore.credentialRevision.load(ordering: .relaxed)
        if let ingress = self.activeGatewayConnectConfig?.ingressAuthorization, !ingress.isCurrent() { return nil }
        if !fresh, self.connection.operator.connectedInfo != nil, let known = self.knownMediaBinding,
           known.authority == authority, known.revision == revision,
           GatewayStableIdentifier.matches(known.gatewayID, gatewayID)
        {
            return known.value
        }
        let value = self.sidebarCredentialBinding(for: gatewayID, config: self.activeGatewayConnectConfig)
        self.knownMediaBinding = value.map { (authority, revision, gatewayID, $0) }
        return value
    }

    private func sidebarCredentialBinding(for gatewayID: String, config: GatewayConnectConfig?) -> String? {
        let credentials = GatewaySettingsStore.loadGatewayCredentials(
            instanceId: GatewaySettingsStore.loadStableInstanceID() ?? "", gatewayStableID: gatewayID)
        guard credentials.bootstrapToken == nil, config?.bootstrapToken == nil else { return nil }
        // Shared-token/password pairing may deliberately disable device-token login. It can still
        // bind the display cache to the exact saved credential and locally issued device token.
        let hasSharedCredential = credentials.token != nil || credentials.password != nil
        guard hasSharedCredential ||
            (!credentials.suppressStoredDeviceAuth && config?.nodeOptions.allowStoredDeviceAuth != false)
        else { return nil }
        if let config, config.token != credentials.token || config.password != credentials.password { return nil }
        let ingress = config?.ingressAuthorization
        if ingress == nil, GatewaySettingsStore.loadGatewayRegistry().entries.contains(where: {
            GatewayStableIdentifier.matches($0.stableID, gatewayID) && $0.accessOrigin != nil
        }) { return nil }
        if let ingress, !ingress.isCurrent() { return nil }
        let profile = config?.nodeOptions.deviceIdentityProfile ?? .primary
        let owner = config?.nodeOptions.deviceAuthGatewayID ?? GatewaySettingsStore.authenticationOwnerID(
            routeStableID: gatewayID)
        let bindingStore = GatewayAccessDeviceAuthBindingStore.shared
        guard let auth = bindingStore.storedDeviceAuth(role: "operator", gatewayID: owner, profile: profile),
              bindingStore.allowsStoredDeviceAuth(
                  entry: auth,
                  principal: ingress?.principal,
                  gatewayID: owner,
                  role: "operator",
                  profile: profile,
                  fallbackAllowed: true),
              let input = try? JSONEncoder().encode([
                  "ios-sidebar-pairing-v1", gatewayID, auth.deviceID, credentials.token, credentials.password,
                  ingress?.principal?.fingerprint,
              ]) else { return nil }
        // Use the issued device token as the HMAC key; the cache does not contain a password verifier.
        let key = SymmetricKey(data: Data(auth.entry.token.utf8))
        return Data(HMAC<SHA256>.authenticationCode(for: input, using: key)).base64EncodedString()
    }

    func loadConfirmedSidebar() async -> IOSConfirmedSidebar? {
        let gatewayOwner = self.chatViewModelOwnerID
        let generation = self.operatorAuthorityGeneration
        guard let agentID = self.chatDeliveryAgentId,
              !self.isOperatorGatewayConnected || self.sidebarProfileID != nil,
              let binding = self.sidebarCredentialBinding,
              let store = await self.prepareChatOfflineStore() else { return nil }
        let cached = await IOSConfirmedSidebar.load(
            from: store,
            gatewayOwner: gatewayOwner,
            agentID: agentID,
            binding: binding,
            profileID: self.sidebarProfileID)
        guard !Task.isCancelled, self.operatorAuthorityGeneration == generation,
              self.chatViewModelOwnerID == gatewayOwner, self.chatDeliveryAgentId == agentID else { return nil }
        return cached
    }

    func loadConfirmedSidebar(switchingTo config: GatewayConnectConfig) async -> IOSConfirmedSidebar? {
        let gatewayID = config.effectiveStableID
        guard self.confirmedSidebarDrawer != nil, let current = self.chatTranscriptCacheGatewayID,
              !GatewayStableIdentifier.matches(current, gatewayID),
              let binding = self.sidebarCredentialBinding(for: gatewayID, config: config),
              let store = self.makeChatOfflineStore(for: gatewayID) else { return nil }
        let gatewayOwner = self.chatViewModelOwnerID(for: gatewayID)
        let focused = GatewaySettingsStore.loadGatewayFocusedChatSessionKey(stableID: gatewayID)
        var agentID = OpenClawChatSessionKey.agentID(from: focused)
            ?? GatewaySettingsStore.loadGatewaySelectedAgentId(stableID: gatewayID)
        if agentID == nil { agentID = await store.loadSessionRoutingIdentity()?.defaultAgentID }
        guard let agentID = agentID?.trimmedNonEmpty?.lowercased() else { return nil }
        return await IOSConfirmedSidebar.load(
            from: store, gatewayOwner: gatewayOwner, agentID: agentID, binding: binding, profileID: nil)
    }

    func storeConfirmedSidebar(
        _ rows: [OpenClawChatSessionEntry]? = nil,
        pins: IOSSidebarPins,
        owner: IOSSidebarOwner) async
    {
        guard let store = await self.prepareChatOfflineStore(),
              self.sidebarOwner == owner, self.sidebarProfileID == owner.profileID,
              let binding = self.sidebarCredentialBinding else { return }
        let roster = OpenClawChatSQLiteTranscriptCache.SidebarRoster(
            profileID: owner.profileID, credentialBinding: binding, pinKeys: pins.orderedKeys)
        if let rows {
            await store.storeSidebarSessions(rows, agentID: owner.agentID, roster: roster)
        } else {
            let pinnedRows = self.confirmedSidebarDrawer?.pinnedRows(for: owner, matching: Set(roster.pinKeys)) ?? []
            await store.updateSidebarPins(roster, agentID: owner.agentID, pinnedRows: pinnedRows)
        }
    }

    /// Only the synthetic transport still models pins as session fields.
    var displayedSidebarPins: IOSSidebarPins? {
        if self.isLocalChatFixtureEnabled { return nil }
        return self.personalPinsOwner == self.sidebarOwner ? self.personalSidebarPins : IOSSidebarPins()
    }

    func refreshPersonalSidebarPins() async {
        let authority = self.operatorAuthorityGeneration
        let owner = self.sidebarOwner
        if let pins = await self.readPersonalSidebarPins(), self.operatorAuthorityGeneration == authority,
           self.sidebarOwner == owner
        {
            await self.applyConfirmedSidebarPins(pins, owner: owner)
        }
    }

    func applyConfirmedSidebarPins(_ pins: IOSSidebarPins, owner: IOSSidebarOwner?) async {
        self.personalSidebarPins = pins
        if let owner { await self.storeConfirmedSidebar(pins: pins, owner: owner) }
    }

    func readPersonalSidebarPins() async -> IOSSidebarPins? {
        guard let gatewayID = self.chatTranscriptCacheGatewayID,
              let route = await self.operatorSession.currentRoute(ifGatewayID: gatewayID) else { return nil }
        do {
            let entries = try await IOSSidebarPins.read {
                try await self.operatorSession.request($0, ifCurrentRoute: route)
            }
            guard await self.operatorSession.currentRoute(ifGatewayID: gatewayID) == route else { return nil }
            return IOSSidebarPins(entries: entries ?? [])
        } catch {
            return nil // A failed read is not an empty pin order.
        }
    }

    func setPersonalSidebarPin(_ key: String, pinned: Bool) async throws {
        if self.isLocalChatFixtureEnabled {
            try await self.makeChatTransport().patchSession(
                key: key,
                expectedSessionID: nil,
                label: nil,
                category: nil,
                color: nil,
                pinned: pinned,
                archived: nil,
                unread: nil)
            return
        }
        guard let gatewayID = self.chatTranscriptCacheGatewayID,
              let route = await self.operatorSession.currentRoute(ifGatewayID: gatewayID)
        else { throw CancellationError() }
        let owner = self.sidebarOwner
        let authority = self.operatorAuthorityGeneration
        let confirmed = try await IOSSidebarPins.set(key, pinned: pinned) {
            try await self.operatorSession.request($0, ifCurrentRoute: route)
        }
        guard await self.operatorSession.currentRoute(ifGatewayID: gatewayID) == route,
              self.operatorAuthorityGeneration == authority, self.sidebarOwner == owner
        else { throw CancellationError() }
        await self.applyConfirmedSidebarPins(confirmed, owner: owner)
    }
}
