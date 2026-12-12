import { z } from "zod";
import {
  NODE_PERMISSION_STATES,
  type NodePermissionRequest,
} from "../../../packages/gateway-protocol/src/node-permissions.js";
import { registerListener } from "../../../src/shared/listeners.js";
import { t } from "../lib/local-error-catalog.ts";
import { listen } from "../lib/reactive/listener.ts";
import {
  nativeChromeExtensionSetupActionSchema,
  nativeChromeExtensionSetupResultSchema,
  type NativeChromeExtensionSetupAction,
  type NativeChromeExtensionSetupResult,
} from "./native-chrome-setup.ts";

const permissionIdSchema = z.enum([
  "notifications",
  "accessibility",
  "eventPosting",
  "screenRecording",
  "microphone",
  "camera",
  "speechRecognition",
  "location",
  "contacts",
  "calendars",
  "reminders",
  "photos",
]);
type PermissionId = z.infer<typeof permissionIdSchema>;
const permissionEntrySchema = z.object({
  id: permissionIdSchema,
  status: z.enum(["granted", "denied", "notDetermined", "unavailable", "limited"]),
  state: z.enum(NODE_PERMISSION_STATES).optional(),
});

const namedDevicesSchema = z.array(z.object({ id: z.string(), name: z.string() }));
const nativeDeviceSettingsSnapshotSchema = z.object({
  contract: z.literal(1),
  revision: z.number().int().nonnegative().optional(),
  device: z.object({
    platform: z.enum(["macos", "ios", "linux", "windows"]),
    formFactor: z.enum(["phone", "pad", "desktop"]).optional(),
    modelName: z.string().optional(),
    appVersion: z.string(), // CFBundleShortVersionString
    appBuild: z.string(), // CFBundleVersion
    profileName: z.string().nullable(), // OPENCLAW_PROFILE name when active, else null
    nodeId: z.string().optional(),
  }),
  app: z
    .object({
      appearance: z.enum(["system", "light", "dark"]).optional(),
      notificationsEnabled: z.boolean().optional(),
      showDockIcon: z.boolean().optional(),
      nativeExperienceEnabled: z.boolean().optional(),
      // Advertised by hosts with Dock icon selection.
      iconStyle: z.object({ selectedId: z.string(), available: namedDevicesSchema }).optional(),
      iconAnimationsEnabled: z.boolean().optional(),
      launchAtLogin: z.boolean().optional(),
      launchAtLoginAvailable: z.boolean().optional(), // false for named profiles or unbundled apps
      keepGatewayRunning: z.boolean().optional(),
      keepGatewayRunningAvailable: z.boolean().optional(), // local Gateway is managed by the app
      quickChatEnabled: z.boolean().optional(),
      quickChatShortcut: z.string().nullable().optional(), // human display string; null when unset
      debugPaneEnabled: z.boolean().optional(),
    })
    .optional(),
  capabilities: z
    .object({
      canvasEnabled: z.boolean().optional(),
      cameraEnabled: z.boolean().optional(),
      keepAwakeEnabled: z.boolean().optional(),
      aiSetupAvailable: z.boolean().optional(),
      healthSummaryAvailable: z.boolean().optional(),
      healthSummaryEnabled: z.boolean().optional(),
      computerControlEnabled: z.boolean().optional(),
      desktopSharingEnabled: z.boolean().optional(),
      computerControlProvider: z.enum(["peekaboo", "cua"]).optional(),
      cuaDriverBundled: z.boolean().optional(),
      peekabooBridgeEnabled: z.boolean().optional(),
      activeComputerPresenceEnabled: z.boolean().optional(),
      unattendedDesktopEnabled: z.boolean().optional(),
    })
    .optional(),
  desktopAvailability: z.object({ state: z.enum(["locked", "unlocked", "unknown"]) }).optional(),
  desktopSharing: z
    .object({
      state: z.enum(["off", "starting", "running", "error"]),
      detail: z.string().optional(),
    })
    .optional(),
  browser: z
    .object({
      chromeSetupActions: z.array(nativeChromeExtensionSetupActionSchema).optional(),
      importAvailable: z.boolean().optional(), // local import action; discovery waits for user intent
      cookieSync: z
        .object({
          available: z.boolean(), // remote mode with an external CLI
          enabled: z.boolean(),
          domains: z.array(z.string()),
          targetProfile: z.string(),
          state: z.enum(["off", "idle", "running", "error"]),
          detail: z.string().nullable(), // human status line
        })
        .optional(),
    })
    .optional(),
  permissions: z
    .object({
      entries: z.array(
        permissionEntrySchema.extend({
          // v2026.9.5 native apps publish this retired entry. Accept only on input
          // until the minimum supported app omits it; never expose a command or row.
          id: permissionIdSchema.exclude(["eventPosting"]).or(z.literal("automation")),
        }),
      ),
      additionalEntries: z.array(permissionEntrySchema).optional(),
      location: z
        .object({
          mode: z.enum(["off", "whileUsing", "always"]),
          precise: z.boolean(),
          preciseEditable: z.boolean().optional(),
        })
        .optional(),
    })
    .refine(({ entries, additionalEntries = [] }) => {
      const allEntries = [...entries, ...additionalEntries];
      return new Set(allEntries.map((entry) => entry.id)).size === allEntries.length;
    })
    .transform(({ entries, additionalEntries = [], ...permissions }) => ({
      ...permissions,
      // Preserve native display order while keeping the released closed entry vocabulary on the wire.
      entries: [...entries, ...additionalEntries].flatMap(({ id, status, state }) =>
        id === "automation" ? [] : [{ id, status, ...(state ? { state } : {}) }],
      ),
    })),
  voice: z.object({
    supported: z.boolean(), // voice wake runtime available on this device
    wakeEnabled: z.boolean(), // AppState.swabbleEnabled
    wakeTriggersTalkMode: z.boolean().optional(),
    pushToTalkEnabled: z.boolean().optional(),
    talkStartChimeEnabled: z.boolean().optional(),
    talkEndChimeEnabled: z.boolean().optional(),
    talkReplyChimeEnabled: z.boolean().optional(),
    talkReplyChimeAvailable: z.boolean().optional(),
    talkPhaseSoundsEnabled: z.boolean().optional(),
    talkShiftToStopEnabled: z.boolean().optional(),
    realtimeRelayEnabled: z.boolean().optional(),
    triggerChime: z.boolean().optional(),
    sendChime: z.boolean().optional(),
    talkEnabled: z.boolean().optional(),
    talkButtonEnabled: z.boolean().optional(),
    talkBackgroundEnabled: z.boolean().optional(),
    speakerphoneEnabled: z.boolean().optional(),
    microphone: z
      .object({
        selectedId: z.string().nullable(), // null = System Default
        devices: namedDevicesSchema,
      })
      .optional(),
    locale: z
      .object({
        primary: z.string(),
        additional: z.array(z.string()),
        available: namedDevicesSchema,
      })
      .optional(),
  }),
  updates: z
    .object({
      available: z.boolean(), // Sparkle updater present and usable
      automatic: z.boolean(), // drives automatic checks and downloads
      unavailableReason: z.string().nullable(),
    })
    .optional(),
});

export type NativeDeviceSettingsSnapshot = z.infer<typeof nativeDeviceSettingsSnapshotSchema>;

export type SettingKey =
  | "app.appearance"
  | "app.notificationsEnabled"
  | "app.showDockIcon"
  | "app.nativeExperienceEnabled"
  | "app.iconStyle"
  | "app.iconAnimationsEnabled"
  | "app.launchAtLogin"
  | "app.keepGatewayRunning"
  | "app.quickChatEnabled"
  | "app.debugPaneEnabled"
  | "capabilities.canvasEnabled"
  | "capabilities.cameraEnabled"
  | "capabilities.keepAwakeEnabled"
  | "capabilities.healthSummaryEnabled"
  | "capabilities.computerControlEnabled"
  | "capabilities.desktopSharingEnabled"
  | "capabilities.computerControlProvider"
  | "capabilities.peekabooBridgeEnabled"
  | "capabilities.activeComputerPresenceEnabled"
  | "capabilities.unattendedDesktopEnabled"
  | "browser.cookieSync.enabled"
  | "browser.cookieSync.domains"
  | "browser.cookieSync.targetProfile"
  | "permissions.location.mode"
  | "permissions.location.precise"
  | "voice.wakeEnabled"
  | "voice.wakeTriggersTalkMode"
  | "voice.pushToTalkEnabled"
  | "voice.talkStartChimeEnabled"
  | "voice.talkEndChimeEnabled"
  | "voice.talkReplyChimeEnabled"
  | "voice.talkPhaseSoundsEnabled"
  | "voice.talkShiftToStopEnabled"
  | "voice.realtimeRelayEnabled"
  | "voice.triggerChime"
  | "voice.sendChime"
  | "voice.talkEnabled"
  | "voice.talkButtonEnabled"
  | "voice.talkBackgroundEnabled"
  | "voice.speakerphoneEnabled"
  | "voice.microphone" // value: string id | null
  | "voice.locale.primary" // value: string
  | "voice.locale.additional" // value: string[]
  | "updates.automatic";

type NativePanel =
  | "ai-setup"
  | "quick-chat-shortcut"
  | "microphone-test"
  | "browser-import"
  | "connection"
  | "gateways"
  | "debug"
  | "diagnostics"
  | "licenses"
  | "about"
  | "watch";

type NativeDeviceSettingsMessage =
  | { type: "status" }
  | { type: "set"; key: SettingKey; value: boolean | string | string[] | null }
  | { type: "request-permission"; id: PermissionId }
  | { type: "open-system-settings"; id: PermissionId }
  | { type: "resolve-permission"; request: NodePermissionRequest }
  | { type: "open"; panel: NativePanel }
  | { type: "check-for-updates" }
  | { type: "chrome-extension-setup"; action: NativeChromeExtensionSetupAction }
  | { type: "chrome-extension-status" }
  | { type: "install-chrome-extension" };

const legacyChromeInstallResultSchema = z.object({
  nativeHostRegistered: z.boolean(),
  installRequested: z.boolean(),
  // v2026.9.5 Mac apps can load newer Gateway UIs but omit this in setup replies.
  // Keep optional until the minimum supported Mac app includes status discovery.
  installedProfiles: z.number().int().nonnegative().optional(),
  discoveredProfiles: z.number().int().nonnegative(),
  // Older Mac apps omit this; missing means not blocked.
  discoveryBlocked: z.boolean().optional(),
});
export type LegacyChromeInstallResult = z.infer<typeof legacyChromeInstallResultSchema>;
const legacyChromeStatusResultSchema = legacyChromeInstallResultSchema.required({
  installedProfiles: true,
});

export type NativeDeviceSettingsCapability = {
  readonly snapshot: NativeDeviceSettingsSnapshot | null;
  /** First accepted snapshot, or null when this capability retires before one arrives. */
  readonly initialSnapshot: Promise<NativeDeviceSettingsSnapshot | null>;
  subscribe(listener: (snapshot: NativeDeviceSettingsSnapshot) => void): () => void;
  /** Settles after reply publication or retirement; edit failures use the callback. */
  set(
    key: SettingKey,
    value: boolean | string | string[] | null,
    onSettled?: (error?: Error) => void,
  ): Promise<void>;
  requestPermission(id: PermissionId): void;
  openSystemSettings(id: PermissionId): void;
  resolvePermission?: (this: void, request: NodePermissionRequest) => Promise<void>;
  openPanel(panel: NativePanel): void;
  checkForUpdates(): void;
  setupChromeExtension(
    action: NativeChromeExtensionSetupAction,
  ): Promise<NativeChromeExtensionSetupResult>;
  /** Released native contract-1 installation projection; not a second installer. */
  installChromeExtension?(): Promise<LegacyChromeInstallResult>;
  chromeExtensionStatus?(): Promise<LegacyChromeInstallResult>;
  refresh(): void;
  dispose(): void;
};

type NativeDeviceSettingsWindow = Window & {
  __OPENCLAW_NATIVE_DEVICE_SETTINGS__?: unknown;
  webkit?: {
    messageHandlers?: {
      openclawDeviceSettings?: {
        postMessage: (message: NativeDeviceSettingsMessage) => Promise<unknown>;
      };
    };
  };
};

const CHANGE_EVENT = "openclaw:native-device-settings-changed";

export function createNativeDeviceSettingsCapability(): NativeDeviceSettingsCapability | null {
  if (typeof window === "undefined") {
    return null;
  }
  // SAFETY: the host adds optional WebKit fields; the handler and snapshot are validated below.
  const nativeWindow = window as NativeDeviceSettingsWindow;
  const handler = nativeWindow.webkit?.messageHandlers?.openclawDeviceSettings;
  if (typeof handler?.postMessage !== "function") {
    return null;
  }
  const postMessage = handler.postMessage;
  const post = postMessage.bind(handler);
  const initial = nativeDeviceSettingsSnapshotSchema.safeParse(
    nativeWindow["__OPENCLAW_NATIVE_DEVICE_SETTINGS__"],
  );
  let snapshot = initial.success ? initial.data : null;
  const initialSnapshot = Promise.withResolvers<NativeDeviceSettingsSnapshot | null>();
  if (snapshot) {
    initialSnapshot.resolve(snapshot);
  }
  let disposed = false;
  // Retiring the host releases awaiting presenters without publishing another snapshot.
  const pendingRequests = new Set<() => void>();
  const isCurrent = () =>
    !disposed &&
    nativeWindow.webkit?.messageHandlers?.openclawDeviceSettings === handler &&
    handler.postMessage === postMessage;
  const listeners = new Set<(snapshot: NativeDeviceSettingsSnapshot) => void>();
  const acceptSnapshot = (next: NativeDeviceSettingsSnapshot) => {
    if (
      disposed ||
      (snapshot?.revision !== undefined &&
        (next.revision === undefined || next.revision <= snapshot.revision))
    ) {
      return false;
    }
    snapshot = next;
    initialSnapshot.resolve(next);
    return true;
  };
  const onChange = (event: Event) => {
    if (!(event instanceof CustomEvent)) {
      return;
    }
    const next = nativeDeviceSettingsSnapshotSchema.safeParse(event.detail);
    if (!next.success || !acceptSnapshot(next.data)) {
      return;
    }
    listeners.forEach((listener) => listener(next.data));
  };
  const send = async (
    message: NativeDeviceSettingsMessage,
    onSettled?: (error?: Error) => void,
  ) => {
    if (disposed) {
      return;
    }
    let failure: Error | undefined;
    const { promise, resolve } = Promise.withResolvers<void>();
    pendingRequests.add(resolve);
    try {
      const reply = await Promise.race([post(message), promise]);
      if (disposed) {
        return;
      }
      if (message.type === "set") {
        const result = nativeDeviceSettingsSnapshotSchema.safeParse(reply);
        if (!result.success) {
          throw new Error(t("nativeDeviceEditError"));
        }
        acceptSnapshot(result.data);
      }
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
      console.warn("Native device settings request failed", error);
    } finally {
      pendingRequests.delete(resolve);
    }
    if (!disposed && message.type === "set") {
      // Clear the originating draft before notifying whichever page is now mounted.
      onSettled?.(failure);
      const current = snapshot;
      if (current) {
        listeners.forEach((listener) => listener(current));
      }
    }
  };
  // System Settings can change permissions while the app is backgrounded.
  const refresh = () => void send({ type: "status" });
  const stops = [listen(window, CHANGE_EVENT, onChange), listen(window, "focus", refresh)];
  refresh();
  const legacyChromeRequest = async (
    type: "chrome-extension-status" | "install-chrome-extension",
  ) => {
    if (!isCurrent() || snapshot?.device.platform !== "macos") {
      throw new Error("Native device settings is unavailable");
    }
    const reply = await post({ type });
    const schema =
      type === "chrome-extension-status"
        ? legacyChromeStatusResultSchema
        : legacyChromeInstallResultSchema;
    const result = schema.safeParse(reply);
    if (!isCurrent() || snapshot?.device.platform !== "macos" || !result.success) {
      throw new Error("Native Chrome setup returned an invalid result");
    }
    return result.data;
  };
  const resolvePermission = async (request: NodePermissionRequest) => {
    if (!isCurrent() || snapshot?.device.nodeId !== request.nodeId) {
      throw new Error("This permission belongs to another device");
    }
    // Native revalidates the node identity immediately before requesting access.
    try {
      await post({ type: "resolve-permission", request });
    } finally {
      if (isCurrent()) {
        refresh();
      }
    }
  };
  return {
    initialSnapshot: initialSnapshot.promise,
    get snapshot() {
      return snapshot;
    },
    subscribe: (listener) => registerListener(listeners, listener),
    set: (key, value, onSettled) => send({ type: "set", key, value }, onSettled),
    requestPermission: (id) => void send({ type: "request-permission", id }),
    openSystemSettings: (id) => void send({ type: "open-system-settings", id }),
    get resolvePermission() {
      return snapshot?.device.nodeId ? resolvePermission : undefined;
    },
    openPanel: (panel) => void send({ type: "open", panel }),
    checkForUpdates: () => void send({ type: "check-for-updates" }),
    async setupChromeExtension(action) {
      if (!isCurrent()) {
        throw new Error("Native device settings is unavailable");
      }
      if (!snapshot?.browser?.chromeSetupActions?.includes(action)) {
        throw new Error("This native host does not advertise that Chrome setup action");
      }
      const platform = snapshot.device.platform;
      const targetPlatform = { macos: "darwin", linux: "linux", windows: "win32", ios: null }[
        platform
      ];
      if (!targetPlatform) {
        throw new Error("Native Chrome setup is unavailable on this device");
      }
      const validatedAction = nativeChromeExtensionSetupActionSchema.parse(action);
      const reply = await post({ type: "chrome-extension-setup", action: validatedAction });
      const result = nativeChromeExtensionSetupResultSchema.safeParse(reply);
      if (
        !isCurrent() ||
        !snapshot?.browser?.chromeSetupActions?.includes(action) ||
        !result.success ||
        result.data.action !== action ||
        snapshot.device.platform !== platform ||
        result.data.target.platform !== targetPlatform
      ) {
        throw new Error("Native Chrome setup returned an invalid result");
      }
      return result.data;
    },
    installChromeExtension: () => legacyChromeRequest("install-chrome-extension"),
    chromeExtensionStatus: () => legacyChromeRequest("chrome-extension-status"),
    refresh,
    dispose() {
      disposed = true;
      initialSnapshot.resolve(null);
      pendingRequests.forEach((stop) => stop());
      pendingRequests.clear();
      stops.forEach((stop) => stop());
      listeners.clear();
    },
  };
}
