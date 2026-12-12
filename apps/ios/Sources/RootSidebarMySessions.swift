import OpenClawChatUI
import OpenClawKit
import SwiftUI

/// Browsing across bots never changes the delivery agent until a conversation is opened.
struct RootSidebarMySessions: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.scenePhase) private var scenePhase
    @State private var roster = RootSidebarModel()
    @State private var loaded = false
    @State private var notice: String?
    @State private var retry = 0

    let isVisible: Bool
    let selectSession: (OpenClawChatSessionEntry) -> Void

    private var isActive: Bool {
        self.isVisible && self.scenePhase == .active
    }

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 4) {
            Text(String(localized: "My sessions"))
                .font(OpenClawType.subheadSemiBold)
                .accessibilityAddTraits(.isHeader)
            if let notice {
                Text(verbatim: notice)
                    .font(OpenClawType.captionMedium)
                    .foregroundStyle(OpenClawBrand.warn)
                Button { self.retry += 1 } label: {
                    Text(String(localized: "Try again"))
                        .font(OpenClawType.captionSemiBold)
                        .frame(minHeight: 44)
                }
            }
            if self.loaded {
                let sessions = self.roster.activePersonalSessions
                if sessions.isEmpty, self.notice == nil {
                    Text(String(localized: "No sessions"))
                        .font(OpenClawType.captionMedium)
                        .foregroundStyle(OpenClawSidebarPalette.muted)
                }
                ForEach(sessions, id: \.key) { session in
                    Button {
                        self.appModel.selectPersonalSession(session, open: self.selectSession)
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: SessionPresentation.title(session))
                                .font(OpenClawType.subheadSemiBold(growingBelowDefaultBy: 2))
                                .foregroundStyle(OpenClawSidebarPalette.textStrong)
                            if let agentID = self.appModel.personalRosterAgentID(for: session) {
                                Text(verbatim: self.appModel.chatAgentDisplayName(for: agentID))
                                    .font(OpenClawType.caption2Medium)
                                    .foregroundStyle(OpenClawSidebarPalette.muted)
                            }
                        }
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            } else if self.notice == nil {
                ProgressView().accessibilityLabel(String(localized: "Loading sessions"))
            }
        }
        .padding(.horizontal, 10)
        .onChange(of: self.isActive, initial: true) { _, active in
            self.roster.setSnoozeWakeUpdatesActive(active)
        }
        .onDisappear { self.roster.setSnoozeWakeUpdatesActive(false) }
        .task(id: self.isActive ? self.retry : nil) {
            guard self.isActive else { return }
            // RootTabs owns the remote subscription. Register locally before reading page one.
            let changes = await self.appModel.operatorSession.makeServerEventSubscription(signalsBufferGaps: true) {
                $0.event == "sessions.changed" || $0.event == "seqGap"
            }
            defer { changes.cancel() }
            guard !Task.isCancelled else { return }
            do {
                let snapshot = try await self.appModel.loadMyChatSessionRoster()
                try Task.checkCancellation()
                self.roster.applyRoster(snapshot)
                self.notice = snapshot.incompleteLoadMessage
                self.loaded = true
            } catch {
                guard !Task.isCancelled else { return }
                self.loaded = false
                self.notice = error.localizedDescription
                return
            }

            let refresh = OpenClawChatSessionRefreshCoordinator()
            defer { refresh.cancel() }
            for await frame in changes.events {
                guard !Task.isCancelled else { return }
                if case let .sessionsChanged(change) = OpenClawChatGatewayPayloadCodec.event(from: frame),
                   await self.roster.applyPersonalChange(change, appModel: self.appModel)
                {
                    continue
                }
                // Gaps and ambiguous membership require a fresh snapshot, not one reload per frame.
                refresh.scheduleLoad(isLoading: false, coalescing: true, debounce: .milliseconds(200)) {
                    self.retry += 1
                }
            }
        }
    }
}

extension NodeAppModel {
    func personalRosterAgentID(for session: OpenClawChatSessionEntry) -> String? {
        OpenClawChatSessionKey.agentID(from: session.key) ?? session.agentId?.trimmedNonEmpty ?? self
            .gatewayDefaultAgentId
    }

    func selectPersonalSession(_ session: OpenClawChatSessionEntry, open: (OpenClawChatSessionEntry) -> Void) {
        if RootTabs.sidebarPresentation(for: session) == .chat,
           let agentID = self.personalRosterAgentID(for: session), agentID != self.selectedAgentId
        {
            self.setSelectedAgentId(agentID)
        }
        open(session)
    }
}
