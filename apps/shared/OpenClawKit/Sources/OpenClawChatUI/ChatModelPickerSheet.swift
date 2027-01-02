#if os(iOS)
import SwiftUI
import UIKit

struct ChatModelPickerSheet: View {
    static let listTopMargin: CGFloat = 9
    let viewModel: OpenClawChatViewModel
    let onClose: () -> Void
    @State private var path: [ChatModelPickerRoute]
    @State private var accounts = ChatModelAccountsOwner()
    @State private var expanded = false
    @State private var initialHeight: CGFloat?
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @ScaledMetric(relativeTo: .body) private var rowHeight: CGFloat = 44

    init(viewModel: OpenClawChatViewModel, opensAccounts: Bool, onClose: @escaping () -> Void) {
        self.viewModel = viewModel
        self.onClose = onClose
        self._path = State(initialValue: opensAccounts ? [.accounts] : [])
    }

    var body: some View {
        let catalog = self.viewModel.modelPickerCatalog(recentOrder: [])
        let height = self.initialHeight ?? self.restingHeight(catalog)
        let compact = PresentationDetent.height(height)
        let requiresLarge = self.typeSize.isAccessibilitySize || self.verticalSizeClass == .compact || !self.path
            .isEmpty
        NavigationStack(path: self.$path) {
            ChatModelBrowser(
                viewModel: self.viewModel,
                catalog: catalog,
                path: self.$path,
                expanded: self.$expanded)
                .navigationTitle(Text("Model"))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar(.hidden, for: .navigationBar)
                .navigationDestination(for: ChatModelPickerRoute.self) { route in
                    switch route {
                    case .accounts:
                        ChatModelAccountsPage(owner: self.accounts, viewModel: self.viewModel)
                    case let .account(accountID):
                        ChatModelAccountPage(
                            owner: self.accounts,
                            viewModel: self.viewModel,
                            accountID: accountID,
                            onNeedsRoom: {})
                    }
                }
                .accessibilityAction(.escape, self.onClose)
        }
        .tint(.primary)
        .accessibilityIdentifier("chat-model-picker")
        .onAppear { self.initialHeight = height }
        .presentationDetents(requiresLarge ? [.large] : [compact, .large], selection: Binding(
            get: { requiresLarge || self.expanded ? .large : compact },
            set: { if !requiresLarge { self.expanded = $0 == .large } }))
        .presentationDragIndicator(.visible)
        .presentationContentInteraction(.scrolls)
        .presentationBackground(Color(uiColor: .systemGroupedBackground))
        .task { await self.viewModel.loadModelFavorites() }
        .task {
            await self.viewModel.presentationModelCatalogRead(session: self.viewModel.currentSessionSnapshot()).value
        }
        .onChange(of: self.path) { previous, current in
            guard let route = previous.last, case .account = route, !current.contains(route),
                  case let .ready(model) = self.accounts.phase
            else { return }
            Task { await model.cancel() }
        }
        .onDisappear { Task { await self.accounts.close() } }
    }

    private func restingHeight(_ catalog: ChatModelPickerCatalog) -> CGFloat {
        let count = self.viewModel.openingPickerModels(in: catalog).count
        let loading = count == 0 && self.viewModel.modelCatalogIssue == nil
        let rows = loading ? 5 : (count > 5 ? 5.4 : CGFloat(max(3, count)))
        let footer: CGFloat = self.viewModel.showsThinkingPicker || loading ? 104 :
            (self.viewModel.composerOffersSpeedChoices ? 52 : 0)
        return 73 + rows * max(44, self.rowHeight) + footer
    }
}

extension View {
    @ViewBuilder fileprivate func pickerGlass(
        id: String,
        in namespace: Namespace.ID,
        tinted: Bool = false) -> some View
    {
        if #available(iOS 26, *) {
            self.glassEffect(
                .regular.tint(tinted ? .primary.opacity(0.12) : nil).interactive(), in: .capsule)
                .glassEffectID(id, in: namespace)
        } else {
            self.background(.regularMaterial, in: Capsule())
        }
    }

    fileprivate func pickerFade(_ edge: VerticalEdge) -> some View {
        let sheet = Color(uiColor: .systemGroupedBackground)
        return self.background {
            VStack(spacing: 0) {
                if edge == .top { sheet.frame(maxHeight: .infinity) }
                LinearGradient(
                    colors: [sheet, sheet.opacity(0)],
                    startPoint: edge == .top ? .top : .bottom,
                    endPoint: edge == .top ? .bottom : .top)
                    .frame(height: 28)
                if edge == .bottom { sheet.frame(maxHeight: .infinity) }
            }
            .padding(edge == .top ? .bottom : .top, -14)
            .ignoresSafeArea()
            .allowsHitTesting(false)
        }
    }

    @ViewBuilder fileprivate func pickerScrollEdges() -> some View {
        if #available(iOS 26, *) {
            self.scrollEdgeEffectHidden(true, for: .all)
        } else {
            self
        }
    }
}

extension ChatModelPickerCatalog {
    func openingScope(current: OpenClawChatModelChoice?) -> ChatModelScope {
        if !self.favorites.isEmpty { return .favorites }
        let provider = current.flatMap { self.provider(for: $0) } ?? self.providers.first
        return provider.map { .provider($0.id) } ?? .all
    }

    func models(in scope: ChatModelScope) -> [OpenClawChatModelChoice] {
        switch scope {
        case .favorites: self.favorites
        case let .provider(id): self.providers.first { $0.id == id }?.models ?? []
        case .all: self.providers.flatMap(\.models)
        }
    }
}

extension OpenClawChatViewModel {
    func openingPickerScope(in catalog: ChatModelPickerCatalog) -> ChatModelScope {
        catalog.openingScope(current: self.selectedModelChoice(for: self.currentSessionEntry()))
    }

    func openingPickerModels(in catalog: ChatModelPickerCatalog) -> [OpenClawChatModelChoice] {
        catalog.models(in: self.openingPickerScope(in: catalog))
    }
}

private struct ChatModelBrowser: View {
    let viewModel: OpenClawChatViewModel
    let catalog: ChatModelPickerCatalog
    @Binding var path: [ChatModelPickerRoute]
    @Binding var expanded: Bool
    @State private var selection: ChatModelScope?
    @State private var searching = false
    @State private var query = ""
    @State private var positions: [ChatModelScope: CGFloat] = [:]
    @State private var position = ScrollPosition(edge: .top)
    @FocusState private var focused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var glass

    private static let tabLimit = 6

    private var scope: ChatModelScope {
        switch self.selection {
        case .favorites where !self.catalog.favorites.isEmpty: .favorites
        case let .provider(id) where self.catalog.providers.contains { $0.id == id }: .provider(id)
        case .all: .all
        default: self.viewModel.openingPickerScope(in: self.catalog)
        }
    }

    private var tabs: [ChatModelPickerTabs.Item] {
        let favorites = self.catalog.favorites.isEmpty ? [] : [ChatModelPickerTabs.Item(
            scope: .favorites, title: String(localized: "Favorites"), identifier: "chat-model-picker-favorites")]
        return Array((favorites + self.catalog.providers.map { provider in
            .init(
                scope: .provider(provider.id),
                title: provider.pickerLabel(sessionScoped: self.viewModel.modelAvailabilityIsSessionScoped),
                identifier: "chat-model-picker-provider-\(provider.id)")
        }).prefix(Self.tabLimit))
    }

    private var provider: ChatModelProviderSection? {
        guard case let .provider(id) = self.scope else { return nil }
        return self.catalog.providers.first { $0.id == id }
    }

    private var prompt: String {
        switch self.scope {
        case .favorites: String(localized: "Search starred")
        case .all: String(localized: "Search models")
        case let .provider(id): String(format: String(localized: "Search %@"), self.provider?.displayName ?? id)
        }
    }

    var body: some View {
        let term = self.query.trimmingCharacters(in: .whitespacesAndNewlines)
        ZStack {
            self.list(term: "")
                .scrollPosition(self.$position)
                .onScrollGeometryChange(for: CGFloat.self) { $0.contentOffset.y + $0.contentInsets.top
                } action: { _, y in
                    if !self.searching { self.positions[self.scope] = max(0, y) }
                }
                .opacity(term.isEmpty ? 1 : 0)
                .allowsHitTesting(term.isEmpty)
                .accessibilityHidden(!term.isEmpty)
            if !term.isEmpty {
                self.list(term: term).id(term)
            }
        }
        .pickerScrollEdges()
        .modifier(ChatSafeAreaBar(edge: .top) {
            self.header
                .padding(.horizontal, 12)
                .padding(.top, 15)
                .padding(.bottom, 8)
                .pickerFade(.top)
        })
        .modifier(ChatSafeAreaBar(edge: .bottom) {
            if self.viewModel.composerOffersEffortChoices {
                ChatModelPickerEffort(viewModel: self.viewModel)
                    .id(self.viewModel.canonicalModelSelectionID)
                    .pickerFade(.bottom)
            }
        })
        .ignoresSafeArea(self.searching ? [] : .keyboard, edges: .bottom)
        .onAppear { if !self.catalog.providers.isEmpty { self.selection = self.scope } }
        .onChange(of: self.catalog.providers.map(\.id)) { _, ids in
            if self.selection == nil, !ids.isEmpty { self.selection = self.scope }
        }
        .onChange(of: self.scope) { _, newScope in
            self.position.scrollTo(y: self.positions[newScope] ?? 0)
        }
    }

    private var header: some View {
        Group {
            if #available(iOS 26, *) {
                GlassEffectContainer(spacing: 6) { self.headerContent }
            } else {
                self.headerContent
            }
        }
        .buttonStyle(.plain)
        .animation(self.reduceMotion ? nil : .snappy(duration: 0.22), value: self.searching)
        .frame(minHeight: 44)
    }

    private var headerContent: some View {
        ZStack(alignment: .trailing) {
            if !self.searching {
                HStack(spacing: 8) {
                    ChatModelPickerTabs(items: self.tabs, selection: self.scope) { self.selection = $0 }
                        .id(self.tabs)
                        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                        .opacity(self.tabs.isEmpty ? 0 : 1)
                    self.more
                    Button {
                        self.searching = true
                    } label: {
                        Image(systemName: "magnifyingglass")
                            .font(OpenClawChatTypography.settingsBody.weight(.medium))
                            .frame(width: 44, height: 44)
                            .pickerGlass(id: "search", in: self.glass)
                            .contentShape(Circle())
                    }
                    .accessibilityLabel(Text("Search"))
                    .accessibilityIdentifier("chat-model-picker-search")
                }
            } else {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass").accessibilityHidden(true)
                    TextField(text: self.$query, prompt: Text(verbatim: self.prompt)) { Text("Search models") }
                        .font(OpenClawChatTypography.body(size: 16, weight: .regular, relativeTo: .callout))
                        .foregroundStyle(.primary)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.search)
                        .focused(self.$focused)
                        .onAppear { self.focused = true }
                        .accessibilityIdentifier("chat-model-picker-query")
                    Button(action: self.closeSearch) {
                        Image(systemName: "xmark.circle.fill")
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel(Text("Close search"))
                    .accessibilityIdentifier("chat-model-picker-close-search")
                }
                .padding(.leading, 13)
                .frame(minHeight: 44)
                .pickerGlass(id: "search", in: self.glass)
                .accessibilityAction(.escape, self.closeSearch)
            }
        }
    }

    private var more: some View {
        let tabs = self.tabs.map(\.scope)
        let hidden = self.catalog.providers.filter { !tabs.contains(.provider($0.id)) }
        return Menu {
            ForEach(hidden) { provider in
                self.moreScope(.provider(provider.id)) { Text(verbatim: provider.displayName) }
                    .accessibilityLabel(Text(verbatim: provider.pickerLabel(
                        sessionScoped: self.viewModel.modelAvailabilityIsSessionScoped)))
            }
            self.moreScope(.all) { Label("All models", systemImage: "square.grid.2x2") }
                .accessibilityIdentifier("chat-model-picker-all")
            Divider()
            Button {
                self.path.append(.accounts)
            } label: {
                Label("Provider sign in", systemImage: "person.crop.circle")
            }
            .accessibilityIdentifier("chat-model-sign-in")
        } label: {
            Image(systemName: "ellipsis")
                .font(OpenClawChatTypography.settingsBody.weight(.semibold))
                .frame(width: 44, height: 44)
                .pickerGlass(id: "more", in: self.glass, tinted: !tabs.contains(self.scope))
                .contentShape(Circle())
        }
        .menuOrder(.fixed)
        .accessibilityLabel(Text("More"))
        .accessibilityIdentifier("chat-model-picker-more")
    }

    private func moreScope(_ scope: ChatModelScope, @ViewBuilder label: () -> some View) -> some View {
        Toggle(isOn: Binding(get: { self.scope == scope }, set: { _ in self.select(scope) }), label: label)
    }

    private func select(_ scope: ChatModelScope) {
        self.selection = scope
        if scope == .all { self.expanded = true }
    }

    private func closeSearch() {
        self.focused = false
        self.query = ""
        self.searching = false
        self.position.scrollTo(y: self.positions[self.scope] ?? 0)
    }

    private func list(term: String) -> some View {
        let models = self.models(matching: term)
        return ScrollView {
            LazyVStack(spacing: 0) {
                if self.viewModel.modelChoices.isEmpty {
                    self.catalogStatus
                } else {
                    if let provider = self.provider, self.viewModel.modelAvailabilityIsSessionScoped,
                       let need = provider.signInNeed
                    {
                        NavigationLink(value: ChatModelPickerRoute.account(provider.id)) {
                            HStack {
                                Text(need == .authFailed ? ChatModelAccountsCopy.signInAgain : ChatModelAccountsCopy
                                    .signIn)
                                    .font(OpenClawChatTypography.settingsBody)
                                Spacer()
                                Image(systemName: "chevron.right").foregroundStyle(.secondary)
                            }
                            .padding(.horizontal, 20)
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .accessibilityIdentifier("chat-model-picker-sign-in-\(provider.id)")
                    }
                    if models.isEmpty {
                        Text("No models found")
                            .font(OpenClawChatTypography.settingsBody)
                            .foregroundStyle(.secondary)
                            .padding(.top, 16)
                            .accessibilityIdentifier("chat-model-picker-no-results")
                        Button("Show all models") {
                            self.closeSearch()
                            self.select(.all)
                        }
                        .font(OpenClawChatTypography.settingsBody)
                        .frame(minHeight: 44)
                    }
                    let routes = ChatModelRouteLabels(models: models, scope: self.scope)
                    ForEach(Array(models.enumerated()), id: \.element.id) { index, model in
                        if let header = routes.header(at: index) {
                            Text(verbatim: header)
                                .font(OpenClawChatTypography.settingsSectionHeader)
                                .foregroundStyle(.secondary)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 20)
                                .padding(.top, index == 0 ? 4 : 18)
                                .padding(.bottom, 4)
                                .accessibilityAddTraits(.isHeader)
                        }
                        ChatModelPickerModelRow(
                            viewModel: self.viewModel,
                            model: model,
                            provider: self.servingProvider(for: model),
                            showsProvider: self.scope == .all,
                            route: routes.name(at: index),
                            caption: routes.caption(at: index),
                            onPick: { if self.searching { self.closeSearch() } })
                    }
                }
            }
        }
        .scrollDismissesKeyboard(.interactively)
        .buttonStyle(.plain)
    }

    private func servingProvider(for model: OpenClawChatModelChoice) -> ChatModelProviderSection? {
        if let provider = self.provider { return provider }
        let id = ChatModelPickerStore.pickerProvider(model)
        return self.catalog.providers.first { $0.id == id }
    }

    private func models(matching term: String) -> [OpenClawChatModelChoice] {
        if term.isEmpty { return self.catalog.models(in: self.scope) }
        let results = self.catalog.search(term)
        guard self.scope != .all else { return results }
        let ids = Set(results.map(\.selectionID))
        return self.catalog.models(in: self.scope).filter { ids.contains($0.selectionID) }
    }

    @ViewBuilder private var catalogStatus: some View {
        if let message = self.viewModel.modelCatalogMessage {
            Text(message).font(OpenClawChatTypography.settingsBody).foregroundStyle(.secondary)
                .padding().accessibilityIdentifier("chat-model-picker-message")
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
            ProgressView().frame(maxWidth: .infinity).padding()
        }
    }
}

extension ChatModelProviderSection {
    func pickerLabel(sessionScoped: Bool) -> String {
        guard sessionScoped, let need = self.signInNeed else { return self.displayName }
        return self.displayName + ", " + need.pickerDescription
    }
}

@MainActor
struct ChatModelRouteLabels {
    private let names: [String?]
    private let grouped: Bool

    init(models: [OpenClawChatModelChoice], scope: ChatModelScope) {
        let names = models.map { model -> String? in
            guard ChatModelPickerStore.pickerProvider(model) == "anthropic" else { return nil }
            return ChatModelPickerStore.runsOnClaudeCLI(model) ? "Claude CLI" : "Anthropic API"
        }
        self.names = Set(names.compactMap(\.self)).count > 1 ? names : []
        self.grouped = scope == .provider("anthropic")
    }

    func name(at index: Int) -> String? {
        self.names.isEmpty ? nil : self.names[index]
    }

    func header(at index: Int) -> String? {
        guard self.grouped, let name = self.name(at: index) else { return nil }
        return index == 0 || self.names[index - 1] != name ? name : nil
    }

    func caption(at index: Int) -> String? {
        self.grouped ? nil : self.name(at: index)
    }
}

private struct ChatModelPickerModelRow: View {
    let viewModel: OpenClawChatViewModel
    let model: OpenClawChatModelChoice
    let provider: ChatModelProviderSection?
    let showsProvider: Bool
    let route: String?
    let caption: String?
    let onPick: () -> Void

    var body: some View {
        let unavailable = self.viewModel.modelUnavailableDescription(self.model)
        let current = self.viewModel.isCurrentPickerModel(self.model)
        let favorite = self.viewModel.modelPickerFavorites.contains(self.model.selectionID)
        let name = OpenClawChatViewModel.shortModelLabel(
            name: self.model.name,
            provider: self.model.provider,
            modelID: self.model.modelID,
            choices: self.viewModel.modelChoices)
        let providerName = self.provider?.displayName ?? self.model.provider
        let spokenName = name + ", " + (self.route ?? providerName)
        HStack(spacing: 0) {
            Button {
                if !current { self.viewModel.selectModel(self.model.selectionID) }
                self.onPick()
            } label: {
                HStack(spacing: 9) {
                    ChatProviderMark(
                        providerID: self.provider?.id ?? self.model.provider,
                        size: 18,
                        picker: true)
                        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: name)
                            .font(current ? OpenClawChatTypography.settingsBodyEmphasized
                                : OpenClawChatTypography.settingsBody)
                            .fixedSize(horizontal: false, vertical: true)
                        if self.showsProvider || self.caption != nil || unavailable != nil {
                            Text(verbatim: [self.caption ?? (self.showsProvider ? providerName : nil), unavailable]
                                .compactMap(\.self)
                                .joined(separator: " · "))
                                .font(OpenClawChatTypography.settingsFootnote).foregroundStyle(.secondary)
                        }
                    }
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    if current { ChatSelectionCheck().dynamicTypeSize(...DynamicTypeSize.xxxLarge) }
                }
                .padding(.leading, 19)
                .padding(.vertical, 6)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .disabled(unavailable != nil || self.viewModel.composerModelChoicesLocked)
            .accessibilityLabel(Text(verbatim: [spokenName, unavailable].compactMap(\.self)
                    .joined(separator: ", ")))
            .accessibilityAddTraits(current ? .isSelected : [])
            .accessibilityIdentifier("chat-model-picker-model-\(self.model.selectionID)")
            Button { self.viewModel.toggleModelPinned(self.model.selectionID) } label: {
                Image(systemName: favorite ? "star.fill" : "star")
                    .font(OpenClawChatTypography.body(size: 15, weight: .regular, relativeTo: .callout))
                    .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                    .foregroundStyle(favorite ? Color.primary : Color.secondary)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(favorite ? "Remove from Favorites" : "Add to Favorites")
            .accessibilityValue(Text(verbatim: spokenName))
            .accessibilityIdentifier("chat-model-picker-star-\(self.model.selectionID)")
        }
        .padding(.trailing, 7)
        .background(Color.primary.opacity(current ? 0.045 : 0))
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
