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
  limitedToApps: z.boolean().optional(),
});

const namedDevicesSchema = z.array(z.object({ id: z.string(), name: z.string() }));
const nativeDeviceSettingsSnapshotSchema = z.object({
  contract: z.literal(1),
  revision: z.number().int().nonnegative().optional(),
  device: z.object({
    platform: z.enum(["macos", "ios", "linux", "windows"]),
    formFactor: z.enum(["phone", "pad", "desktop"]).optional(),
    modelName: z.string().optional(),
    appVersion: z.string(),
    appBuild: z.string(),
    profileName: z.string().nullable(),
    nodeId: z.string().optional(),
  }),
  app: z
    .object({
      appearance: z.enum(["system", "light", "dark"]).optional(),
      notificationsEnabled: z.boolean().optional(),
      showDockIcon: z.boolean().optional(),
      nativeExperienceEnabled: z.boolean().optional(),
      iconStyle: z.object({ selectedId: z.string(), available: namedDevicesSchema }).optional(),
      iconAnimationsEnabled: z.boolean().optional(),
      launchAtLogin: z.boolean().optional(),
      launchAtLoginAvailable: z.boolean().optional(),
      keepGatewayRunning: z.boolean().optional(),
      keepGatewayRunningAvailable: z.boolean().optional(),
      quickChatEnabled: z.boolean().optional(),
      quickChatShortcut: z.string().nullable().optional(),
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
      importAvailable: z.boolean().optional(),
      cookieSync: z
        .object({
          available: z.boolean(),
          enabled: z.boolean(),
          domains: z.array(z.string()),
          targetProfile: z.string(),
          state: z.enum(["off", "idle", "running", "error"]),
          detail: z.string().nullable(),
        })
        .optional(),
    })
    .optional(),
  permissions: z
    .object({
      entries: z.array(
        permissionEntrySchema.extend({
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
      entries: [...entries, ...additionalEntries].flatMap(
        ({ id, status, state, limitedToApps }) => {
          if (id === "automation") {
            return [];
          }
          const displayStatus = id === "eventPosting" && limitedToApps ? "limited" : status;
          return [{ id, status: displayStatus, ...(state ? { state } : {}) }];
        },
      ),
    })),
  voice: z.object({
    supported: z.boolean(),
    wakeEnabled: z.boolean(),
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
        selectedId: z.string().nullable(),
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
    dictationEngineAvailable: z.boolean().optional(),
  }),
  updates: z
    .object({
      available: z.boolean(),
      automatic: z.boolean(),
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
  | "voice.microphone"
  | "voice.locale.primary"
  | "voice.locale.additional"
  | "updates.automatic";

type NativePanel =
  | "ai-setup"
  | "quick-chat-shortcut"
  | "microphone-test"
  | "quick-chat-dictation"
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
  installedProfiles: z.number().int().nonnegative().optional(),
  discoveredProfiles: z.number().int().nonnegative(),
});
export type LegacyChromeInstallResult = z.infer<typeof legacyChromeInstallResultSchema>;
const legacyChromeStatusResultSchema = legacyChromeInstallResultSchema.required({
  installedProfiles: true,
});

export type NativeDeviceSettingsCapability = {
  readonly snapshot: NativeDeviceSettingsSnapshot | null;
  readonly initialSnapshot: Promise<NativeDeviceSettingsSnapshot | null>;
  subscribe(listener: (snapshot: NativeDeviceSettingsSnapshot) => void): () => void;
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
      onSettled?.(failure);
      const current = snapshot;
      if (current) {
        listeners.forEach((listener) => listener(current));
      }
    }
  };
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
