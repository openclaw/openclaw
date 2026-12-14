import Foundation
import OpenClawKit
import SwiftUI

/// Starter automations offered when an agent has none. Each one opens New automation already filled in;
/// nothing is created until the person saves it.
struct AutomationExample: Identifiable, Equatable {
    enum Needs: Equatable { case nothing, calendar, email, web }

    let id: String
    let symbol: String
    let name: String
    let schedule: String
    let instructions: String
    let frequency: AutomationFormDraft.Frequency
    let hour: Int
    let minute: Int
    var weekday: Int?
    let needs: Needs

    func draft(now: Date = .now, zone: TimeZone = .current) -> AutomationFormDraft {
        AutomationFormDraft(
            name: self.name,
            instructions: self.instructions,
            frequency: self.frequency,
            hour: self.hour,
            minute: self.minute,
            weekday: self.weekday,
            now: now,
            zone: zone)
    }

    static var all: [Self] {
        [
            Self(
                id: "morning-briefing",
                symbol: "sunrise",
                name: String(localized: "Morning briefing"),
                schedule: String(localized: "Weekdays at 9:00 AM"),
                instructions: String(localized: """
                Look at my calendar for today and list each meeting with its time and who will be there. \
                Then name the three things I should do first, based on my open tasks and recent chats. \
                Keep it short enough to read in a minute.
                """),
                frequency: .weekdays,
                hour: 9,
                minute: 0,
                needs: .calendar),
            Self(
                id: "inbox-digest",
                symbol: "tray",
                name: String(localized: "Inbox digest"),
                schedule: String(localized: "Daily at 6:00 PM"),
                instructions: String(localized: """
                Review the emails I received today. Group them into what needs a reply from me, \
                what is waiting on someone else, and what I can ignore. For each message that needs a reply, \
                give the sender, the subject, and one line on what they want. Do not send replies or change \
                anything in my inbox.
                """),
                frequency: .daily,
                hour: 18,
                minute: 0,
                needs: .email),
            Self(
                id: "weekly-review",
                symbol: "chart.bar",
                name: String(localized: "Weekly review"),
                schedule: String(localized: "Fridays at 5:00 PM"),
                instructions: String(localized: """
                Review this week’s chats, finished tasks, and notes. Write a short summary of what got done, \
                what is still open, and what I should start with on Monday.
                """),
                frequency: .weekly,
                hour: 17,
                minute: 0,
                weekday: 5,
                needs: .nothing),
            Self(
                id: "website-check",
                symbol: "globe",
                name: String(localized: "Website check"),
                schedule: String(localized: "Every hour"),
                instructions: String(localized: """
                Open https://example.com and check that it loads properly. \
                If it is down, slow, or shows an error, tell me what you saw. If everything looks normal, \
                reply with one line.
                """),
                frequency: .hourly,
                hour: 0,
                minute: 0,
                needs: .web),
        ]
    }

    /// Keeps the examples the agent's tools can carry out. Unknown tools keep every example.
    static func available(with tools: AutomationAgentTools?) -> [Self] {
        guard let tools else { return self.all }
        return self.all.filter { tools.covers($0.needs) }
    }
}

/// The agent's effective tools, reduced to what the examples need.
struct AutomationAgentTools: Decodable, Equatable {
    private struct Group: Decodable { let tools: [Tool] }
    private struct Tool: Decodable {
        let id: String
        let label: String?
        let mcpServer: String?
        let deniedBySession: Bool?
    }

    let names: [String]

    init(names: [String]) {
        self.names = names.map { $0.lowercased() }
    }

    init(from decoder: Decoder) throws {
        enum Keys: String, CodingKey { case groups }
        let groups = try decoder.container(keyedBy: Keys.self).decode([Group].self, forKey: .groups)
        self.init(names: groups.flatMap(\.tools).filter { $0.deniedBySession != true }.flatMap {
            [$0.id, $0.label ?? "", $0.mcpServer ?? ""]
        })
    }

    func covers(_ needs: AutomationExample.Needs) -> Bool {
        switch needs {
        case .nothing: true
        case .calendar: self.names.contains { $0.contains("calendar") }
        case .email: self.names.contains { $0.contains("mail") || $0.contains("inbox") }
        case .web: self.names.contains { ["web_fetch", "browser"].contains($0) }
        }
    }
}

/// The list when an agent has no automations yet: a short promise, then examples to start from.
struct AutomationExamplesSection: View {
    let examples: [AutomationExample]
    let open: (AutomationExample) -> Void
    @ScaledMetric(relativeTo: .body) private var iconWidth: CGFloat = 24

    var body: some View {
        // The intro lives in the section header so it starts on the page margin (`pagePadding`, set on the
        // list), like the large title; a row of its own would be clipped by the card's rounded corner.
        Section {
            ForEach(self.examples) { example in
                Button { self.open(example) } label: { self.row(example) }
                    .accessibilityIdentifier("automation-example-" + example.id)
            }
        } header: {
            VStack(alignment: .leading, spacing: 22) {
                Text("Your agent can run tasks for you on a schedule, even while you’re away.")
                    .font(OpenClawType.body).foregroundStyle(OpenClawBrand.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                if !self.examples.isEmpty {
                    Text("Start with an example").font(OpenClawType.footnote)
                        .foregroundStyle(OpenClawBrand.textSecondary)
                        .padding(.leading, 20)
                }
            }
            .textCase(nil)
            .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 7, trailing: 0))
        } footer: {
            if !self.examples.isEmpty {
                Text("Tap an example to edit it. Nothing runs until you save.").font(OpenClawType.footnote)
            }
        }
    }

    private func row(_ example: AutomationExample) -> some View {
        HStack(spacing: 14) {
            Image(systemName: example.symbol).font(OpenClawType.body).foregroundStyle(OpenClawBrand.textSecondary)
                .frame(width: self.iconWidth).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: example.name).font(OpenClawType.body).foregroundStyle(Color.primary)
                Text(verbatim: example.schedule).font(OpenClawType.subhead)
                    .foregroundStyle(OpenClawBrand.textSecondary)
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right").font(.caption.weight(.semibold))
                .foregroundStyle(Color(uiColor: .tertiaryLabel)).accessibilityHidden(true)
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}
