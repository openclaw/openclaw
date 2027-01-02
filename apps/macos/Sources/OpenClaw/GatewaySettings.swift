import SwiftUI

@MainActor
struct GatewaySettings: View {
    /// Keep inputs and sheet identity together so reconnect cannot initialize
    /// the editor's state from an earlier blank Add Gateway presentation.
    private struct EditorPresentation: Identifiable {
        let id = UUID()
        var name = ""
        var address = ""
        var isReconnecting = false
    }

    @State private var profiles: [MacGatewayProfile]
    @State private var tailscaleSignInProfileIDs: Set<String> = []
    @State private var isSavingSignInChoice = false
    @State private var hasLoaded: Bool
    @State private var isLoading = false
    @State private var isRemoving = false
    @State private var editorPresentation: EditorPresentation?
    @State private var pendingRemoval: MacGatewayProfile?
    @State private var errorMessage: String?
    private let isPreview: Bool

    init(
        profiles: [MacGatewayProfile]? = nil,
        isPreview: Bool = ProcessInfo.processInfo.isPreview)
    {
        _profiles = State(initialValue: profiles ?? [])
        _hasLoaded = State(initialValue: profiles != nil)
        self.isPreview = isPreview
    }

    var body: some View {
        Form {
            Section {
                self.content
            } header: {
                HStack {
                    Text("Saved Gateways")
                    Spacer()
                    Button {
                        guard !self.isRemoving else { return }
                        self.editorPresentation = EditorPresentation()
                    } label: {
                        Label("Add Gateway", systemImage: "plus")
                    }
                    .controlSize(.small)
                    .disabled(self.isRemoving)
                }
            } footer: {
                Text("""
                Save Gateway connections for chat windows. The primary Gateway under \
                Connection still owns Mac integrations and Talk Mode.
                """)
            }
        }
        .formStyle(.grouped)
        .task {
            guard !self.hasLoaded, !self.isPreview else { return }
            self.hasLoaded = true
            await self.refresh()
        }
        .sheet(item: self.$editorPresentation) { presentation in
            GatewayProfileEditor(
                name: presentation.name,
                address: presentation.address,
                isReconnecting: presentation.isReconnecting,
                personalProfileIDs: self.tailscaleSignInProfileIDs)
            { profile in
                self.profiles.removeAll { $0.id == profile.id }
                self.profiles.append(profile)
                self.profiles = MacGatewayProfileStore.sortedProfiles(self.profiles)
            }
        }
        .alert("Remove Gateway?", isPresented: Binding(
            get: { self.pendingRemoval != nil },
            set: {
                if !$0 {
                    self.pendingRemoval = nil
                }
            })) {
                Button("Cancel", role: .cancel) {
                    self.pendingRemoval = nil
                }
                Button("Remove", role: .destructive) {
                    guard let profile = self.pendingRemoval else { return }
                    self.pendingRemoval = nil
                    // Serialize profile mutations across the Keychain and
                    // connection-shutdown awaits so a same-ID re-add cannot race.
                    self.isRemoving = true
                    Task { await self.remove(profile) }
                }
        } message: {
            if let profile = self.pendingRemoval {
                Text(String(
                    format: String(localized: """
                    %@ and its saved credentials will be removed. Its open windows will close.
                    """),
                    profile.name))
            }
        }
        .alert("Gateway Error", isPresented: Binding(
            get: { self.errorMessage != nil },
            set: {
                if !$0 {
                    self.errorMessage = nil
                }
            })) {
                Button("OK") {
                    self.errorMessage = nil
                }
        } message: {
            Text(self.errorMessage ?? "")
        }
    }

    @ViewBuilder
    private var content: some View {
        if self.isLoading, self.profiles.isEmpty {
            HStack(spacing: 8) {
                ProgressView()
                    .controlSize(.small)
                Text("Loading Gateways…")
                    .foregroundStyle(.secondary)
            }
        } else if self.profiles.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                Text("No Gateways saved")
                Text("""
                Add a Gateway here, then use File → New Gateway Window… whenever you want another window for it.
                """)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            }
        } else {
            ForEach(self.profiles) { profile in
                let removalLabel = Text(verbatim: String(
                    format: String(localized: "Remove %@"), profile.name))
                LabeledContent {
                    HStack(spacing: 8) {
                        Button("Open Window") {
                            guard !self.isRemoving else { return }
                            AppNavigationActions.openGateway(.profile(profile.id), newWindow: true)
                        }
                        .disabled(self.isRemoving)
                        Button("Reconnect") {
                            self.editorPresentation = EditorPresentation(
                                name: profile.name,
                                address: profile.url.absoluteString,
                                isReconnecting: true)
                        }
                        .disabled(self.isRemoving)
                        Button(role: .destructive) {
                            guard !self.isRemoving else { return }
                            self.pendingRemoval = profile
                        } label: {
                            Image(systemName: "trash")
                        }
                        .accessibilityLabel(removalLabel)
                        .help(removalLabel)
                        .disabled(self.isRemoving)
                    }
                } label: {
                    Text(verbatim: profile.name)
                    Text(verbatim: profile.url.absoluteString)
                }
                if self.tailscaleSignInProfileIDs.contains(profile.id) ||
                    (profile.url.scheme == "wss" && profile.url.host?.hasSuffix(".ts.net") == true)
                {
                    Toggle(isOn: Binding(
                        get: { self.tailscaleSignInProfileIDs.contains(profile.id) },
                        set: { enabled in
                            self.isSavingSignInChoice = true
                            Task { await self.setTailscaleSignIn(profile, enabled: enabled) }
                        })) {
                            Text("Sign in with my Tailscale account")
                            Text("""
                            When this is on, chat and the Dashboard act as your Tailscale user, not the shared owner. \
                            No shared token is sent, so this Gateway can't be set as primary.
                            """)
                        }
                        .disabled(self.isRemoving || self.isSavingSignInChoice)
                }
            }
        }
    }

    private func refresh() async {
        self.isLoading = true
        defer { self.isLoading = false }
        do {
            self.profiles = try await MacGatewayProfileStore.shared.profiles()
            self.tailscaleSignInProfileIDs = try await MacGatewayProfileStore.shared.personalTailscaleProfileIDs()
        } catch {
            self.errorMessage = error.localizedDescription
        }
    }

    private func setTailscaleSignIn(_ profile: MacGatewayProfile, enabled: Bool) async {
        defer { self.isSavingSignInChoice = false }
        do {
            try await MacGatewayProfileStore.shared.setPersonalTailscaleAuthentication(
                profileID: profile.id, enabled: enabled)
            self.tailscaleSignInProfileIDs = try await MacGatewayProfileStore.shared.personalTailscaleProfileIDs()
        } catch {
            self.errorMessage = error.localizedDescription
        }
    }

    private func remove(_ profile: MacGatewayProfile) async {
        defer { self.isRemoving = false }
        do {
            let dashboards = DashboardManager.shared
            let removalID = try await MacGatewayProfileStore.shared.remove(profileID: profile.id)
            try await dashboards.finishGatewayRemoval(profileID: profile.id, removalID: removalID)
            await self.refresh()
        } catch {
            self.errorMessage = error.localizedDescription
        }
    }
}

@MainActor
struct GatewayProfileEditor: View {
    @Environment(\.dismiss) private var dismiss
    @State private var name: String
    @State private var url: String
    @State private var token = ""
    @State private var password = ""
    @State private var showSignIn = false
    @FocusState private var signInField: GatewayEndpointStore.Credential?
    @State private var isSaving = false
    @State private var errorMessage: String?
    @State private var connectionTask: Task<Void, Never>?
    @State private var signInProgress = GatewayBrowserSignInProgress()
    private let isReconnecting: Bool
    private let personalProfileIDs: Set<String>

    private static func entry(_ field: Binding<String>, clearing other: Binding<String>) -> Binding<String> {
        Binding(
            get: { field.wrappedValue },
            set: { value in
                field.wrappedValue = value
                if !value.isEmpty { other.wrappedValue = "" }
            })
    }

    private var savesForLater: Bool {
        guard self.isReconnecting, self.token.nonEmpty != nil || self.password.nonEmpty != nil,
              let url = try? GatewayBrowserSignInCoordinator.gatewayURL(from: self.url)
        else { return false }
        return self.personalProfileIDs.contains(MacGatewayProfileStore.profileID(url: url))
    }

    private var actionTitle: String {
        if self.savesForLater { return String(localized: "Save") }
        return self.isReconnecting ? String(localized: "Reconnect") : String(localized: "Connect")
    }

    let onSaved: (MacGatewayProfile) -> Void
    let onCancel: (() -> Void)?

    init(
        name: String = "",
        address: String = "",
        isReconnecting: Bool = false,
        personalProfileIDs: Set<String> = [],
        onCancel: (() -> Void)? = nil,
        onSaved: @escaping (MacGatewayProfile) -> Void)
    {
        _name = State(initialValue: name)
        _url = State(initialValue: address)
        self.isReconnecting = isReconnecting
        self.personalProfileIDs = personalProfileIDs
        self.onCancel = onCancel
        self.onSaved = onSaved
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            VStack(alignment: .leading, spacing: 5) {
                Text(self.isReconnecting ? String(localized: "Reconnect") : String(localized: "Add Gateway"))
                    .font(.title3.weight(.semibold))
                Text("Enter your Gateway address. Sign in through your browser when requested.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 14, verticalSpacing: 12) {
                GridRow {
                    Text("Name")
                    TextField("Studio", text: self.$name)
                        .textFieldStyle(.roundedBorder)
                }
                GridRow {
                    Text("Address")
                    TextField("gateway.example.com", text: self.$url)
                        .textFieldStyle(.roundedBorder)
                }
            }
            .gridColumnAlignment(.leading)
            .disabled(self.isSaving)

            DisclosureGroup("Token or password", isExpanded: self.$showSignIn) {
                Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 14, verticalSpacing: 12) {
                    GridRow {
                        Text("Token")
                        SecureField("Optional", text: Self.entry(self.$token, clearing: self.$password))
                            .textFieldStyle(.roundedBorder)
                            .focused(self.$signInField, equals: .token)
                    }
                    GridRow {
                        Text("Password")
                        SecureField("Optional", text: Self.entry(self.$password, clearing: self.$token))
                            .textFieldStyle(.roundedBorder)
                            .focused(self.$signInField, equals: .password)
                    }
                }
                .padding(.top, 8)
            }
            .disabled(self.isSaving)

            Text("Your sign-in is saved in Mac Keychain. Removing this Gateway signs you out of the app.")
                .font(.footnote)
                .foregroundStyle(.secondary)

            if self.isSaving {
                GatewayBrowserSignInProgressView(progress: self.signInProgress)
            }

            if let errorMessage {
                Text(errorMessage)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .fixedSize(horizontal: false, vertical: true)
            }

            Divider()

            HStack {
                Spacer()
                Button("Cancel", role: .cancel) {
                    self.connectionTask?.cancel()
                    self.onCancel?()
                    self.dismiss()
                }
                .keyboardShortcut(.cancelAction)
                Button(self.actionTitle) {
                    self.connectionTask = Task { await self.save() }
                }
                .keyboardShortcut(.defaultAction)
                .disabled(self.isSaving || self.url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(24)
        .frame(width: 540)
        .onDisappear { self.connectionTask?.cancel() }
    }

    private func save() async {
        self.isSaving = true
        self.errorMessage = nil
        defer { self.isSaving = false }
        do {
            let saveForLater = self.savesForLater
            let profile = try await GatewayBrowserSignInCoordinator.connect(
                name: self.name,
                address: self.url,
                token: self.token,
                password: self.password,
                progress: self.signInProgress,
                verifyConnection: !saveForLater)
            WebChatManager.shared.gatewayProfileDidSave(profileID: profile.id)
            self.onSaved(profile)
            if !saveForLater { AppNavigationActions.openGateway(.profile(profile.id)) }
            self.dismiss()
        } catch is CancellationError {
            return
        } catch {
            if case let MacGatewayProfileError.signInRequired(field, _) = error {
                self.showSignIn = true
                self.signInField = field
            }
            self.errorMessage = error.localizedDescription
        }
    }
}

#if DEBUG
struct GatewaySettings_Previews: PreviewProvider {
    static var previews: some View {
        GatewaySettings(profiles: [
            MacGatewayProfile(
                id: "studio",
                name: "Studio",
                url: URL(string: "wss://studio.example:443/")!),
            MacGatewayProfile(
                id: "production",
                name: "Production",
                url: URL(string: "wss://gateway.example:443/")!),
        ])
        .frame(width: ConnectionWindow.width, height: 400)
    }
}
#endif
