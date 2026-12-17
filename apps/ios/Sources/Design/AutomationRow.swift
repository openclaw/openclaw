import SwiftUI

/// The automation row shared by the Automations list, Chat Info and the agent profile.
/// The schedule and an exceptional state share one line, such as "Daily at 4:30 PM · Paused".
struct AutomationRow: View {
    let job: ChatInfoAutomation

    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: RootTabs.SidebarDestination.cron.systemImage).font(OpenClawType.body)
                .foregroundStyle(OpenClawBrand.textSecondary).frame(width: 22).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: self.job.displayName ?? self.job.name).font(OpenClawType.body)
                    .foregroundStyle(Color.primary).lineLimit(2)
                if let detail = self.detail {
                    Text(detail).font(OpenClawType.footnote)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Image(systemName: "chevron.right").font(.caption.weight(.semibold))
                .foregroundStyle(OpenClawBrand.textTertiary).accessibilityHidden(true)
        }
        .contentShape(Rectangle())
    }

    private var detail: AttributedString? {
        let timing = self.job.timing(ChatInfoAutomationSchedule())
        let status = self.job.status
        guard timing != nil || status != nil else { return nil }
        var line = AttributedString()
        if let timing {
            var part = AttributedString(timing)
            part.foregroundColor = OpenClawBrand.textSecondary
            line += part
        }
        if let status {
            var part = AttributedString(timing == nil ? status : " · " + status)
            part.foregroundColor = self.job.lastRunStatus == "error" ? OpenClawBrand.warn : OpenClawBrand.textSecondary
            line += part
        }
        return line
    }
}
