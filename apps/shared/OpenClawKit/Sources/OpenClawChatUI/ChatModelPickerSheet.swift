#if os(iOS)
import SwiftUI
import UIKit

/// The phone model picker: a system sheet with a list of Favorites, Recent and the providers. A provider
/// pushes its models; with one provider its models sit at the root. The floating bar at the bottom holds search,
/// which covers every provider, and the effort slider. Accounts, top right, pushes the sign-in pages; the composer
/// can open the sheet with them already pushed.
struct ChatModelPickerSheet: View {
    let viewModel: OpenClawChatViewModel
    let onPick: () -> Void
    let onClose: () -> Void

    /// `opensAccounts` pushes Provider accounts over the models, so Back still reaches them.
    init(
        viewModel: OpenClawChatViewModel,
        opensAccounts: Bool,
        onPick: @escaping () -> Void,
        onClose: @escaping () -> Void)
    {
        self.viewModel = viewModel
        self.onPick = onPick
        self.onClose = onClose
        self._path = State(initialValue: opensAccounts ? [.accounts] : [])
    }

    @State private var detent: PresentationDetent?
    /// The root's height, taken from its content once per presentation, so everything on it, Model sign-in
    /// included, rests above the search field. It may grow once when the catalog arrives after the sheet is up,
    /// never shrinks, and holds through a push, a search and the way back.
    @State private var fittedHeight: CGFloat?
    @State private var fittedWithCatalog = false
    /// The least it rests at, for a catalog that is loading, failed or empty. It does not grow with the text
    /// size: the fitted height already does, and a scaled floor left empty space above search at large sizes.
    private static let minimumHeight: CGFloat = 456
    /// The first card sits this far below the title bar, as in the system's own sheets with a headerless first
    /// section (Reminders' New List: 8.7 pt); the list's default top inset left 33.6 pt.
    static let listTopMargin: CGFloat = 9
    /// One line per row, as in the system's compact lists.
    static let rowHeight: CGFloat = 44
    @State private var query = ""
    @State private var isSearching = false
    /// Recent's order when the sheet opened, so it does not reshuffle while it is open.
    @State private var recentOrder: [String]?
    @State private var path: [ChatModelPickerRoute]
    /// The sign-in flow, shared by the accounts page and each provider's page for as long as the sheet is up.
    @State private var accounts = ChatModelAccountsOwner()

    var body: some View {
        let catalog = self.viewModel.modelPickerCatalog(recentOrder: self.recentOrder)
        NavigationStack(path: self.$path) {
            self.modelsRoot(catalog)
                .toolbar {
                    OpenClawSheetCloseItem(identifier: "chat-model-picker-close", action: self.onClose)
                    ToolbarItem(placement: .topBarTrailing) {
                        NavigationLink(value: ChatModelPickerRoute.accounts) {
                            HStack(spacing: 3) {
                                Text("Accounts")
                                Image(systemName: "chevron.right")
                                    .font(.footnote.weight(.semibold))
                                    .accessibilityHidden(true)
                            }
                        }
                        // VoiceOver reads the page it opens.
                        .accessibilityLabel(Text(ChatModelAccountsCopy.title))
                        .accessibilityIdentifier("chat-model-sign-in")
                    }
                }
                .navigationDestination(for: ChatModelPickerRoute.self) { route in
                    switch route {
                    case let .provider(providerID):
                        ChatModelPickerProviderPage(
                            viewModel: self.viewModel,
                            catalog: catalog,
                            providerID: providerID,
                            onPick: self.onPick)
                    case .accounts:
                        ChatModelAccountsPage(owner: self.accounts, viewModel: self.viewModel)
                    case let .account(accountID):
                        ChatModelAccountPage(
                            owner: self.accounts,
                            viewModel: self.viewModel,
                            accountID: accountID,
                            onNeedsRoom: { self.detent = .large })
                    }
                }
        }
        .tint(.primary)
        .accessibilityIdentifier("chat-model-picker")
        .onAppear { self.recentOrder = self.recentOrder ?? self.viewModel.modelPickerRecentIDs }
        // All pages share the same viewport, so Back reveals the laid-out list during the native pop.
        .presentationDetents([self.restingDetent, .large], selection: Binding(
            get: { self.detent == .large ? .large : self.restingDetent },
            set: { self.detent = $0 }))
        .presentationDragIndicator(.visible)
        // Below full height iOS draws the sheet as glass, which lets the composer's red button tint it
        // and turns the grouped rows gray. One opaque grouped background, as on the Pages sheet, keeps the
        // sheet and its rows the same at every height.
        .presentationBackground(Color(uiColor: .systemGroupedBackground))
        // A catalog that failed or came back empty loads again each time the picker opens, showing the
        // loading state rather than the old failure while it does.
        .task {
            if self.viewModel.modelChoices.isEmpty {
                await self.viewModel.retryModelCatalog()
            } else {
                // The cached or last list shows now; a fresh one replaces it quietly if it changed.
                await self.viewModel.fetchModels()
            }
        }
        .onChange(of: self.path) { previous, current in
            // The native option picker can cover the account page without popping its route.
            guard let route = previous.last, case .account = route, !current.contains(route),
                  case let .ready(model) = self.accounts.phase
            else { return }
            Task { await model.cancel() }
        }
        // Closing the sheet ends a sign-in still running, as the old sign-in sheet's Close did.
        .onDisappear { Task { await self.accounts.close() } }
    }

    private func modelsRoot(_ catalog: ChatModelPickerCatalog) -> some View {
        List {
            self.rootContent(catalog)
        }
        .listStyle(.insetGrouped)
        .environment(\.defaultMinListRowHeight, ChatModelPickerSheet.rowHeight)
        .contentMargins(.top, ChatModelPickerSheet.listTopMargin, for: .scrollContent)
        .onScrollGeometryChange(for: CGFloat.self) {
            // Nothing to fit until the list has laid out its rows.
            $0.contentSize.height > 0 ? $0.contentSize.height + $0.contentInsets.top + $0.contentInsets.bottom : 0
        } action: { _, height in
            // The bottom inset holds the floating bar, so the resting height leaves room for it.
            self.fitRestingHeight(to: height)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            ChatModelPickerDock(viewModel: self.viewModel, query: self.$query, isSearching: self.$isSearching)
        }
        // Results and the keyboard need the room.
        .onChange(of: self.isSearching) { _, searching in
            if searching { self.detent = .large }
        }
        .navigationTitle(Text("Model"))
        .navigationBarTitleDisplayMode(.inline)
    }

    private var restingDetent: PresentationDetent {
        // Above the large detent the system rests at large, and the list scrolls.
        .height(max(Self.minimumHeight, self.fittedHeight ?? 0))
    }

    private func fitRestingHeight(to height: CGFloat) {
        // Search results are not the root; the first fit holds.
        guard self.query.isEmpty, height > 0 else { return }
        let hasCatalog = !self.viewModel.modelChoices.isEmpty
        if self.fittedHeight == nil {
            self.fittedHeight = height
            self.fittedWithCatalog = hasCatalog
        } else if !self.fittedWithCatalog, hasCatalog {
            // The catalog arrived after the sheet was up: grow once, in the frame the list fills.
            self.fittedHeight = max(self.fittedHeight ?? 0, height)
            self.fittedWithCatalog = true
        }
    }

    @ViewBuilder
    private func rootContent(_ catalog: ChatModelPickerCatalog) -> some View {
        let query = self.query.trimmingCharacters(in: .whitespacesAndNewlines)
        if !query.isEmpty {
            let results = catalog.search(query)
            if results.isEmpty {
                ContentUnavailableView {
                    Label {
                        Text(verbatim: String(format: String(localized: "No results for “%@”"), query))
                            .font(OpenClawChatTypography.settingsBody)
                    } icon: {
                        Image(systemName: "magnifyingglass")
                    }
                }
                .listRowBackground(Color.clear)
                .accessibilityIdentifier("chat-model-picker-no-results")
            } else {
                Section {
                    ForEach(results) { self.modelRow($0, catalog: catalog) }
                }
            }
        } else if self.viewModel.modelChoices.isEmpty {
            Section {
                if let message = self.viewModel.modelCatalogMessage {
                    Text(message).font(OpenClawChatTypography.settingsBody).foregroundStyle(.secondary)
                        .accessibilityIdentifier("chat-model-picker-message")
                }
                if self.viewModel.modelCatalogIssue != nil {
                    ChatModelSignInButtonRow(
                        title: ChatModelAccountsCopy.tryAgain,
                        isBusy: false,
                        id: "chat-model-picker-try-again")
                    {
                        await self.viewModel.retryModelCatalog()
                    }
                } else {
                    ProgressView().frame(maxWidth: .infinity)
                }
            }
        } else {
            // A model can sit in two sections at once; each section keeps its own row identities.
            if !catalog.favorites.isEmpty {
                Section {
                    ForEach(catalog.favorites) { self.modelRow($0, catalog: catalog) }
                } header: {
                    Text("Favorites").font(OpenClawChatTypography.settingsSectionHeader)
                }
            }
            if !catalog.recents.isEmpty {
                Section {
                    ForEach(catalog.recents) { self.modelRow($0, catalog: catalog) }
                } header: {
                    Text("Recent").font(OpenClawChatTypography.settingsSectionHeader)
                }
            }
            if catalog.providers.count == 1, let provider = catalog.providers.first,
               let need = self.signInNeed(provider)
            {
                ChatModelPickerSignInSection(providerID: provider.id, need: need)
            }
            Section {
                if catalog.providers.count == 1, let provider = catalog.providers.first {
                    ForEach(provider.models) { self.modelRow($0, catalog: catalog) }
                } else {
                    ForEach(catalog.providers) { self.providerRow($0, count: catalog.modelCounts[$0.id] ?? 0) }
                }
            } header: {
                if catalog.providers.count == 1, let provider = catalog.providers.first {
                    Text(verbatim: provider.displayName).font(OpenClawChatTypography.settingsSectionHeader)
                } else if !catalog.favorites.isEmpty || !catalog.recents.isEmpty {
                    Text("Providers").font(OpenClawChatTypography.settingsSectionHeader)
                }
            }
        }
    }

    private func modelRow(_ model: OpenClawChatModelChoice, catalog: ChatModelPickerCatalog) -> some View {
        ChatModelPickerModelRow(
            viewModel: self.viewModel,
            model: model,
            providerID: catalog.provider(for: model)?.id ?? model.provider,
            onPick: self.onPick)
    }

    /// A plain drill-in row. The current model carries the check on the root and on its provider's page. A
    /// second line appears only when none of its models can be used until someone signs in.
    private func providerRow(_ provider: ChatModelProviderSection, count: Int) -> some View {
        let need = self.signInNeed(provider)
        return NavigationLink(value: ChatModelPickerRoute.provider(provider.id)) {
            // The list's value cell: the count sits before the chevron in the secondary ink.
            LabeledContent {
                Text(count, format: .number)
            } label: {
                HStack(spacing: 12) {
                    ChatProviderMark(providerID: provider.id)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: provider.displayName)
                        if let need {
                            Text(verbatim: need.pickerDescription)
                                .font(OpenClawChatTypography.settingsFootnote)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            }
            .font(OpenClawChatTypography.settingsBody)
        }
        .accessibilityLabel(Text(verbatim: [provider.displayName, need?.pickerDescription].compactMap(\.self)
                .joined(separator: ", ")))
        .accessibilityValue(Text(verbatim: count == 1 ? String(localized: "1 model") :
                String(format: String(localized: "%lld models"), Int64(count))))
        .accessibilityIdentifier("chat-model-picker-provider-\(provider.id)")
    }

    /// Model rows only say why they can't be used when the catalog reports it for this chat; so does this.
    private func signInNeed(_ provider: ChatModelProviderSection) -> OpenClawChatModelUnavailableReason? {
        self.viewModel.modelAvailabilityIsSessionScoped ? provider.signInNeed : nil
    }
}

/// Leads a provider whose models all wait on a sign-in to that provider's account.
private struct ChatModelPickerSignInSection: View {
    let providerID: String
    let need: OpenClawChatModelUnavailableReason

    var body: some View {
        Section {
            NavigationLink(value: ChatModelPickerRoute.account(self.providerID)) {
                Text(self.need == .authFailed ? ChatModelAccountsCopy.signInAgain : ChatModelAccountsCopy.signIn)
                    .font(OpenClawChatTypography.settingsBody)
            }
            .accessibilityIdentifier("chat-model-picker-sign-in-\(self.providerID)")
        }
    }
}

/// One provider's models, pushed with the system back button and edge swipe.
private struct ChatModelPickerProviderPage: View {
    let viewModel: OpenClawChatViewModel
    let catalog: ChatModelPickerCatalog
    let providerID: String
    let onPick: () -> Void

    var body: some View {
        let provider = self.catalog.providers.first { $0.id == self.providerID }
        List {
            if let provider, self.viewModel.modelAvailabilityIsSessionScoped, let need = provider.signInNeed {
                ChatModelPickerSignInSection(providerID: provider.id, need: need)
            }
            Section {
                ForEach(provider?.models ?? []) { model in
                    ChatModelPickerModelRow(
                        viewModel: self.viewModel,
                        model: model,
                        providerID: self.providerID,
                        onPick: self.onPick)
                }
            }
        }
        .listStyle(.insetGrouped)
        .environment(\.defaultMinListRowHeight, ChatModelPickerSheet.rowHeight)
        .contentMargins(.top, ChatModelPickerSheet.listTopMargin, for: .scrollContent)
        .navigationTitle(Text(verbatim: provider?.displayName ?? self.providerID))
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct ChatModelPickerModelRow: View {
    let viewModel: OpenClawChatViewModel
    let model: OpenClawChatModelChoice
    let providerID: String
    let onPick: () -> Void

    var body: some View {
        let unavailable = self.viewModel.modelUnavailableDescription(self.model)
        let isCurrent = self.viewModel.isCurrentPickerModel(self.model)
        let isFavorite = self.viewModel.modelPickerFavorites.contains(self.model.selectionID)
        let name = OpenClawChatViewModel.shortModelLabel(
            name: self.model.name,
            provider: self.model.provider,
            modelID: self.model.modelID)
        // One line per model; a second only says why it can't be used.
        let detail = unavailable ?? ""
        Button {
            if !isCurrent {
                self.viewModel.selectModel(self.model.selectionID)
            }
            self.onPick()
        } label: {
            HStack(spacing: 12) {
                // The mark names the route the model is served through, as on the provider rows.
                ChatProviderMark(providerID: self.providerID)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: name).font(OpenClawChatTypography.settingsBody).foregroundStyle(Color.primary)
                    if !detail.isEmpty {
                        Text(verbatim: detail).font(OpenClawChatTypography.settingsFootnote).foregroundStyle(.secondary)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if isCurrent {
                    ChatSelectionCheck()
                }
            }
        }
        .disabled(unavailable != nil || self.viewModel.composerModelChoicesLocked)
        .contextMenu {
            Button {
                self.viewModel.toggleModelPinned(self.model.selectionID)
            } label: {
                Label {
                    Text(isFavorite ? "Remove from Favorites" : "Add to Favorites")
                        .font(OpenClawChatTypography.settingsBody)
                } icon: {
                    Image(systemName: isFavorite ? "star.slash" : "star")
                }
            }
        }
        // The button stays the accessibility element, so VoiceOver and UI tests see it disabled.
        .accessibilityLabel(Text(verbatim: [name, detail].filter { !$0.isEmpty }.joined(separator: ", ")))
        .accessibilityAddTraits(isCurrent ? .isSelected : [])
        .accessibilityIdentifier("chat-model-picker-model-\(self.model.selectionID)")
    }
}

/// The mark for the selected row in a selection list. Its weight matches the row's regular body text, as SF
/// Symbols are drawn to, so it reads as a mark rather than a bold glyph; it takes the list's tint.
struct ChatSelectionCheck: View {
    var body: some View {
        Image(systemName: "checkmark")
            .font(.body.weight(.regular))
            .foregroundStyle(.tint)
            .accessibilityHidden(true)
    }
}
#endif
