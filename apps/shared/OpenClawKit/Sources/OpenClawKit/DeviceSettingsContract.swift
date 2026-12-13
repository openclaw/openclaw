import CoreFoundation
import Foundation

public enum DeviceSettingValue: Equatable, Sendable {
    case boolean(Bool)
    case string(String)
    case strings([String])
    case null
}

public enum DeviceSettingKey: String, CaseIterable, Sendable {
    case appearance = "app.appearance"
    case notificationsEnabled = "app.notificationsEnabled"
    case showDockIcon = "app.showDockIcon"
    case nativeExperienceEnabled = "app.nativeExperienceEnabled"
    case keepFullScreenOnEscape = "app.keepFullScreenOnEscape"
    case iconStyle = "app.iconStyle"
    case iconAnimationsEnabled = "app.iconAnimationsEnabled"
    case launchAtLogin = "app.launchAtLogin"
    case keepGatewayRunning = "app.keepGatewayRunning"
    case quickChatEnabled = "app.quickChatEnabled"
    case debugPaneEnabled = "app.debugPaneEnabled"
    case keepAwakeEnabled = "capabilities.keepAwakeEnabled"
    case healthSummaryEnabled = "capabilities.healthSummaryEnabled"
    case canvasEnabled = "capabilities.canvasEnabled"
    case cameraEnabled = "capabilities.cameraEnabled"
    case desktopSharingEnabled = "capabilities.desktopSharingEnabled"
    case computerControlEnabled = "capabilities.computerControlEnabled"
    case computerControlProvider = "capabilities.computerControlProvider"
    case peekabooBridgeEnabled = "capabilities.peekabooBridgeEnabled"
    case activeComputerPresenceEnabled = "capabilities.activeComputerPresenceEnabled"
    case unattendedDesktopEnabled = "capabilities.unattendedDesktopEnabled"
    case cookieSyncEnabled = "browser.cookieSync.enabled"
    case cookieSyncDomains = "browser.cookieSync.domains"
    case cookieSyncTargetProfile = "browser.cookieSync.targetProfile"
    case locationMode = "permissions.location.mode"
    case locationPrecise = "permissions.location.precise"
    case talkEnabled = "voice.talkEnabled"
    case talkButtonEnabled = "voice.talkButtonEnabled"
    case talkBackgroundEnabled = "voice.talkBackgroundEnabled"
    case speakerphoneEnabled = "voice.speakerphoneEnabled"
    case wakeEnabled = "voice.wakeEnabled"
    case wakeTriggersTalkMode = "voice.wakeTriggersTalkMode"
    case pushToTalkEnabled = "voice.pushToTalkEnabled"
    case talkStartChimeEnabled = "voice.talkStartChimeEnabled"
    case talkEndChimeEnabled = "voice.talkEndChimeEnabled"
    case talkReplyChimeEnabled = "voice.talkReplyChimeEnabled"
    case talkPhaseSoundsEnabled = "voice.talkPhaseSoundsEnabled"
    case talkShiftToStopEnabled = "voice.talkShiftToStopEnabled"
    case realtimeRelayEnabled = "voice.realtimeRelayEnabled"
    case triggerChime = "voice.triggerChime"
    case sendChime = "voice.sendChime"
    case microphone = "voice.microphone"
    case localePrimary = "voice.locale.primary"
    case localeAdditional = "voice.locale.additional"
    case automaticUpdates = "updates.automatic"

    public func value(from raw: Any) -> DeviceSettingValue? {
        switch self {
        case .cookieSyncDomains, .localeAdditional:
            guard let values = raw as? [String] else { return nil }
            return .strings(values)
        case .microphone where raw is NSNull:
            return .null
        case .cookieSyncTargetProfile, .localePrimary, .microphone,
             .computerControlProvider, .locationMode, .iconStyle, .appearance:
            guard let value = raw as? String else { return nil }
            if self == .computerControlProvider, !["peekaboo", "cua"].contains(value) { return nil }
            if self == .locationMode, DeviceSettingsLocationMode(rawValue: value) == nil { return nil }
            if self == .iconStyle,
               !["paper", "heritage", "clawmark", "origami", "pincer", "openC"].contains(value) { return nil }
            if self == .appearance, DeviceSettingsAppearance(rawValue: value) == nil { return nil }
            return .string(value)
        default:
            // WKWebView bridges both numbers and booleans as NSNumber. A numeric 0/1 is not a toggle.
            guard let number = raw as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
            return .boolean(number.boolValue)
        }
    }
}

public enum DeviceSettingsPanel: String, CaseIterable, Sendable {
    case quickChatShortcut = "quick-chat-shortcut"
    case microphoneTest = "microphone-test"
    case browserImport = "browser-import"
    case aiSetup = "ai-setup"
    case connection, gateways, debug, diagnostics, licenses, about, watch
}

public enum DeviceSettingsPermission: String, CaseIterable, Encodable, Sendable {
    case notifications, accessibility, screenRecording, microphone
    case camera, speechRecognition, location, eventPosting
    case contacts, calendars, reminders, photos
}

public enum DeviceSettingsPermissionStatus: String, Encodable, Sendable {
    case granted, denied, notDetermined, unavailable, limited
}

public enum DeviceSettingsAppearance: String, Encodable, Sendable {
    case system, light, dark
}

public typealias DeviceSettingsLocationMode = OpenClawLocationMode

extension OpenClawLocationMode {
    public init(_ mode: OpenClawLocationMode) {
        self = mode
    }

    public var nativeMode: OpenClawLocationMode {
        self
    }
}

public enum ChromeExtensionSetupAction: String, Codable, CaseIterable, Sendable {
    case inspect, install, verify
}

public struct NodePermissionRequest: Codable, Equatable, Sendable {
    public var nodeId: String
    public var nodeName: String?
    public var command: String
    public var capabilities: [String]
    public var state: OpenClawPermissionState
}

public enum DeviceSettingsRequest: Equatable, Sendable {
    case status
    case set(DeviceSettingKey, DeviceSettingValue)
    case requestPermission(DeviceSettingsPermission)
    case resolvePermission(NodePermissionRequest)
    case openSystemSettings(DeviceSettingsPermission)
    case open(DeviceSettingsPanel)
    case checkForUpdates
    case chromeExtensionSetup(ChromeExtensionSetupAction)
    case chromeExtensionStatus
    /// Shipped contract-1 request; projects through the same canonical setup owner.
    case installChromeExtension

    public init?(body: Any) {
        guard let payload = body as? [String: Any], let type = payload["type"] as? String else { return nil }
        switch type {
        case "status": self = .status
        case "set":
            guard let rawKey = payload["key"] as? String, let key = DeviceSettingKey(rawValue: rawKey),
                  let rawValue = payload["value"], let value = key.value(from: rawValue)
            else { return nil }
            self = .set(key, value)
        case "resolve-permission":
            guard let request = payload["request"],
                  let data = try? JSONSerialization.data(withJSONObject: request),
                  let decoded = try? JSONDecoder().decode(NodePermissionRequest.self, from: data),
                  !decoded.nodeId.isEmpty, !decoded.capabilities.isEmpty
            else { return nil }
            self = .resolvePermission(decoded)
        case "request-permission", "open-system-settings":
            guard let rawID = payload["id"] as? String, let id = DeviceSettingsPermission(rawValue: rawID)
            else { return nil }
            self = type == "request-permission" ? .requestPermission(id) : .openSystemSettings(id)
        case "open":
            guard let rawPanel = payload["panel"] as? String, let panel = DeviceSettingsPanel(rawValue: rawPanel)
            else { return nil }
            self = .open(panel)
        case "check-for-updates": self = .checkForUpdates
        case "chrome-extension-status":
            guard payload.count == 1 else { return nil }
            self = .chromeExtensionStatus
        case "install-chrome-extension":
            guard payload.count == 1 else { return nil }
            self = .installChromeExtension
        case "chrome-extension-setup":
            guard payload.count == 2, let rawAction = payload["action"] as? String,
                  let action = ChromeExtensionSetupAction(rawValue: rawAction) else { return nil }
            self = .chromeExtensionSetup(action)
        default: return nil
        }
    }
}

public struct DeviceSettingsSnapshot: Encodable, Sendable {
    public let contract = 1
    public let device: Device
    public let app: App?
    public let capabilities: Capabilities?
    public let desktopAvailability: DesktopAvailability?
    public let browser: Browser?
    public let permissions: Permissions
    public let voice: Voice
    public let updates: Updates?

    public init(
        device: Device,
        app: App? = nil,
        capabilities: Capabilities? = nil,
        desktopAvailability: DesktopAvailability? = nil,
        browser: Browser? = nil,
        permissions: Permissions,
        voice: Voice,
        updates: Updates? = nil)
    {
        self.device = device
        self.app = app
        self.capabilities = capabilities
        self.desktopAvailability = desktopAvailability
        self.browser = browser
        self.permissions = permissions
        self.voice = voice
        self.updates = updates
    }

    public struct Device: Encodable, Sendable {
        public enum Platform: String, Encodable, Sendable { case macos, ios }
        public enum FormFactor: String, Encodable, Sendable { case phone, pad, desktop }

        public let platform: Platform
        public let formFactor: FormFactor?
        public let appVersion: String
        public let appBuild: String
        public let profileName: String?
        public let modelName: String?
        public let nodeId: String?

        public init(
            platform: Platform = .macos,
            formFactor: FormFactor? = nil,
            appVersion: String,
            appBuild: String,
            profileName: String? = nil,
            modelName: String? = nil,
            nodeId: String? = nil)
        {
            self.platform = platform
            self.formFactor = formFactor
            self.appVersion = appVersion
            self.appBuild = appBuild
            self.profileName = profileName
            self.modelName = modelName
            self.nodeId = nodeId
        }

        enum CodingKeys: CodingKey { case platform, formFactor, appVersion, appBuild, profileName, modelName, nodeId }

        public func encode(to encoder: Encoder) throws {
            var values = encoder.container(keyedBy: CodingKeys.self)
            try values.encode(self.platform, forKey: .platform)
            try values.encodeIfPresent(self.formFactor, forKey: .formFactor)
            try values.encode(self.appVersion, forKey: .appVersion)
            try values.encode(self.appBuild, forKey: .appBuild)
            // The wire contract requires this key even when no profile is active.
            try values.encode(self.profileName, forKey: .profileName)
            try values.encodeIfPresent(self.modelName, forKey: .modelName)
            try values.encodeIfPresent(self.nodeId, forKey: .nodeId)
        }
    }

    public struct Option: Identifiable, Encodable, Equatable, Sendable {
        public let id: String
        public let name: String

        public init(
            id: String,
            name: String)
        {
            self.id = id
            self.name = name
        }
    }

    public struct App: Encodable, Sendable {
        public let showDockIcon: Bool?
        public let nativeExperienceEnabled: Bool?
        public let keepFullScreenOnEscape: Bool?
        public let iconStyle: IconStyle?
        public let iconAnimationsEnabled: Bool?
        public let launchAtLogin: Bool?
        public let launchAtLoginAvailable: Bool?
        public let keepGatewayRunning: Bool?
        public let keepGatewayRunningAvailable: Bool?
        public let quickChatEnabled: Bool?
        // The shortcut can be absent on iOS or explicitly unset on Mac.
        public let quickChatShortcut: String??
        public let debugPaneEnabled: Bool?
        public let appearance: DeviceSettingsAppearance?
        public let notificationsEnabled: Bool?

        public init(
            showDockIcon: Bool? = nil,
            nativeExperienceEnabled: Bool? = nil,
            keepFullScreenOnEscape: Bool? = nil,
            iconStyle: IconStyle? = nil,
            iconAnimationsEnabled: Bool? = nil,
            launchAtLogin: Bool? = nil,
            launchAtLoginAvailable: Bool? = nil,
            keepGatewayRunning: Bool? = nil,
            keepGatewayRunningAvailable: Bool? = nil,
            quickChatEnabled: Bool? = nil,
            quickChatShortcut: String?? = nil,
            debugPaneEnabled: Bool? = nil,
            appearance: DeviceSettingsAppearance? = nil,
            notificationsEnabled: Bool? = nil)
        {
            self.showDockIcon = showDockIcon
            self.nativeExperienceEnabled = nativeExperienceEnabled
            self.keepFullScreenOnEscape = keepFullScreenOnEscape
            self.iconStyle = iconStyle
            self.iconAnimationsEnabled = iconAnimationsEnabled
            self.launchAtLogin = launchAtLogin
            self.launchAtLoginAvailable = launchAtLoginAvailable
            self.keepGatewayRunning = keepGatewayRunning
            self.keepGatewayRunningAvailable = keepGatewayRunningAvailable
            self.quickChatEnabled = quickChatEnabled
            self.quickChatShortcut = quickChatShortcut
            self.debugPaneEnabled = debugPaneEnabled
            self.appearance = appearance
            self.notificationsEnabled = notificationsEnabled
        }

        public struct IconStyle: Encodable, Sendable {
            public let selectedId: String
            public let available: [Option]

            public init(
                selectedId: String,
                available: [Option])
            {
                self.selectedId = selectedId
                self.available = available
            }
        }
    }

    public struct Capabilities: Encodable, Sendable {
        public let canvasEnabled: Bool?
        public let cameraEnabled: Bool?
        public let desktopSharingEnabled: Bool?
        public let computerControlEnabled: Bool?
        public let computerControlProvider: String?
        public let cuaDriverBundled: Bool?
        public let peekabooBridgeEnabled: Bool?
        public let activeComputerPresenceEnabled: Bool?
        public let unattendedDesktopEnabled: Bool?
        public let keepAwakeEnabled: Bool?
        public let healthSummaryAvailable: Bool?
        public let healthSummaryEnabled: Bool?
        public let aiSetupAvailable: Bool?

        public init(
            canvasEnabled: Bool? = nil,
            cameraEnabled: Bool? = nil,
            desktopSharingEnabled: Bool? = nil,
            computerControlEnabled: Bool? = nil,
            computerControlProvider: String? = nil,
            cuaDriverBundled: Bool? = nil,
            peekabooBridgeEnabled: Bool? = nil,
            activeComputerPresenceEnabled: Bool? = nil,
            unattendedDesktopEnabled: Bool? = nil,
            keepAwakeEnabled: Bool? = nil,
            healthSummaryAvailable: Bool? = nil,
            healthSummaryEnabled: Bool? = nil,
            aiSetupAvailable: Bool? = nil)
        {
            self.canvasEnabled = canvasEnabled
            self.cameraEnabled = cameraEnabled
            self.desktopSharingEnabled = desktopSharingEnabled
            self.computerControlEnabled = computerControlEnabled
            self.computerControlProvider = computerControlProvider
            self.cuaDriverBundled = cuaDriverBundled
            self.peekabooBridgeEnabled = peekabooBridgeEnabled
            self.activeComputerPresenceEnabled = activeComputerPresenceEnabled
            self.unattendedDesktopEnabled = unattendedDesktopEnabled
            self.keepAwakeEnabled = keepAwakeEnabled
            self.healthSummaryAvailable = healthSummaryAvailable
            self.healthSummaryEnabled = healthSummaryEnabled
            self.aiSetupAvailable = aiSetupAvailable
        }
    }

    public struct DesktopAvailability: Encodable, Sendable {
        public enum State: String, Encodable, Sendable { case locked, unlocked, unknown }

        public let state: State

        public init(state: State) {
            self.state = state
        }
    }

    public struct Browser: Encodable, Sendable {
        public let importAvailable: Bool
        public let cookieSync: CookieSync
        public let chromeSetupActions: [ChromeExtensionSetupAction]?

        public init(
            importAvailable: Bool,
            cookieSync: CookieSync,
            chromeSetupActions: [ChromeExtensionSetupAction]? = nil)
        {
            self.chromeSetupActions = chromeSetupActions
            self.importAvailable = importAvailable
            self.cookieSync = cookieSync
        }
    }

    public struct CookieSync: Encodable, Sendable {
        public enum State: String, Encodable, Sendable { case off, idle, running, error }
        public let available: Bool
        public let enabled: Bool
        public let domains: [String]
        public let targetProfile: String
        public let state: State
        public let detail: String?

        public init(
            available: Bool,
            enabled: Bool,
            domains: [String],
            targetProfile: String,
            state: State,
            detail: String? = nil)
        {
            self.available = available
            self.enabled = enabled
            self.domains = domains
            self.targetProfile = targetProfile
            self.state = state
            self.detail = detail
        }

        enum CodingKeys: CodingKey { case available, enabled, domains, targetProfile, state, detail }

        public func encode(to encoder: Encoder) throws {
            var values = encoder.container(keyedBy: CodingKeys.self)
            try values.encode(self.available, forKey: .available)
            try values.encode(self.enabled, forKey: .enabled)
            try values.encode(self.domains, forKey: .domains)
            try values.encode(self.targetProfile, forKey: .targetProfile)
            try values.encode(self.state, forKey: .state)
            try values.encode(self.detail, forKey: .detail)
        }
    }

    public struct Permissions: Encodable, Sendable {
        public let entries: [Entry]
        public let additionalEntries: [Entry]?
        public let location: Location

        public init(
            entries: [Entry],
            location: Location,
            additionalEntries: [Entry]? = nil)
        {
            self.entries = entries
            self.additionalEntries = additionalEntries
            self.location = location
        }

        public struct Entry: Encodable, Sendable {
            public let id: DeviceSettingsPermission
            public let status: DeviceSettingsPermissionStatus
            public let state: OpenClawPermissionState?

            public init(
                id: DeviceSettingsPermission,
                status: DeviceSettingsPermissionStatus,
                state: OpenClawPermissionState? = nil)
            {
                self.id = id
                self.status = status
                self.state = state
            }
        }

        public struct Location: Encodable, Sendable {
            public let mode: DeviceSettingsLocationMode
            public let precise: Bool
            public let preciseEditable: Bool?

            public init(
                mode: DeviceSettingsLocationMode,
                precise: Bool,
                preciseEditable: Bool? = nil)
            {
                self.mode = mode
                self.precise = precise
                self.preciseEditable = preciseEditable
            }
        }
    }

    public struct Voice: Encodable, Sendable {
        public let supported: Bool
        public let wakeEnabled: Bool
        public let wakeTriggersTalkMode: Bool?
        public let pushToTalkEnabled: Bool?
        public let talkStartChimeEnabled: Bool?
        public let talkEndChimeEnabled: Bool?
        public let talkReplyChimeEnabled: Bool?
        public let talkReplyChimeAvailable: Bool?
        public let talkPhaseSoundsEnabled: Bool?
        public let talkShiftToStopEnabled: Bool?
        public let realtimeRelayEnabled: Bool?
        public let triggerChime: Bool?
        public let sendChime: Bool?
        public let microphone: Microphone?
        public let locale: Locale?
        public let talkEnabled: Bool?
        public let talkButtonEnabled: Bool?
        public let talkBackgroundEnabled: Bool?
        public let speakerphoneEnabled: Bool?

        public init(
            supported: Bool,
            wakeEnabled: Bool,
            wakeTriggersTalkMode: Bool? = nil,
            pushToTalkEnabled: Bool? = nil,
            talkStartChimeEnabled: Bool? = nil,
            talkEndChimeEnabled: Bool? = nil,
            talkReplyChimeEnabled: Bool? = nil,
            talkReplyChimeAvailable: Bool? = nil,
            talkPhaseSoundsEnabled: Bool? = nil,
            talkShiftToStopEnabled: Bool? = nil,
            realtimeRelayEnabled: Bool? = nil,
            triggerChime: Bool? = nil,
            sendChime: Bool? = nil,
            microphone: Microphone? = nil,
            locale: Locale? = nil,
            talkEnabled: Bool? = nil,
            talkButtonEnabled: Bool? = nil,
            talkBackgroundEnabled: Bool? = nil,
            speakerphoneEnabled: Bool? = nil)
        {
            self.supported = supported
            self.wakeEnabled = wakeEnabled
            self.wakeTriggersTalkMode = wakeTriggersTalkMode
            self.pushToTalkEnabled = pushToTalkEnabled
            self.talkStartChimeEnabled = talkStartChimeEnabled
            self.talkEndChimeEnabled = talkEndChimeEnabled
            self.talkReplyChimeEnabled = talkReplyChimeEnabled
            self.talkReplyChimeAvailable = talkReplyChimeAvailable
            self.talkPhaseSoundsEnabled = talkPhaseSoundsEnabled
            self.talkShiftToStopEnabled = talkShiftToStopEnabled
            self.realtimeRelayEnabled = realtimeRelayEnabled
            self.triggerChime = triggerChime
            self.sendChime = sendChime
            self.microphone = microphone
            self.locale = locale
            self.talkEnabled = talkEnabled
            self.talkButtonEnabled = talkButtonEnabled
            self.talkBackgroundEnabled = talkBackgroundEnabled
            self.speakerphoneEnabled = speakerphoneEnabled
        }

        public struct Microphone: Encodable, Sendable {
            public let selectedId: String?
            public let devices: [Option]

            public init(
                selectedId: String? = nil,
                devices: [Option])
            {
                self.selectedId = selectedId
                self.devices = devices
            }

            enum CodingKeys: CodingKey { case selectedId, devices }

            public func encode(to encoder: Encoder) throws {
                var values = encoder.container(keyedBy: CodingKeys.self)
                try values.encode(self.selectedId, forKey: .selectedId)
                try values.encode(self.devices, forKey: .devices)
            }
        }

        public struct Locale: Encodable, Sendable {
            public let primary: String
            public let additional: [String]
            public let available: [Option]

            public init(
                primary: String,
                additional: [String],
                available: [Option])
            {
                self.primary = primary
                self.additional = additional
                self.available = available
            }
        }
    }

    public struct Updates: Encodable, Sendable {
        public let available: Bool
        public let automatic: Bool
        public let unavailableReason: String?

        public init(
            available: Bool,
            automatic: Bool,
            unavailableReason: String? = nil)
        {
            self.available = available
            self.automatic = automatic
            self.unavailableReason = unavailableReason
        }

        enum CodingKeys: CodingKey { case available, automatic, unavailableReason }

        public func encode(to encoder: Encoder) throws {
            var values = encoder.container(keyedBy: CodingKeys.self)
            try values.encode(self.available, forKey: .available)
            try values.encode(self.automatic, forKey: .automatic)
            try values.encode(self.unavailableReason, forKey: .unavailableReason)
        }
    }

    public func javaScript() throws -> String {
        let json = try String(bytes: JSONEncoder().encode(self), encoding: .utf8)!
        return "window.__OPENCLAW_NATIVE_DEVICE_SETTINGS__ = \(json); " +
            "window.dispatchEvent(new CustomEvent('openclaw:native-device-settings-changed', " +
            "{detail: window.__OPENCLAW_NATIVE_DEVICE_SETTINGS__}));"
    }
}
