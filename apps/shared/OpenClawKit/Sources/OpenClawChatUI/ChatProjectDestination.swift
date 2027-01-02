import Foundation

struct ChatProjectDestination: Codable, Hashable, Sendable {
    let id: String
    let name: String
    let worktree: Bool
    let branch: String?
}

extension OpenClawChatSessionSettingsPatch {
    var startFailure: String {
        self.project == nil ? String(localized: "Couldn’t apply this chat’s settings.") :
            String(localized: "Couldn’t open this project. Check the checkout and try again.")
    }
}

extension OpenClawChatViewModel {
    var selectedProject: ChatProjectDestination? {
        self.newChatDraft?.key == self.sessionKey ? self.newChatDraft?.settings.project : nil
    }

    public var hasProjectSelection: Bool {
        self.selectedProject != nil
    }

    var canPickProject: Bool {
        self.isNewChatDraft && !self.isSubmittingDraft && !self.isSending &&
            self.newChatDraft?.settingsApplied == false && self.newChatDraft?.projectBinding != .confirmed
    }

    func chooseProject(_ value: ChatProjectDestination?) {
        guard self.canPickProject, value != self.selectedProject else { return }
        if let draft = self.newChatDraft, draft.projectBinding == .attempted {
            guard self.canCarryNewChatDraft, let agentID = draft.agentID ?? self.activeAgentId,
                  self.startNewChatDraft(agentID: agentID, focusComposer: true) else { return }
            self.newChatDraft?.settings = draft.settings
        }
        self.newChatDraft?.settings.project = value
    }

    func applyInitialSettings(
        _ settings: OpenClawChatSessionSettingsPatch,
        key: String,
        agentID: String?,
        session: SessionSnapshot? = nil) async throws
    {
        guard let lease = await self.transport.acquireSessionSettingsRouteLease(), !self.isTransportDetached,
              session.map(self.isCurrentSession) ?? true
        else { throw OpenClawChatTransportSendError.notDispatched }
        var patch = settings
        if let project = settings.project {
            guard let create = lease.create else { throw URLError(.unsupportedURL) }
            let target = OpenClawChatSessionTarget.resolve(
                key, selectedAgentID: agentID, overrideAgentID: agentID, policy: .scopeBareKeysToSelectedAgent)
            let request = OpenClawChatGatewayRequests.createSession(
                key: target.sessionKey,
                agentID: target.agentID,
                label: nil,
                parentSessionKey: nil,
                worktree: project.worktree,
                worktreeBaseRef: project.worktree ? project.branch : nil,
                projectId: project.id)
            struct Created: Decodable {
                let key: String
                let worktree: OpenClawChatSessionWorktree?
                let entry: Entry
                struct Entry: Decodable {
                    let projectId: String?
                }
            }
            if let session, self.newChatDraft?.key == session.key {
                self.newChatDraft?.projectBinding = .attempted
            }
            let result = try await JSONDecoder().decode(Created.self, from: create(request))
            guard result.key == target.sessionKey, result.entry.projectId == project.id,
                  (result.worktree != nil) == project.worktree else { throw URLError(.badServerResponse) }
            if self.matchesCurrentSessionKey(incoming: result.key, agentId: agentID, current: self.sessionKey) {
                self.newChatDraft?.projectBinding = .confirmed
            }
            patch.project = nil
        }
        if patch != .init() {
            _ = try await lease.patchSessionSettings(key, agentID, patch)
        }
    }

    public func prepareProjectForTalk(sessionKey: String) async -> Bool {
        guard self.sessionKey == sessionKey, self.hasProjectSelection else { return true }
        guard !self.isSubmittingDraft, !self.isSending, self.healthOK else { return false }
        if self.newChatDraft?.settingsApplied == true { return self.newChatDraft?.projectBinding == .confirmed }
        self.isSubmittingDraft = true
        defer { self.isSubmittingDraft = false }
        let session = self.currentSessionSnapshot()
        return await self.prepareNewChatDraftSettings(for: session) && self.newChatDraft?.projectBinding == .confirmed
    }
}
