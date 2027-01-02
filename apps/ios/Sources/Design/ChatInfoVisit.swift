import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import SwiftUI

/// The last complete catalogs belong to the chat, not to a push onto the navigation stack.
@MainActor @Observable
final class ChatInfoCatalog {
    struct Scope: Hashable {
        let target: OpenClawChatSessionTarget
        let isProfile: Bool
        let sessionID: String?
        let lifecycleRevision: String?
        let profileID: String?
        let gatewayID: String?
    }

    let scope: Scope
    let accessRevision: UInt64
    let allowsSavedThumbnails: Bool
    let id = UUID()
    var media: ChatInfoRead<[ArtifactSummary]> = .loading
    var mediaAuthority: UInt64?
    var thumbnails: ChatInfoThumbnailStore?
    private(set) var previewID = UUID()
    private(set) var missing = Set<String>()

    func clearPreviews() {
        self.previewID = UUID()
        self.thumbnails = nil
        self.missing.removeAll()
    }

    func removePreview(_ item: ArtifactSummary) async {
        self.missing.insert(item.id)
        ChatInfoThumbnails.remove(self.previewKey(item))
        if let thumbnails, let key = thumbnails.key(for: item.id) {
            try? await thumbnails.cache.removeImages(for: key)
        }
    }

    func restorePreview(_ item: ArtifactSummary) {
        self.missing.remove(item.id)
    }

    func previewKey(_ item: ArtifactSummary) -> String {
        "\(self.previewID):\(item.id):\(item.sizebytes ?? -1):\(IOSMediaArtifactLoader.tilePreviewWidth)"
    }

    var automations: ChatInfoRead<ChatInfoAutomationPage> = .loading
    var usage: OpenClawChatContextUsage?

    func mediaRequestFailed(_ error: Error) {
        guard let response = error as? GatewayResponseError,
              response.deniesChatHistory || response.details["type"]?.stringValue == "artifact_scope_not_found"
        else { return }
        self.media = .failed
        self.clearPreviews()
    }

    init(scope: Scope, accessRevision: UInt64, allowsSavedThumbnails: Bool) {
        self.scope = scope
        self.accessRevision = accessRevision
        self.allowsSavedThumbnails = allowsSavedThumbnails
    }

    func keepContents(of previous: ChatInfoCatalog) {
        self.media = previous.media
        self.previewID = previous.previewID
        self.missing = previous.missing
        self.automations = previous.automations
        self.usage = previous.usage
    }
}

@MainActor
struct ChatInfoThumbnailStore {
    let cache: OpenClawChatMediaCache
    let scope: ChatInfoCatalog.Scope
    let accessRevision: UInt64
    let binding: String
    let generation: UInt64
    let authority: UInt64

    static func open(for visit: ChatInfoVisit, catalog: ChatInfoCatalog, in app: NodeAppModel) async -> Self? {
        let scope = catalog.scope
        guard catalog.allowsSavedThumbnails, visit.model.allowsSavedSessionMedia, !app.isLocalChatFixtureEnabled,
              visit.model.activeSessionEntry()?.isIncognitoSession == false,
              let gatewayID = scope.gatewayID, let profileID = scope.profileID, let sessionID = scope.sessionID,
              let databases = await app.prepareClientDatabases(), let cache = databases.mediaCache,
              !databases.hasPendingGatewayRemoval(gatewayID: gatewayID),
              gatewayID == app.chatTranscriptCacheGatewayID, profileID == app.sidebarProfileID,
              let credential = app.sidebarCredentialBinding else { return nil }
        let binding = [credential, profileID, sessionID]
            .map { "\($0.utf8.count):\($0)" }.joined()
        return Self(
            cache: cache,
            scope: scope,
            accessRevision: catalog.accessRevision,
            binding: binding,
            generation: app.chatPresentation.mediaGeneration,
            authority: app.operatorAuthorityGeneration)
    }

    func isCurrent(in app: NodeAppModel) -> Bool {
        self.generation == app.chatPresentation.mediaGeneration &&
            self.authority == app.operatorAuthorityGeneration &&
            self.accessRevision == app.chatPresentation.viewModel?.sessionAccessRevision &&
            app.chatPresentation.viewModel?.allowsSavedSessionMedia == true &&
            self.scope.profileID == app.sidebarProfileID && self.scope.gatewayID == app.chatTranscriptCacheGatewayID
    }

    func key(for id: String) -> OpenClawChatMediaCacheKey? {
        guard let gatewayID = self.scope.gatewayID, OpenClawChatMediaKind.image.acceptsManagedArtifactID(id) else {
            return nil
        }
        let target = IOSGatewayChatTransport.sessionTarget(
            for: self.scope.target.sessionKey, selectedAgentID: self.scope.target.agentID)
        return OpenClawChatMediaCacheKey(
            gatewayID: gatewayID,
            credentialBinding: self.binding,
            sessionKey: target.sessionKey,
            agentID: target.agentID,
            artifactID: id,
            variant: .thumbnail)
    }
}

/// Capture section membership at the tap. A late PR push must not move a control under someone's finger.
/// Values already on screen (usage, title and action availability) can still update in place.
struct ChatInfoVisit: Hashable {
    enum Kind { case chat, mainProfile }

    let id = UUID()
    let model: OpenClawChatViewModel
    let target: OpenClawChatSessionTarget
    let kind: Kind
    var isProfile: Bool {
        self.kind != .chat
    }

    let agentName: String
    let badge: String
    let avatar: UIImage?
    let session: OpenClawChatSessionEntry?
    let environment: ChatInfoEnvironment?
    let pullRequests: OpenClawChatInfoPullRequests?
    let checkoutChanges: ChatInfoCheckoutChanges?
    let reviewsChanges: Bool
    let catalogTarget: OpenClawChatSessionTarget
    let catalogGatewayID: String?

    @MainActor init(
        model: OpenClawChatViewModel,
        kind: Kind,
        agentName: String,
        badge: String,
        avatar: UIImage?,
        gatewayID: String?,
        agentID: String,
        uncommittedChanges: ChatInfoCheckoutChanges? = nil,
        reviewsChanges: Bool = false)
    {
        self.model = model
        self.target = model.currentSessionTarget
        self.kind = kind
        self.catalogGatewayID = gatewayID
        self.catalogTarget = OpenClawChatSessionTarget(
            sessionKey: model.sessionKey,
            agentID: agentID)
        self.agentName = agentName
        self.badge = badge
        self.avatar = avatar
        self.session = kind == .chat ? model.activeSessionEntry() : nil
        if kind == .chat {
            let feed = OpenClawChatInfoPullRequests(model: model)
            let branch = OpenClawChatInfoPullRequests.checkoutBranch(for: model)
            self.environment = ChatInfoEnvironment(session: self.session, feedBranch: branch?.branch)
            self.reviewsChanges = reviewsChanges && self.environment != nil
            self.checkoutChanges = !self.reviewsChanges && (branch?.additions != nil || branch?.deletions != nil)
                ? ChatInfoCheckoutChanges(additions: branch?.additions, deletions: branch?.deletions) :
                uncommittedChanges
            self.pullRequests = feed.isEmpty ? nil : feed
        } else {
            self.environment = nil
            self.pullRequests = nil
            self.checkoutChanges = nil
            self.reviewsChanges = false
        }
    }

    static func offersArchive(isProfile: Bool, session: OpenClawChatSessionEntry?, mainSessionKey: String) -> Bool {
        guard !isProfile, let session else { return false }
        return ChatSessionSidebarModel.offersArchive(session, mainSessionKey: mainSessionKey)
    }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.id == rhs.id
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(self.id)
    }
}

struct ChatInfoCheckoutChanges: Equatable {
    let additions: Int?
    let deletions: Int?

    init?(additions: Int?, deletions: Int?) {
        self.additions = additions.flatMap { $0 > 0 ? $0 : nil }
        self.deletions = deletions.flatMap { $0 > 0 ? $0 : nil }
        guard self.additions != nil || self.deletions != nil else { return nil }
    }

    init?(summary: SessionsDiffResult) {
        guard summary.computing != true, summary.unavailablereason == nil, summary.truncated != true else { return nil }
        self.init(additions: summary.additions, deletions: summary.deletions)
    }
}

struct ChatInfoCheckoutRefresh: Hashable {
    let read: ChatInfoCheckoutRead?
    let hasActiveRun: Bool
}

/// Preload one summary for the selected checkout. Each visit freezes the available counts before showing the page.
struct ChatInfoCheckoutRead: Hashable {
    let target: OpenClawChatSessionTarget
    let gatewayID: String?
    let presentationID: UUID
    let branch: String?

    @MainActor func summary(in app: NodeAppModel) async -> SessionsDiffResult? {
        if app.isLocalChatFixtureEnabled {
            return ScreenshotFixtureMode.checkoutSummary(for: self.target.sessionKey)
        }
        let gateway = app.operatorSession
        guard let gatewayID, let route = await gateway.currentRoute(ifGatewayID: gatewayID),
              await gateway.supportsServerMethod("sessions.diff", ifCurrentRoute: route) == true else { return nil }
        let params = SessionsDiffParams(
            sessionkey: self.target.sessionKey, agentid: self.target.agentID, scope: .uncommitted, summaryonly: true)
        guard let bytes = try? JSONEncoder().encode(params), let json = String(bytes: bytes, encoding: .utf8),
              let data = try? await gateway.request(
                  method: "sessions.diff", paramsJSON: json, ifCurrentRoute: route),
              let result = try? await GatewayPayloadDecoding.decode(SessionsDiffResult.self, from: data),
              result.computing != true, result.truncated != true
        else { return nil }
        return result
    }
}

struct ChatInfoEnvironment: Equatable {
    let project: String?
    let branch: String?
    let worktree: Bool

    init?(session: OpenClawChatSessionEntry?, feedBranch: String?) {
        self.project = session?.projectId?.trimmedNonEmpty ?? session.flatMap { entry in
            // A plain agent workspace or exec CWD is not a repository or a configured project.
            guard (entry.repository?["url"]?.value as? String)?.trimmedNonEmpty != nil ||
                entry.worktree?.repoRoot?.trimmedNonEmpty != nil else { return nil }
            return ChatSessionSidebarModel.projectName(for: entry)
        }
        self.branch = (session?.repository?["branch"]?.value as? String)?.trimmedNonEmpty ??
            session?.worktree?.branch?.trimmedNonEmpty ?? feedBranch?.trimmedNonEmpty
        self.worktree = session?.worktree != nil
        guard self.project != nil || self.branch != nil || self.worktree else { return nil }
    }
}
