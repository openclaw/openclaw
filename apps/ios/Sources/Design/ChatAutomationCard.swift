import OpenClawChatUI
import SwiftUI

struct ChatAutomationCard: View {
    struct Row: Identifiable {
        let id: String
        let name: String
        let timing: String?
    }

    let rows: [Row]
    let open: (String) -> Void

    @Environment(\.displayScale) private var displayScale
    @ScaledMetric(relativeTo: .subheadline) private var iconWidth: CGFloat = 20
    @ScaledMetric(relativeTo: .subheadline) private var rowHeight: CGFloat = 44

    private static let cornerRadius: CGFloat = 14
    private static let inset: CGFloat = 12
    private static let iconSpacing: CGFloat = 8
    private static let rowPadding: CGFloat = 10
    private static let timingGap: CGFloat = 12

    var body: some View {
        if !self.rows.isEmpty {
            ViewThatFits(in: .horizontal) {
                self.card(stacked: false)
                self.card(stacked: true)
            }
            .background(OpenClawBrand.surfaceMuted)
            .clipShape(.rect(cornerRadius: Self.cornerRadius, style: .continuous))
            .accessibilityElement(children: .contain)
            .accessibilityLabel(Text("Automations"))
        }
    }

    private func card(stacked: Bool) -> some View {
        VStack(spacing: 0) {
            ForEach(self.rows) { row in
                if row.id != self.rows.first?.id {
                    Rectangle()
                        .fill(OpenClawBrand.border)
                        .frame(height: 1 / self.displayScale)
                        .padding(.leading, Self.inset + self.iconWidth + Self.iconSpacing)
                        .accessibilityHidden(true)
                }
                Button {
                    self.open(row.id)
                } label: {
                    self.label(row, stacked: stacked)
                }
                .buttonStyle(RowPressStyle())
                .accessibilityHint(Text("Opens details"))
                .accessibilityIdentifier("chat-automation-card-" + row.id)
            }
        }
        .frame(maxWidth: .infinity)
    }

    private func label(_ row: Row, stacked: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: Self.iconSpacing) {
            Image(systemName: "clock")
                .font(OpenClawType.subhead)
                .foregroundStyle(OpenClawBrand.textSecondary)
                .frame(width: self.iconWidth)
                .accessibilityHidden(true)
            if stacked {
                VStack(alignment: .leading, spacing: 2) {
                    self.title(row.name)
                    if let timing = row.timing {
                        self.timing(timing)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            } else {
                self.title(row.name)
                    .lineLimit(1)
                Spacer(minLength: Self.timingGap)
                if let timing = row.timing {
                    self.timing(timing)
                        .lineLimit(1)
                }
            }
        }
        .padding(.horizontal, Self.inset)
        .padding(.vertical, Self.rowPadding)
        .frame(minHeight: self.rowHeight)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }

    private func title(_ name: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
            Text(verbatim: name)
                .font(OpenClawType.subheadMedium)
                .foregroundStyle(OpenClawBrand.textStrong)
            Image(systemName: "chevron.right")
                .font(OpenClawType.subheadMedium)
                .fontWeight(.semibold)
                .imageScale(.small)
                .foregroundStyle(OpenClawBrand.textTertiary)
                .accessibilityHidden(true)
        }
    }

    private func timing(_ timing: String) -> some View {
        Text(verbatim: timing)
            .font(OpenClawType.footnote)
            .monospacedDigit()
            .foregroundStyle(OpenClawBrand.textSecondary)
    }
}

private struct RowPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed ? OpenClawBrand.selection : Color.clear)
    }
}

struct TranscriptAutomationCard: View {
    let jobs: [OpenClawCreatedAutomation]
    let gatewayID: String?
    let presentingDetail: Bool
    let open: (String) -> Void
    @Environment(NodeAppModel.self) private var app
    @Environment(\.scenePhase) private var scenePhase
    @State private var loaded: (scope: Scope, jobs: [String: ChatInfoAutomation])?

    private struct Scope: Equatable {
        let jobs: [OpenClawCreatedAutomation]
        let gatewayID: String?
        let authority: UInt64
    }

    var body: some View {
        let scope = Scope(jobs: self.jobs, gatewayID: self.gatewayID, authority: self.app.operatorAuthorityGeneration)
        let visible = !self.presentingDetail && self.scenePhase == .active
        let current = self.loaded?.scope == scope ? self.loaded?.jobs : nil
        ChatAutomationCard(rows: self.jobs.map { item in
            let job = current?[item.id]
            let timing = job.flatMap { job in
                job.enabled ? job.timing(ChatInfoAutomationSchedule()) : String(localized: "Paused")
            }
            return .init(id: item.id, name: job?.displayName ?? job?.name ?? item.name, timing: timing)
        }, open: self.open)
            .task(id: visible ? scope : nil) {
                guard visible else { return }
                guard let gatewayID = scope.gatewayID,
                      let client = await AutomationGateway.connected(self.app, gatewayID: gatewayID)
                else {
                    if !Task.isCancelled { self.loaded = nil }
                    return
                }
                var refreshed: [String: ChatInfoAutomation] = [:]
                for item in scope.jobs {
                    guard !Task.isCancelled else { return }
                    let job = try? await client.read(ChatInfoAutomation.self, "cron.get", ["id": .init(item.id)])
                    if let job, job.id == item.id { refreshed[item.id] = job }
                }
                guard !Task.isCancelled else { return }
                self.loaded = (scope, refreshed)
            }
    }
}
