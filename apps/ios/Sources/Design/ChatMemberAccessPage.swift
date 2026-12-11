import OpenClawChatUI
import SwiftUI

struct ChatMemberAccessPage: View {
    let viewModel: OpenClawChatViewModel
    let person: OpenClawChatSessionPerson
    @Environment(\.dismiss) private var dismiss
    @State private var pending: OpenClawChatSessionAccess?
    @State private var confirmingRemoval = false
    @State private var removing = false
    @State private var removalFailed = false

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
            if self.viewModel.canRemoveSessionMember(profileID) {
                Section {
                    Button(role: .destructive) { self.confirmingRemoval = true } label: {
                        HStack {
                            Text("Remove access").font(OpenClawType.body).foregroundStyle(OpenClawBrand.danger)
                            Spacer()
                            if self.removing { ProgressView() }
                        }
                        .contentShape(Rectangle())
                    }
                    .confirmationDialog(
                        Text(verbatim: String(
                            format: String(localized: "Remove %@ from this chat?"),
                            self.person.name)),
                        isPresented: self.$confirmingRemoval,
                        titleVisibility: .visible)
                    {
                        Button(role: .destructive) {
                            self.removing = true
                            Task {
                                let removed = await self.viewModel.removeSessionMember(profileID)
                                self.removing = false
                                if removed { self.dismiss() } else { self.removalFailed = true }
                            }
                        } label: {
                            Text("Remove access").font(OpenClawType.body)
                        }
                        Button(role: .cancel) {} label: { Text("Cancel").font(OpenClawType.body) }
                    }
                }
            }
        }
        .alert(Text("Couldn’t change who has access. Try again."), isPresented: self.$removalFailed) {}
        .listStyle(.insetGrouped)
        .disabled(self.pending != nil || self.removing)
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
                    .openClawFloatingAction()
                    .accessibilityIdentifier("chat-member-access-done")
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 8)
        }
        .accessibilityIdentifier("chat-member-access")
    }
}
