import OpenClawChatUI
import SwiftUI

/// One person's access to the chat: pick a level and it applies once the Gateway takes it. Nothing here
/// removes anyone.
struct ChatMemberAccessPage: View {
    let viewModel: OpenClawChatViewModel
    let person: OpenClawChatSessionPerson
    @Environment(\.dismiss) private var dismiss
    @State private var pending: OpenClawChatSessionAccess?

    var body: some View {
        let profileID = self.person.profileID ?? self.person.id
        let current = self.viewModel.sessionPeople.first { $0.id == self.person.id }?.access ?? self.person.access
        List {
            Section {
                ForEach(self.viewModel.sessionAccessOptions(for: profileID), id: \.rawValue) { access in
                    Button {
                        guard access != current, self.pending == nil else { return }
                        self.pending = access
                        Task {
                            await self.viewModel.setSessionMemberAccess(profileID, access: access)
                            self.pending = nil
                        }
                    } label: {
                        HStack {
                            Text(verbatim: access.label).foregroundStyle(.primary)
                            Spacer()
                            if self.pending == access {
                                ProgressView()
                            } else if access == current {
                                Image(systemName: "checkmark").fontWeight(.semibold)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .accessibilityAddTraits(access == current ? .isSelected : [])
                }
            }
        }
        .listStyle(.insetGrouped)
        .disabled(self.pending != nil)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                // The person as People and Share show them: their avatar beside the name.
                HStack(spacing: 10) {
                    OpenClawChatPersonInitials(
                        name: self.person.name,
                        hue: OpenClawChatParticipantColors.hue(for: profileID),
                        size: 34)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(verbatim: self.person.name)
                            .font(OpenClawChatTypography.headline).lineLimit(1).truncationMode(.tail)
                        Text("Access").font(OpenClawChatTypography.caption).foregroundStyle(.secondary)
                    }
                }
                .accessibilityElement(children: .combine)
            }
        }
        .safeAreaBar(edge: .bottom) {
            HStack {
                Spacer()
                Button { self.dismiss() } label: { Text("Done").fixedSize() }
                    .buttonStyle(.glass)
                    .controlSize(.large)
                    .accessibilityIdentifier("chat-member-access-done")
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 8)
        }
        .accessibilityIdentifier("chat-member-access")
    }
}
