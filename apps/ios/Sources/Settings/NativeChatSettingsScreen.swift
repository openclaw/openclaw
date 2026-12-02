import OpenClawChatUI
import OpenClawKit
import SwiftUI

struct NativeChatSettingsScreen: View {
    @Environment(NodeAppModel.self) private var appModel
    @AppStorage(ChatPreferences.showAssistantTraceKey) private var showsAssistantTrace = true
    @AppStorage(ChatPreferences.showsReasoningKey) private var showsReasoning: Bool?
    @AppStorage(ChatPreferences.showsToolCallsKey) private var showsToolCalls: Bool?
    @AppStorage(ChatPreferences.keepsCommentaryKey) private var keepsCommentary = true
    @AppStorage(ChatPreferences.wrapCodeLinesKey) private var wrapsCodeLines = false
    @AppStorage(ChatPreferences.followUpModeKey) private var followUpMode = ""
    @AppStorage(OpenClawChatTaskProgress.showKey) private var showsTaskProgress = true
    @AppStorage(ChatEndPullShortcut.storageKey) private var endPullShortcut = ChatEndPullShortcut.sessions.rawValue
    @AppStorage(ChatEndPullShortcut.enabledKey) private var endPullEnabled = false
    @State private var savedConnectionCount = 0

    @State private var snapshot: VerbositySnapshot?
    @State private var verbosity = "off"
    @State private var isWorking = false
    @State private var status: String?

    private struct VerbositySnapshot {
        let route: GatewayNodeSessionRoute
        let authority: UInt64
        let hash: String
        let value: String
    }

    private struct ConfigResponse: Decodable {
        struct Config: Decodable {
            struct Agents: Decodable {
                struct Defaults: Decodable {
                    let verboseDefault: String?
                }

                let defaults: Defaults?
            }

            let agents: Agents?
            let ui: UI?
        }

        /// The desktop's synced View switches (web server-prefs-state.ts:106-108).
        struct UI: Decodable {
            struct Prefs: Decodable {
                let chatShowThinking: Bool?
                let chatShowToolCalls: Bool?
                let chatPersistCommentary: Bool?
            }

            let prefs: Prefs?
        }

        let hash: String?
        let config: Config
    }

    private struct ConfigPatch: Encodable {
        let raw: String
        let baseHash: String
    }

    var body: some View {
        Form {
            self.endPullSection

            Section {
                Toggle(isOn: self.binding(ChatPreferences.showsReasoningKey)) {
                    Text("Reasoning")
                        .font(SettingsType.label)
                }
                .tint(OpenClawBrand.switchOn)
                .accessibilityIdentifier("chat-show-reasoning-toggle")
                Toggle(isOn: self.binding(ChatPreferences.showsToolCallsKey)) {
                    Text("Tool calls")
                        .font(SettingsType.label)
                }
                .tint(OpenClawBrand.switchOn)
                .accessibilityIdentifier("chat-show-tool-calls-toggle")
                Toggle(isOn: self.binding(ChatPreferences.keepsCommentaryKey)) {
                    Text("Keep commentary")
                        .font(SettingsType.label)
                }
                .tint(OpenClawBrand.switchOn)
                .accessibilityIdentifier("chat-keep-commentary-toggle")
                Toggle(isOn: self.$wrapsCodeLines) {
                    Text("Wrap code lines")
                        .font(SettingsType.label)
                }
                .tint(OpenClawBrand.switchOn)
                .accessibilityIdentifier("chat-wrap-code-lines")
                Toggle(isOn: self.$showsTaskProgress) {
                    Text("Task progress")
                        .font(SettingsType.label)
                }
                .tint(OpenClawBrand.switchOn)
                .accessibilityIdentifier("chat-show-task-progress")
            } header: {
                SettingsSectionTitle("Display")
            }

            Section {
                Picker(selection: self.$followUpMode) {
                    Text("Automatic").font(OpenClawType.body).tag("")
                    Text("Wait for reply").font(OpenClawType.body).tag("followup")
                    Text("Send now").font(OpenClawType.body).tag("steer")
                } label: {
                    Text("Follow-ups").font(SettingsType.label)
                }
                .settingsMenuPicker()
                .accessibilityIdentifier("chat-follow-up-mode")
            } header: {
                SettingsSectionTitle("Messages")
            }

            Section {
                if self.snapshot != nil {
                    Picker(selection: self.$verbosity) {
                        Text("Off").font(OpenClawType.body).tag("off")
                        Text("On").font(OpenClawType.body).tag("on")
                        Text("Full").font(OpenClawType.body).tag("full")
                    } label: {
                        Text("Verbosity").font(SettingsType.label)
                    }
                    .settingsMenuPicker()
                    .disabled(self.isWorking || !self.appModel.hasOperatorAdminScope)
                } else {
                    LabeledContent {
                        if self.isWorking {
                            ProgressView()
                        } else {
                            SettingsValueText("Unavailable")
                        }
                    } label: {
                        Text("Verbosity").font(SettingsType.label)
                    }
                }

                if self.appModel.isOperatorGatewayConnected, self.appModel.hasOperatorAdminScope {
                    Button {
                        Task { await self.saveVerbosity() }
                    } label: {
                        Text("Save").font(SettingsType.label)
                    }
                    .disabled(self.snapshot == nil || self.isWorking || self.snapshot?.value == self.verbosity)

                    if self.snapshot == nil, !self.isWorking {
                        Button {
                            Task { await self.loadVerbosity() }
                        } label: {
                            Text("Try again").font(SettingsType.label)
                        }
                    }
                }
            } header: {
                SettingsSectionTitle("OpenClaw")
            } footer: {
                if let status {
                    SettingsFootnote(verbatim: status)
                }
            }
        }
        .navigationTitle("Chat")
        .onAppear { self.refreshSavedConnectionCount() }
        .onReceive(NotificationCenter.default.publisher(for: GatewaySettingsStore.gatewayRegistryDidChange)
            .receive(on: DispatchQueue.main)) { _ in self.refreshSavedConnectionCount() }
        .task(id: self.appModel.operatorAuthorityGeneration) {
            await self.loadVerbosity()
        }
    }

    /// The preview leads the screen. While the shortcut is off it moves through every destination;
    /// once it is on, it shows the chosen one.
    private var endPullSection: some View {
        Section {
            ChatEndPullPreview(
                destinations: self.endPullEnabled ? [self.endPullShortcutBinding.wrappedValue] : self.endPullChoices,
                avatar: self.appModel.agentAvatarImage(for: self.appModel.chatAgentId),
                userAccent: ColorHexSupport.color(fromHex: self.appModel.gatewayAccentColorHex) ?? OpenClawBrand.accent)
                .settingsFeaturePreviewRow()
                .accessibilityIdentifier("chat-end-pull-preview")
            Toggle(isOn: self.$endPullEnabled.animation()) {
                Text("Swipe up shortcut").font(SettingsType.label)
            }
            .tint(OpenClawBrand.switchOn)
            .accessibilityIdentifier("chat-end-pull-enabled")
            if self.endPullEnabled {
                Picker(selection: self.endPullShortcutBinding) {
                    ForEach(self.endPullChoices) { shortcut in
                        Text(verbatim: shortcut.title).font(OpenClawType.body).tag(shortcut)
                    }
                } label: {
                    Text("Opens").font(SettingsType.label)
                }
                .settingsMenuPicker()
                .accessibilityIdentifier("chat-end-pull-shortcut")
            }
        } footer: {
            SettingsFootnote("In a chat, swipe up past the last message and let go when the ring is full.")
        }
    }

    /// Switching shows up only with a second agent or a second saved connection.
    private var endPullChoices: [ChatEndPullShortcut] {
        ChatEndPullShortcut.choices(
            agentCount: self.appModel.displayAgents.count,
            connectionCount: self.savedConnectionCount)
    }

    /// A saved choice that no longer applies reads as Sessions, which is also what the gesture does.
    private var endPullShortcutBinding: Binding<ChatEndPullShortcut> {
        Binding {
            ChatEndPullShortcut.resolved(
                stored: self.endPullShortcut,
                agentCount: self.appModel.displayAgents.count,
                connectionCount: self.savedConnectionCount)
        } set: { self.endPullShortcut = $0.rawValue }
    }

    private func refreshSavedConnectionCount() {
        self.savedConnectionCount = self.appModel.loadDisplayedGatewayRegistry().entries.count
    }

    private func loadVerbosity() async {
        self.snapshot = nil
        self.status = nil
        guard self.appModel.isOperatorGatewayConnected else {
            self.status = "Connect to OpenClaw to change verbosity."
            return
        }
        guard self.appModel.hasOperatorAdminScope else {
            self.status = "Admin access is needed to change verbosity."
            return
        }
        let authority = self.appModel.operatorAuthorityGeneration
        let gateway = self.appModel.operatorSession
        self.isWorking = true
        defer { self.isWorking = false }
        do {
            guard let route = await gateway.currentRoute() else { throw CancellationError() }
            let data = try await gateway.request(
                method: "config.get", paramsJSON: "{}", ifCurrentRoute: route)
            try Task.checkCancellation()
            guard authority == self.appModel.operatorAuthorityGeneration,
                  self.appModel.hasOperatorAdminScope
            else { return }
            let config = try JSONDecoder().decode(ConfigResponse.self, from: data)
            guard let hash = config.hash, !hash.isEmpty else {
                self.status = "Couldn’t read the current verbosity setting. Try again."
                return
            }
            // The desktop's switches win where OpenClaw has them, so both read the same.
            if let prefs = config.config.ui?.prefs {
                if let value = prefs.chatShowThinking { self.showsReasoning = value }
                if let value = prefs.chatShowToolCalls { self.showsToolCalls = value }
                if let value = prefs.chatPersistCommentary { self.keepsCommentary = value }
            }
            let value = config.config.agents?.defaults?.verboseDefault ?? "off"
            guard ["off", "on", "full"].contains(value) else {
                self.status = "OpenClaw uses an unsupported verbosity setting."
                return
            }
            self.snapshot = VerbositySnapshot(route: route, authority: authority, hash: hash, value: value)
            self.verbosity = value
        } catch is CancellationError {
            return
        } catch {
            guard authority == self.appModel.operatorAuthorityGeneration else { return }
            self.status = "Couldn’t load verbosity. \(error.localizedDescription)"
        }
    }

    private func binding(_ key: String) -> Binding<Bool> {
        Binding {
            switch key {
            case ChatPreferences.showsReasoningKey: self.showsReasoning ?? self.showsAssistantTrace
            case ChatPreferences.showsToolCallsKey: self.showsToolCalls ?? self.showsAssistantTrace
            default: self.keepsCommentary
            }
        } set: { value in
            switch key {
            case ChatPreferences.showsReasoningKey: self.showsReasoning = value
            case ChatPreferences.showsToolCallsKey: self.showsToolCalls = value
            default: self.keepsCommentary = value
            }
            Task { await self.syncDisplayPref(key, value) }
        }
    }

    /// The phone's switch takes effect at once; OpenClaw keeps the same value for the desktop when this
    /// connection may change its settings. Without that access the phone keeps its own.
    private func syncDisplayPref(_ key: String, _ value: Bool) async {
        guard let pref = ChatPreferences.syncedPrefKeys[key], let snapshot,
              appModel.hasOperatorAdminScope, appModel.isOperatorGatewayConnected,
              snapshot.authority == self.appModel.operatorAuthorityGeneration
        else { return }
        do {
            let rawData = try JSONSerialization.data(withJSONObject: ["ui": ["prefs": [pref: value]]])
            guard let raw = String(bytes: rawData, encoding: .utf8),
                  let params = try String(
                      bytes: JSONEncoder().encode(ConfigPatch(raw: raw, baseHash: snapshot.hash)),
                      encoding: .utf8)
            else { throw CocoaError(.fileWriteInapplicableStringEncoding) }
            _ = try await self.appModel.operatorSession.request(
                method: "config.patch", paramsJSON: params, ifCurrentRoute: snapshot.route)
            guard snapshot.authority == self.appModel.operatorAuthorityGeneration else { return }
            await self.loadVerbosity()
        } catch {
            // The switch already took effect on the phone; the desktop keeps its own value until a later save.
            return
        }
    }

    private func saveVerbosity() async {
        guard let snapshot, !self.isWorking,
              appModel.hasOperatorAdminScope,
              appModel.isOperatorGatewayConnected,
              snapshot.authority == self.appModel.operatorAuthorityGeneration
        else { return }
        let value = self.verbosity
        let gateway = self.appModel.operatorSession
        self.isWorking = true
        self.status = nil
        defer { self.isWorking = false }
        do {
            let rawData = try JSONSerialization.data(withJSONObject: [
                "agents": ["defaults": ["verboseDefault": value]],
            ])
            guard let raw = String(bytes: rawData, encoding: .utf8),
                  let params = try String(
                      bytes: JSONEncoder().encode(ConfigPatch(raw: raw, baseHash: snapshot.hash)),
                      encoding: .utf8)
            else { throw CocoaError(.fileWriteInapplicableStringEncoding) }
            _ = try await gateway.request(
                method: "config.patch", paramsJSON: params, ifCurrentRoute: snapshot.route)
            guard snapshot.authority == self.appModel.operatorAuthorityGeneration else { return }
            await self.loadVerbosity()
            if self.snapshot?.value == value {
                self.status = "Saved."
            }
        } catch {
            guard snapshot.authority == self.appModel.operatorAuthorityGeneration else { return }
            self.snapshot = nil
            self.status = "Couldn’t save verbosity. Try again. \(error.localizedDescription)"
        }
    }
}
