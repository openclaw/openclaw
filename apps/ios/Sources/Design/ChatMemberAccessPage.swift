import OpenClawChatUI
import SwiftUI

struct ChatMemberAccessPage: View {
    let viewModel: OpenClawChatViewModel
    let person: OpenClawChatSessionPerson
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @State private var pending: OpenClawChatSessionAccess?
    @State private var confirmingRemoval = false
    @State private var removing = false
    @State private var removalFailed = false

    private var removalColor: Color {
        self.colorScheme == .dark
            ? OpenClawBrand.danger.mix(with: .white, by: 0.65)
            : OpenClawBrand.danger.mix(with: .black, by: 0.2)
    }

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
                            Text("Remove access").font(OpenClawType.body).foregroundStyle(self.removalColor)
                            Spacer()
                            if self.removing { ProgressView() }
                        }
                        .contentShape(Rectangle())
                    }
                    .popover(isPresented: self.$confirmingRemoval) {
                        VStack(alignment: .leading, spacing: 12) {
                            Text(verbatim: String(
                                format: String(localized: "Remove %@ from this chat?"),
                                self.person.name))
                                .font(OpenClawType.headline)
                                .fixedSize(horizontal: false, vertical: true)
                                .accessibilityAddTraits(.isHeader)
                            Button(role: .destructive) {
                                self.confirmingRemoval = false
                                self.removing = true
                                Task {
                                    let removed = await self.viewModel.removeSessionMember(profileID)
                                    self.removing = false
                                    if removed { self.dismiss() } else { self.removalFailed = true }
                                }
                            } label: {
                                Text("Remove access").font(OpenClawType.body).foregroundStyle(self.removalColor)
                                    .frame(maxWidth: .infinity)
                            }
                            Button(role: .cancel) { self.confirmingRemoval = false } label: {
                                Text("Cancel").font(OpenClawType.body).frame(maxWidth: .infinity)
                            }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.large)
                        .padding(16)
                        .frame(idealWidth: 260, maxWidth: 320)
                        .presentationBackground(OpenClawBrand.surfaceRaised)
                        .presentationCompactAdaptation(.popover)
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
