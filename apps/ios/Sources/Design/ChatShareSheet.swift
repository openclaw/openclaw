import OpenClawChatUI
import SwiftUI

/// Share a chat: who has access, and a search to invite more people. Only owners and admins can invite;
/// anyone else sees the list.
struct ChatShareSheet: View {
    let viewModel: OpenClawChatViewModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var query = ""
    @State private var isSearching = false
    /// The person whose access page is open; screenshots open it with `--openclaw-open-member-access <id>`.
    @State private var shownMemberID: String?

    var body: some View {
        let people = self.viewModel.sessionPeople.filter {
            $0.isYou || $0.access != nil || self.viewModel.canRemoveSessionMember($0.id)
        }
        // Searching lists everyone who can be invited; typing narrows it.
        let candidates = self.viewModel.canManageSessionSharing && (self.isSearching || !self.query.isEmpty)
            ? self.viewModel.sessionShareCandidates(matching: self.query) : []
        NavigationStack {
            List {
                if !candidates.isEmpty {
                    Section("Invite") { ForEach(candidates) { self.candidate($0) } }
                }
                if !people.isEmpty {
                    Section("People with access") {
                        ForEach(people) { person in
                            if self.viewModel.canManageSessionSharing, !person.isYou, person.access != .owner {
                                Button { self.shownMemberID = person.id } label: {
                                    HStack {
                                        self.row(person)
                                        Image(systemName: "chevron.forward")
                                            .font(.footnote.weight(.semibold))
                                            .foregroundStyle(.tertiary)
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            } else {
                                self.row(person)
                            }
                        }
                    }
                }
            }
            .navigationDestination(item: self.$shownMemberID) { id in
                if let person = self.viewModel.sessionPeople.first(where: { $0.id == id }) {
                    ChatMemberAccessPage(viewModel: self.viewModel, person: person)
                }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(.compact)
            .searchable(
                text: self.$query,
                isPresented: self.$isSearching,
                placement: .navigationBarDrawer(displayMode: .always),
                prompt: Text("Search people…"))
            .navigationTitle("Share")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                OpenClawSheetCloseItem(identifier: "chat-share-sheet-close") { self.dismiss() }
            }
            .safeAreaBar(edge: .bottom) {
                if self.viewModel.canManageSessionSharing, !self.isSearching {
                    HStack {
                        Spacer()
                        // Liquid Glass, like the app's other floating buttons (New automation).
                        Button { self.isSearching = true } label: {
                            OpenClawFloatingActionLabel("Invite", systemImage: "person.badge.plus")
                                .padding(.horizontal, 8)
                                .fixedSize()
                        }
                        .openClawFloatingAction()
                        .accessibilityIdentifier("chat-share-invite")
                    }
                    .padding(.horizontal, 16)
                    .padding(.bottom, 8)
                }
            }
        }
        .tint(.primary)
        .presentationDetents(self.dynamicTypeSize.isAccessibilitySize ? [.large] : [.medium, .large])
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("chat-share-sheet")
        .task {
            self.viewModel.loadSessionMembers()
            // Screenshots open the invite search without a tap.
            let arguments = ProcessInfo.processInfo.arguments
            if arguments.contains("--openclaw-open-share-invite") { self.isSearching = true }
            if let flag = arguments.firstIndex(of: "--openclaw-open-member-access"), flag + 1 < arguments.count {
                try? await Task.sleep(for: .seconds(1))
                self.shownMemberID = arguments[flag + 1]
            }
        }
    }

    private func person(_ name: String, id: String, label: String? = nil) -> some View {
        HStack(spacing: 12) {
            OpenClawChatPersonInitials(name: name, hue: OpenClawChatParticipantColors.hue(for: id), size: 34)
            Text(verbatim: label ?? name).lineLimit(1).truncationMode(.tail)
        }
    }

    private func row(_ person: OpenClawChatSessionPerson) -> some View {
        HStack(spacing: 8) {
            self.person(
                person.name,
                id: person.profileID ?? person.id,
                label: person.isYou ? String(format: String(localized: "%@ (you)"), person.name) : nil)
            Spacer(minLength: 8)
            // As in People, only the owner is named.
            if person.access == .owner {
                Text(verbatim: OpenClawChatSessionAccess.owner.label).foregroundStyle(.secondary).lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
    }

    /// Someone without access yet; picking a level invites them at it.
    private func candidate(_ candidate: OpenClawChatShareCandidate) -> some View {
        Menu {
            ForEach(self.viewModel.sessionAccessOptions(for: candidate.id), id: \.rawValue) { access in
                Button(access.label) {
                    Task {
                        if await self.viewModel.inviteSessionMember(candidate.id, access: access) {
                            self.query = ""
                            self.isSearching = false
                        }
                    }
                }
            }
        } label: {
            HStack(spacing: 8) {
                self.person(candidate.name, id: candidate.id)
                Spacer(minLength: 8)
                Image(systemName: "person.badge.plus").foregroundStyle(.secondary)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(String(format: String(localized: "Invite %@"), candidate.name)))
    }
}
