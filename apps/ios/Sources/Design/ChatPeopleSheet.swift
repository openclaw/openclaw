import OpenClawChatUI
import SwiftUI

/// Everyone in the chat (web `chat-mobile-people.ts`): who has it open, then who has access, with the
/// owner marked. Reading only: nothing here changes anyone's access.
struct ChatPeopleSheet: View {
    let viewModel: OpenClawChatViewModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let people = self.viewModel.sessionPeople
        let online = people.filter(\.isOnline)
        let others = people.filter { !$0.isOnline }
        NavigationStack {
            List {
                if !online.isEmpty {
                    Section("Online") { ForEach(online) { self.row($0) } }
                }
                if !others.isEmpty {
                    Section("With access") { ForEach(others) { self.row($0) } }
                }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(.compact)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    VStack(spacing: 1) {
                        Text("People").font(OpenClawChatTypography.headline)
                        Text(verbatim: String(format: String(localized: "%lld people"), people.count))
                            .font(OpenClawChatTypography.caption)
                            .foregroundStyle(.secondary)
                    }
                    .accessibilityElement(children: .combine)
                }
                OpenClawSheetCloseItem(identifier: "chat-people-sheet-close") { self.dismiss() }
            }
        }
        .tint(.primary)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("chat-people-sheet")
        .task { self.viewModel.loadSessionMembers() }
    }

    private func row(_ person: OpenClawChatSessionPerson) -> some View {
        HStack(spacing: 12) {
            OpenClawChatPersonInitials(
                name: person.name,
                hue: OpenClawChatParticipantColors.hue(for: person.profileID ?? person.id),
                size: 34)
            Text(verbatim: person.isYou
                ? String(format: String(localized: "%@ (you)"), person.name) : person.name)
                .lineLimit(1)
                .truncationMode(.tail)
            Spacer(minLength: 8)
            // Only the owner is named; what each member may do stays off this list.
            if person.access == .owner {
                Text(verbatim: OpenClawChatSessionAccess.owner.label)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
    }
}
