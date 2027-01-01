#if os(iOS)
import SwiftUI
import UIKit

extension OpenClawChatSwarmGroup {
    var pill: ChatActivityPill {
        let counts = [
            self.running > 0 ? String(format: String(localized: "%lld running"), self.running) : nil,
            self.failed > 0 ? String(format: String(localized: "%lld failed"), self.failed) : nil,
            self.queued > 0 ? String(format: String(localized: "%lld queued"), self.queued) : nil,
        ].compactMap(\.self).prefix(2).joined(separator: " · ")
        return ChatActivityPill(
            kind: .swarm(self.id),
            symbol: nil,
            label: self.label,
            count: counts,
            badge: nil,
            labelTone: .neutral,
            accessibilityLabel: [String(localized: "Swarm"), self.label, counts].joined(separator: ", "))
    }
}

struct ChatSwarmSheet: View {
    let viewModel: OpenClawChatViewModel
    let groupID: String
    let onOpenChild: (String, String) -> Void
    @Environment(\.dismiss) private var dismiss

    private var group: OpenClawChatSwarmGroup? {
        guard let group = self.viewModel.activeSwarmGroups.first(where: { $0.id == self.groupID }) else { return nil }
        guard group.phases.contains(where: { $0.hidden > 0 }) else { return group }
        return buildOpenClawChatSwarmGroups(
            sessions: self.viewModel.swarmSessions.filter {
                ChatPayloadDecoding.trimmedNonEmptyString($0.swarmGroupId) == group.id
            }, phaseLimit: .max)
        { self.viewModel.matchesCurrentSessionKey(incoming: $0, current: self.viewModel.sessionKey) }.first
    }

    var body: some View {
        let group = self.group
        List {
            if let group {
                if let narrator = group.narrator {
                    Text(verbatim: narrator)
                        .font(OpenClawChatTypography.body(size: 15, weight: .regular, relativeTo: .subheadline))
                        .foregroundStyle(.secondary)
                        .listRowInsets(EdgeInsets(top: 2, leading: 4, bottom: 0, trailing: 4))
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                }
                ForEach(group.phases) { phase in
                    Section {
                        ForEach(phase.dots) { worker in
                            Button { self.onOpenChild(worker.id, worker.label) } label: {
                                ChatSwarmWorkerRow(worker: worker)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("chat-swarm-worker-\(worker.id)")
                            .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 8, trailing: 16))
                        }
                    } header: {
                        Text(verbatim: phase.title ?? String(localized: "Unphased"))
                            .font(OpenClawChatTypography.captionSemiBold)
                            .textCase(nil)
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
        .contentMargins(.horizontal, 16, for: .scrollContent)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 0) {
                    Text("Swarm").font(OpenClawChatTypography.headline)
                    if let group {
                        HStack(spacing: 4) {
                            Text(verbatim: group.label)
                            if let count = group.pill.count {
                                Text(verbatim: "· \(count)").fixedSize()
                            }
                        }
                        .font(OpenClawChatTypography.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isHeader)
            }
        }
        .onChange(of: group == nil, initial: true) { _, missing in if missing { self.dismiss() } }
    }
}

private struct ChatSwarmWorkerRow: View {
    let worker: OpenClawChatSwarmDot

    var body: some View {
        HStack(spacing: 12) {
            OpenClawSubagentAvatar(key: self.worker.id, size: 36)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: self.worker.label).font(OpenClawChatTypography.settingsBody)
                    .chatTextShimmer(self.worker.status == .running)
                Text(verbatim: self.worker.status.label)
                    .font(OpenClawChatTypography.body(size: 15, weight: .regular, relativeTo: .subheadline))
                    .foregroundStyle(self.worker.status == .failed ? Color(uiColor: .systemRed) : .secondary)
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.forward").font(.footnote.weight(.semibold))
                .foregroundStyle(.tertiary).accessibilityHidden(true)
        }
        .contentShape(.rect)
    }
}
#endif
