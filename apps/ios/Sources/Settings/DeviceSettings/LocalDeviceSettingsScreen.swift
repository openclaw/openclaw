import OpenClawKit
import SwiftUI
import UIKit
import UserNotifications

/// A local projection of the same device owner used by the Dashboard, never a Gateway editor.
struct LocalDeviceSettingsScreen: View {
    enum Layout {
        case device
        case voiceAndTalk
        case permissions
    }

    var layout: Layout = .device
    @Environment(NodeAppModel.self) private var appModel
    @Environment(AppAppearanceModel.self) private var appearanceModel
    @Environment(GatewayConnectionController.self) private var gatewayController
    @Environment(\.scenePhase) private var scenePhase
    @State private var previousCustomAccent: String?
    @State private var notificationStatus: UNAuthorizationStatus?
    @State private var locationServicesEnabled: Bool?
    @State private var eventKitStatus: IOSDeviceSettingsPermissions.EventKitStatus?
    @State private var refreshID = UUID()
    @State private var isVisible = false
    @State private var actionTask: Task<Void, Never>?
    @State private var errorText: String?
    @State private var consent = IOSDeviceSettingsConsentPresenter()
    @State private var consentAnchor = UIView(frame: .zero)
    @State private var permissions = IOSDeviceSettingsPermissions()
    /// Empty is Automatic. Talk reads it each time it starts listening (TalkSpeechLocale).
    @AppStorage(TalkSpeechLocale.phoneSelectionKey) private var talkLanguage = ""

    private var snapshot: DeviceSettingsSnapshot {
        IOSDeviceSettingsSnapshotProducer(appModel: self.appModel, appearanceModel: self.appearanceModel)
            .snapshot(
                notificationStatus: self.notificationStatus,
                locationServicesEnabled: self.locationServicesEnabled,
                eventKitStatus: self.eventKitStatus)
    }

    var body: some View {
        let snapshot = self.snapshot
        List {
            switch self.layout {
            case .device:
                self.appearanceSection(snapshot)
                self.deviceSection(snapshot)
                self.voiceSection(snapshot)
                self.statusChimesSection(snapshot.voice)
                self.permissionsSection(snapshot)
            case .voiceAndTalk:
                self.voiceSection(snapshot)
                self.statusChimesSection(snapshot.voice)
                Section {
                    // Read-only: the phrase Siri answers to. A bare label read as a dead action row.
                    SettingsDescriptionRow(
                        "Live voice",
                        description: "Say “Start live voice with OpenClaw” to Siri.") {}
                } header: {
                    SettingsSectionTitle("Siri")
                }
            case .permissions:
                Section {
                    self.toggle(
                        "Allow camera requests",
                        key: .cameraEnabled,
                        value: snapshot.capabilities?.cameraEnabled)
                    if snapshot.capabilities?.healthSummaryAvailable == true {
                        self.toggle(
                            "Health summaries",
                            key: .healthSummaryEnabled,
                            value: snapshot.capabilities?.healthSummaryEnabled)
                    }
                } header: {
                    SettingsSectionTitle("Agent access")
                }
                self.permissionsSection(snapshot)
            }
            if let errorText {
                Section {
                    EmptyView()
                } footer: {
                    SettingsFootnote(verbatim: errorText)
                        .accessibilityIdentifier("LocalDeviceSettings.Error")
                }
            }
        }
        .listStyle(.insetGrouped)
        .accessibilityIdentifier("LocalDeviceSettings")
        .background(LocalDeviceSettingsConsentAnchor(view: self.consentAnchor))
        .disabled(self.actionTask != nil)
        .onAppear { self.isVisible = true }
        .onDisappear {
            self.isVisible = false
            self.actionTask?.cancel()
            self.consent.cancel()
        }
        .onChange(of: self.scenePhase) { _, phase in
            if phase == .active { self.refreshID = UUID() }
        }
        .onReceive(NotificationCenter.default.publisher(for: UserDefaults.didChangeNotification)) { _ in
            self.refreshID = UUID()
        }
        .task(id: self.refreshID) { await self.refreshPermissions() }
    }

    private static let accentPresets = [
        "#ffc233", "#ff5c5c", "#ff7f6b", "#f2b84b", "#5ccfa5",
        "#3cb8b0", "#5a9bef", "#9b7aef", "#e96cb7",
    ]

    private var customAccent: String? {
        guard let selected = self.appearanceModel.accentPreference,
              selected != "theme", !Self.accentPresets.contains(selected) else { return nil }
        return selected
    }

    private var accentSwatches: [String] {
        guard let custom = self.customAccent ?? self.previousCustomAccent else { return Self.accentPresets }
        return Self.accentPresets + [custom]
    }

    private func appearanceSection(_ snapshot: DeviceSettingsSnapshot) -> some View {
        Section {
            Picker(selection: Binding(
                get: { self.appearanceModel.family },
                set: {
                    self.appearanceModel.selectFamily($0)
                    Task { await self.appModel.syncAppearancePreferences() }
                })) {
                    ForEach(AppThemeFamily.allCases) { family in
                        Text(verbatim: family.displayName).font(OpenClawType.body).tag(family)
                    }
                } label: {
                    Text("Theme").font(SettingsType.label)
                }
                .settingsMenuPicker()
                    .accessibilityIdentifier("LocalDeviceSettings.Theme")
            Picker(selection: Binding(
                get: { snapshot.app?.appearance?.rawValue ?? "system" },
                set: { self.perform(.set(.appearance, .string($0))) }))
            {
                Text("System").font(OpenClawType.body).tag("system")
                Text("Light").font(OpenClawType.body).tag("light")
                Text("Dark").font(OpenClawType.body).tag("dark")
            } label: {
                Text("Appearance").font(SettingsType.label)
            }
            .settingsMenuPicker()
            .accessibilityIdentifier("LocalDeviceSettings.Appearance")
            Picker(selection: Binding(
                get: { self.appearanceModel.accentPreference ?? "" },
                set: {
                    // Keep the synced swatch available while trying presets on this screen.
                    if let customAccent { self.previousCustomAccent = customAccent }
                    self.appearanceModel.selectAccent($0.isEmpty ? nil : $0)
                    Task { await self.appModel.syncAppearancePreferences() }
                })) {
                    Text("Default").font(SettingsType.label).tag("")
                    Text("Theme").font(SettingsType.label).tag("theme")
                    ForEach(self.accentSwatches, id: \.self) { hex in
                        Label {
                            Text(verbatim: hex).font(SettingsType.label)
                        } icon: {
                            // Menu pickers bridge symbols to UIKit; bake in the swatch color
                            // so template rendering cannot replace every option with one tint.
                            Image(uiImage: (UIImage(systemName: "circle.fill") ?? UIImage())
                                .withTintColor(
                                    UIColor(ColorHexSupport.color(fromHex: hex) ?? OpenClawBrand.accent),
                                    renderingMode: .alwaysOriginal))
                                .renderingMode(.original)
                        }.tag(hex)
                    }
                } label: {
                    Text("Accent color").font(SettingsType.label)
                }
                .settingsMenuPicker()
                    .accessibilityValue(
                        Text(verbatim: self.appearanceModel.accentPreference ?? ""),
                        isEnabled: self.appearanceModel.accentPreference?.hasPrefix("#") == true)
                    .accessibilityIdentifier("LocalDeviceSettings.Accent")
        } footer: {
            SettingsFootnote(
                """
                Appearance syncs with your Gateway profile when writable. Offline changes stay on this device \
                until that profile reconnects.
                """)
        }
    }

    private func deviceSection(_ snapshot: DeviceSettingsSnapshot) -> some View {
        Section {
            self.toggle("Notifications", key: .notificationsEnabled, value: snapshot.app?.notificationsEnabled)
            self.toggle("Camera access", key: .cameraEnabled, value: snapshot.capabilities?.cameraEnabled)
            self.toggle("Keep screen awake", key: .keepAwakeEnabled, value: snapshot.capabilities?.keepAwakeEnabled)
            if snapshot.capabilities?.healthSummaryAvailable == true {
                self.toggle(
                    "Health summaries",
                    key: .healthSummaryEnabled,
                    value: snapshot.capabilities?.healthSummaryEnabled)
            }
        } header: {
            SettingsSectionTitle("Device")
        }
    }

    /// Without voice support (the Simulator) a voice switch can't be turned on, but one that is
    /// already on (Talk from the composer, a restored preference) can always be turned off.
    private func voiceSection(_ snapshot: DeviceSettingsSnapshot) -> some View {
        let onlyOff = !snapshot.voice.supported
        return Section {
            self.toggle("Voice Wake", key: .wakeEnabled, value: snapshot.voice.wakeEnabled, onlyOff: onlyOff)
            self.toggle("Talk", key: .talkEnabled, value: snapshot.voice.talkEnabled, onlyOff: onlyOff)
            self.toggle(
                "Show Talk control",
                key: .talkButtonEnabled,
                value: snapshot.voice.talkButtonEnabled,
                onlyOff: onlyOff)
            self.toggle(
                "Background listening",
                key: .talkBackgroundEnabled,
                value: snapshot.voice.talkBackgroundEnabled,
                onlyOff: onlyOff)
            self.toggle(
                "Speakerphone",
                key: .speakerphoneEnabled,
                value: snapshot.voice.speakerphoneEnabled,
                onlyOff: onlyOff)
            self.talkLanguagePicker
        } header: {
            SettingsSectionTitle("Voice")
        } footer: {
            Text(
                """
                Voice needs a supported device and microphone access. \
                Change the provider and voice in OpenClaw.
                """)
                .font(SettingsType.footnote)
        }
    }

    private func statusChimesSection(_ voice: DeviceSettingsSnapshot.Voice) -> some View {
        let canReply = voice.talkReplyChimeAvailable == true
        return Section {
            self.toggle("Listening", key: .talkStartChimeEnabled, value: voice.talkStartChimeEnabled)
            self.toggle("Call end", key: .talkEndChimeEnabled, value: voice.talkEndChimeEnabled)
            self.toggle(
                "Ready for reply",
                key: .talkReplyChimeEnabled,
                value: canReply && voice.talkReplyChimeEnabled == true)
                .disabled(!canReply)
        } header: {
            SettingsSectionTitle("Status chimes")
        } footer: {
            if !canReply {
                SettingsFootnote("Live is always listening")
            }
        }
        .disabled(!voice.supported)
    }

    /// The language Talk listens in: Automatic, the phone's own languages, then every other one the
    /// recognizer supports, each named in its own language.
    private var talkLanguagePicker: some View {
        let choices = TalkSpeechLocale.choices()
        return Picker(selection: self.$talkLanguage) {
            Text("Automatic").font(OpenClawType.body).tag("")
            Section {
                ForEach(choices.phone) { choice in
                    Text(verbatim: choice.name).font(OpenClawType.body).tag(choice.id)
                }
            }
            Section {
                ForEach(choices.others) { choice in
                    Text(verbatim: choice.name).font(OpenClawType.body).tag(choice.id)
                }
            }
        } label: {
            Text("Language").font(SettingsType.label)
        }
        .pickerStyle(.navigationLink)
        .accessibilityIdentifier("LocalDeviceSettings.talkLanguage")
    }

    /// Each permission is a short row with its iOS state as the value. A permission iOS has not
    /// asked for is a row that asks; a limited or denied one opens the app's page in iOS Settings,
    /// the only place it can change (asking again shows nothing).
    @ViewBuilder
    private func permissionsSection(_ snapshot: DeviceSettingsSnapshot) -> some View {
        Section {
            Picker(selection: Binding(
                get: { snapshot.permissions.location.mode.rawValue },
                set: { self.perform(.set(.locationMode, .string($0))) }))
            {
                Text("Off").font(OpenClawType.body).tag("off")
                Text("While using").font(OpenClawType.body).tag("whileUsing")
                Text("Always").font(OpenClawType.body).tag("always")
            } label: {
                Text("Location access").font(SettingsType.label)
            }
            .settingsMenuPicker()
            // iOS reports full accuracy before Location is ever granted; show it only once it is.
            if snapshot.permissions.entries.contains(where: { $0.id == .location && $0.status == .granted }) {
                SettingsDetailRow(
                    "Precise Location",
                    value: .verbatim(snapshot.permissions.location
                        .precise ? String(localized: "On") : String(localized: "Off")))
            }
            ForEach(snapshot.permissions.entries.filter {
                self.layout == .device || $0.id != .notifications
            }, id: \.id) { entry in
                if [.notDetermined, .limited, .denied].contains(entry.status) {
                    let asks = entry.status == .notDetermined
                    SettingsStateRow(
                        label: .verbatim(Self.permissionTitle(entry.id)),
                        value: .verbatim(Self.statusTitle(entry.status)),
                        opensSystemSettings: !asks)
                    {
                        self.perform(asks ? .requestPermission(entry.id) : .openSystemSettings(entry.id))
                    }
                } else {
                    SettingsDetailRow(
                        .verbatim(Self.permissionTitle(entry.id)),
                        value: .verbatim(Self.statusTitle(entry.status)))
                }
            }
        } header: {
            SettingsSectionTitle("iOS permissions")
        } footer: {
            SettingsFootnote(
                "iOS controls permission grants and Precise Location. Change denied permissions in iOS Settings.")
        }
        Section {
            Button {
                self.perform(.openSystemSettings(.location))
            } label: {
                Text("Open iOS Settings").font(SettingsType.label)
            }
        }
    }

    private func toggle(
        _ title: LocalizedStringKey,
        key: DeviceSettingKey,
        value: Bool?,
        onlyOff: Bool = false) -> some View
    {
        Toggle(isOn: Binding(
            get: { value ?? false },
            set: { self.perform(.set(key, .boolean($0))) }))
        {
            Text(title).font(SettingsType.label)
        }
        .tint(OpenClawBrand.switchOn)
        .disabled(onlyOff && value != true)
        .accessibilityIdentifier("LocalDeviceSettings." + key.rawValue)
    }

    private func perform(_ request: DeviceSettingsRequest) {
        guard self.actionTask == nil, self.isVisible, self.scenePhase == .active else { return }
        self.errorText = nil
        self.actionTask = Task { @MainActor in
            defer { self.actionTask = nil }
            let isCurrent: @MainActor @Sendable () -> Bool = {
                self.isVisible && self.scenePhase == .active
            }
            let confirm: @MainActor (IOSDeviceSettingsConsent) async -> Bool = {
                await self.consent.confirm($0, from: self.consentAnchor)
            }
            do {
                let registrationChanged: Bool
                switch request {
                case let .set(key, value):
                    let result = try await IOSDeviceSettingsActions.set(
                        key,
                        value: value,
                        appModel: self.appModel,
                        appearanceModel: self.appearanceModel,
                        confirm: confirm,
                        isCurrent: isCurrent)
                    registrationChanged = result.registrationChanged
                case let .requestPermission(permission):
                    let changed = try await IOSDeviceSettingsActions.requestPermission(
                        permission,
                        appModel: self.appModel,
                        permissions: self.permissions,
                        confirm: confirm,
                        isCurrent: isCurrent)
                    registrationChanged = changed.registrationChanged && !Task.isCancelled && isCurrent()
                case .openSystemSettings:
                    guard let url = URL(string: UIApplication.openSettingsURLString) else { return }
                    await UIApplication.shared.open(url)
                    registrationChanged = false
                default: return
                }
                // A committed local capability must update registration even if navigation has since changed.
                if registrationChanged {
                    self.gatewayController.refreshActiveGatewayRegistrationFromSettings()
                }
                self.refreshID = UUID()
            } catch is CancellationError {
                // Leaving the native screen retires unfinished permission work.
            } catch {
                self.errorText = String(localized: "Couldn’t update device settings. Try again.")
            }
        }
    }

    private func refreshPermissions() async {
        guard self.layout != .voiceAndTalk else { return }
        let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        let servicesEnabled = await LocationService.servicesEnabled()
        let eventKitStatus = await IOSDeviceSettingsPermissions.eventKitStatus()
        guard !Task.isCancelled else { return }
        self.notificationStatus = status
        self.locationServicesEnabled = servicesEnabled
        self.eventKitStatus = eventKitStatus
    }

    private static func permissionTitle(_ permission: DeviceSettingsPermission) -> String {
        switch permission {
        case .notifications: String(localized: "Notifications")
        case .camera: String(localized: "Camera")
        case .microphone: String(localized: "Microphone")
        case .speechRecognition: String(localized: "Speech Recognition")
        case .location: String(localized: "Location")
        case .contacts: String(localized: "Contacts")
        case .calendars: String(localized: "Calendars")
        case .reminders: String(localized: "Reminders")
        case .photos: String(localized: "Photos")
        case .accessibility: String(localized: "Accessibility")
        case .screenRecording: String(localized: "Screen Recording")
        case .eventPosting: String(localized: "Event Posting")
        }
    }

    private static func statusTitle(_ status: DeviceSettingsPermissionStatus) -> String {
        switch status {
        case .granted: String(localized: "On")
        case .denied: String(localized: "Off")
        case .notDetermined: String(localized: "Not requested")
        case .unavailable: String(localized: "Unavailable")
        case .limited: String(localized: "Limited")
        }
    }
}

private struct LocalDeviceSettingsConsentAnchor: UIViewRepresentable {
    let view: UIView

    func makeUIView(context: Context) -> UIView {
        self.view
    }

    func updateUIView(_ uiView: UIView, context: Context) {}
}
