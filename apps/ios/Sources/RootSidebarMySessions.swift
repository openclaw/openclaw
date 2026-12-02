import OpenClawChatUI
import OpenClawKit
import SwiftUI

/// Browsing across bots never changes the delivery agent until a conversation is opened.
struct RootSidebarMySessions: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.scenePhase) private var scenePhase
    @State private var sessions: [OpenClawChatSessionEntry]?
    @State private var notice: String?
    @State private var retry = 0

    let isVisible: Bool
    let showChat: () -> Void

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
            if let sessions {
                if sessions.isEmpty, self.notice == nil {
                    Text(String(localized: "No sessions"))
                        .font(OpenClawType.captionMedium)
                        .foregroundStyle(OpenClawSidebarPalette.muted)
                }
                ForEach(sessions, id: \.key) { session in
                    Button {
                        self.appModel.openChat(fromPersonalRoster: session)
                        self.showChat()
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: SessionPresentation.title(session))
                                .font(OpenClawType.subheadMedium)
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
        .task(id: self.isVisible && self.scenePhase == .active ? self.retry : nil) {
            guard self.isVisible, self.scenePhase == .active else { return }
            // RootTabs owns the Gateway subscription. Buffer one invalidation while reading pages;
            // a changed row alone cannot establish that it still belongs to this viewer.
            let changes = await self.appModel.operatorSession.makeServerEventSubscription(bufferingNewest: 1) {
                $0.event == "sessions.changed" || $0.event == "seqGap"
            }
            defer { changes.cancel() }
            await self.reload()
            for await _ in changes.events {
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
                await self.reload()
            }
        }
    }

    private func reload() async {
        do {
            let roster = try await self.appModel.loadMyChatSessionRoster()
            try Task.checkCancellation()
            let now = Date.now
            self.sessions = roster.sessions.filter {
                SessionStatusScope.active.includes($0, at: now) &&
                    !ChatSessionSidebarModel.isHiddenInternalSession($0.key)
            }
            self.notice = roster.incompleteLoadMessage
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            self.sessions = nil
            self.notice = error.localizedDescription
        }
    }
}
