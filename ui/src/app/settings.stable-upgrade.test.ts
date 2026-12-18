// @vitest-environment node
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { DEFAULT_SIDEBAR_ENTRIES } from "../app-navigation.ts";
import { installSettingsStorageLifecycle, setTestLocation } from "../test-helpers/settings-node.ts";
import { rememberProfileAppearanceIdentity } from "./server-prefs-profile.ts";
import { createProfilePrefsServer } from "./server-prefs.test-support.ts";
import { flushServerUiPrefs, resetServerUiPrefsSync } from "./server-prefs.ts";
import {
  dictationAudioConsent,
  reconcileStoredDictationChoice,
  bindUiPreferences,
  setDictationAudioEnabled,
  settingsKeyForGateway,
  loadSettings,
  patchSettings,
} from "./settings.ts";

const scope = "wss://gateway.example";
const settingsKey = "openclaw.control.settings.v1:" + scope;
const pendingKey = "openclaw.control.serverPrefs.pending.v1:" + scope + ":profile:a";
const group = { id: "first", label: "First", sessionKeys: ["agent:main:saved"] };
const stableSettings = {
  gatewayUrl: scope,
  theme: "claw",
  themeMode: "light",
  fontUi: "geist",
  chatShowThinking: true,
  chatShowToolCalls: true,
  chatPersistCommentary: true,
  navWidth: 320,
  sidebarAgentsMode: "chip",
  sidebarEntries: ["session:agent:main:saved", "route:cron"],
  pinnedAgentIds: ["research"],
  sessionsByGateway: {
    [scope]: { sessionKey: "agent:main:saved", lastActiveSessionKey: "agent:main:saved" },
  },
  locale: "de",
  personalSessionGroups: [group],
};
function blockSettingsWrite() {
  const write = localStorage.setItem.bind(localStorage);
  return vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (key === settingsKey) {
      throw new Error("Storage full");
    }
    write(key, value);
  });
}

installSettingsStorageLifecycle();
beforeEach(() => {
  resetServerUiPrefsSync();
  setTestLocation({ protocol: "https:", host: "gateway.example", pathname: "/" });
  localStorage.setItem(settingsKey, JSON.stringify(stableSettings));
  localStorage.setItem("openclaw.control.currentGateway.v1:" + scope, scope);
  localStorage.setItem(
    pendingKey,
    JSON.stringify({
      fontUi: "geist",
      sidebarEntries: stableSettings.sidebarEntries,
      personalSessionGroups: [group],
    }),
  );
});
afterEach(async () => {
  resetServerUiPrefsSync();
  await vi.dynamicImportSettled();
});

it("scopes microphone audio opt-in to one Gateway and profile and revokes old clips", () => {
  let gateway = scope;
  onTestFinished(bindUiPreferences({ gatewayUrl: () => gateway, refresh: vi.fn() }));
  rememberProfileAppearanceIdentity(scope, "first");
  expect(dictationAudioConsent()).toBeUndefined();
  setDictationAudioEnabled(true);
  const first = dictationAudioConsent();
  expect(first?.aborted).toBe(false);
  expect(loadSettings("wss://another.example").dictationAudioEnabled).toBe(false);
  rememberProfileAppearanceIdentity(scope, "second");
  expect(first?.aborted).toBe(true);
  expect(dictationAudioConsent()).toBeUndefined();
  setDictationAudioEnabled(true);
  rememberProfileAppearanceIdentity(scope, "first");
  const next = dictationAudioConsent();
  expect(next?.aborted).toBe(false);
  const blocked = blockSettingsWrite();
  expect(setDictationAudioEnabled(false).dictationAudioSavePending).toBe(true);
  expect(next?.aborted).toBe(true);
  expect(dictationAudioConsent()).toBeUndefined();
  gateway = "wss://another.example";
  setDictationAudioEnabled(true);
  const other = dictationAudioConsent();
  expect(other?.aborted).toBe(false);
  gateway = scope;
  expect(dictationAudioConsent()).toBeUndefined();
  expect(other?.aborted).toBe(true);
  rememberProfileAppearanceIdentity(scope, "second");
  expect(loadSettings()).toMatchObject({
    dictationAudioEnabled: true,
    dictationAudioSavePending: false,
  });
  blocked.mockRestore();
  patchSettings({ talkChimeStart: false });
  rememberProfileAppearanceIdentity(scope, "first");
  expect(loadSettings()).toMatchObject({
    dictationAudioEnabled: false,
    dictationAudioSavePending: false,
  });
  expect(JSON.parse(localStorage.getItem(settingsKey)!)).toMatchObject({
    dictationAudioProfiles: ["profile:second"],
  });
});

it.each(["local", "signed-in"])(
  "isolates saved and pending audio choices across Gateway queries for %s profiles",
  (profile) => {
    const work = `${scope}/rpc?account=work`;
    const personal = `${scope}/rpc?account=personal`;
    let gateway = work;
    const select = (url: string) => {
      gateway = url;
      if (profile === "signed-in") {
        rememberProfileAppearanceIdentity(url, "first");
      }
    };
    onTestFinished(bindUiPreferences({ gatewayUrl: () => gateway, refresh: vi.fn() }));
    select(work);
    expect(setDictationAudioEnabled(true).dictationAudioEnabled).toBe(true);
    select(personal);
    expect(dictationAudioConsent()).toBeUndefined();
    setDictationAudioEnabled(true);
    select(work);
    const write = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("Storage full");
    });
    try {
      expect(setDictationAudioEnabled(false).dictationAudioSavePending).toBe(true);
    } finally {
      write.mockRestore();
    }
    select(personal);
    expect(loadSettings()).toMatchObject({
      dictationAudioEnabled: true,
      dictationAudioSavePending: false,
    });
    patchSettings({ navWidth: 336 });
    select(work);
    expect(dictationAudioConsent()).toBeUndefined();
    setDictationAudioEnabled(false);
    select(personal);
    expect(loadSettings().dictationAudioEnabled).toBe(true);
  },
);
it.each(["local save", "other tab"])(
  "keeps a failed off-on sequence revoked through an unrelated %s",
  (action) => {
    rememberProfileAppearanceIdentity(scope, "first");
    expect(setDictationAudioEnabled(true).dictationAudioEnabled).toBe(true);
    const before = localStorage.getItem(settingsKey)!;
    const blocked = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("Storage full");
    });
    try {
      expect(setDictationAudioEnabled(false).dictationAudioEnabled).toBe(false);
      expect(setDictationAudioEnabled(true).dictationAudioEnableFailed).toBe(true);
    } finally {
      blocked.mockRestore();
    }
    if (action === "local save") {
      patchSettings({ talkChimeStart: false });
    } else {
      const after = JSON.stringify({ ...JSON.parse(before), talkChimeStart: false });
      localStorage.setItem(settingsKey, after);
      reconcileStoredDictationChoice({ key: settingsKey, oldValue: before, newValue: after });
    }
    expect(dictationAudioConsent()).toBeUndefined();
    expect(loadSettings().dictationAudioEnableFailed).toBe(true);
    setDictationAudioEnabled(true);
    expect(dictationAudioConsent()?.aborted).toBe(false);
    setDictationAudioEnabled(false);
  },
);

it("retires a failed disable when another tab saves it before enabling again", () => {
  rememberProfileAppearanceIdentity(scope, "first");
  setDictationAudioEnabled(true);
  const enabled = JSON.stringify({ ...stableSettings, dictationAudioProfiles: ["profile:first"] });
  const blocked = blockSettingsWrite();
  try {
    expect(setDictationAudioEnabled(false).dictationAudioSavePending).toBe(true);
  } finally {
    blocked.mockRestore();
  }
  const saveInOtherTab = (newValue: string) => {
    const oldValue = localStorage.getItem(settingsKey);
    localStorage.setItem(settingsKey, newValue);
    reconcileStoredDictationChoice({ key: settingsKey, oldValue, newValue });
  };
  saveInOtherTab(JSON.stringify(stableSettings));
  expect(dictationAudioConsent()).toBeUndefined();
  saveInOtherTab(enabled);
  patchSettings({ navWidth: 340 });
  expect(loadSettings()).toMatchObject({
    navWidth: 340,
    dictationAudioEnabled: true,
    dictationAudioSavePending: false,
  });
  setDictationAudioEnabled(false);
});

it.each([`${scope}/rpc?account=personal`, "wss://personal.example"])(
  "settles work consent while the active Gateway is %s",
  (personal) => {
    const work = `${scope}/rpc?account=work`;
    const key = settingsKeyForGateway(work);
    let gateway = work;
    onTestFinished(bindUiPreferences({ gatewayUrl: () => gateway, refresh: vi.fn() }));
    setDictationAudioEnabled(true);
    const enabled = localStorage.getItem(key);
    if (!enabled) {
      throw new Error("Expected saved work settings");
    }
    const blocked = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("Storage full");
    });
    try {
      expect(setDictationAudioEnabled(false).dictationAudioSavePending).toBe(true);
    } finally {
      blocked.mockRestore();
    }
    gateway = personal;
    const disabled = JSON.stringify({ ...JSON.parse(enabled), dictationAudioProfiles: [] });
    for (const newValue of [disabled, enabled]) {
      const oldValue = localStorage.getItem(key);
      localStorage.setItem(key, newValue);
      reconcileStoredDictationChoice({ key, oldValue, newValue });
      expect(loadSettings().dictationAudioEnabled).toBe(false);
    }
    gateway = work;
    patchSettings({ navWidth: 340 });
    expect(loadSettings()).toMatchObject({
      dictationAudioEnabled: true,
      dictationAudioSavePending: false,
    });
    expect(loadSettings(personal).dictationAudioEnabled).toBe(false);
    setDictationAudioEnabled(false);
  },
);

it("never grants or persists a failed opt-in through an unrelated save", () => {
  rememberProfileAppearanceIdentity(scope, "first");
  const write = localStorage.setItem.bind(localStorage);
  const blocked = blockSettingsWrite();
  try {
    expect(setDictationAudioEnabled(true)).toMatchObject({
      dictationAudioEnabled: false,
      dictationAudioEnableFailed: true,
    });
    expect(dictationAudioConsent()).toBeUndefined();
  } finally {
    blocked.mockRestore();
  }
  write(
    settingsKey,
    JSON.stringify({ ...stableSettings, dictationAudioProfiles: ["profile:first"] }),
  );
  write(settingsKey, JSON.stringify(stableSettings));
  patchSettings({ navWidth: 340 });
  expect(dictationAudioConsent()).toBeUndefined();
  expect(JSON.parse(localStorage.getItem(settingsKey)!)).not.toHaveProperty(
    "dictationAudioProfiles",
  );
});

it("honors another tab's audio opt-out after an unrelated save fails", () => {
  rememberProfileAppearanceIdentity(scope, "first");
  setDictationAudioEnabled(true);
  const clip = dictationAudioConsent();
  expect(clip?.aborted).toBe(false);
  const write = localStorage.setItem.bind(localStorage);
  const blocked = blockSettingsWrite();
  try {
    patchSettings({ talkChimeStart: false });
  } finally {
    blocked.mockRestore();
  }
  write(
    settingsKey,
    JSON.stringify({ ...stableSettings, dictationAudioProfiles: ["profile:second"] }),
  );
  expect(dictationAudioConsent()).toBeUndefined();
  expect(clip?.aborted).toBe(true);
  patchSettings({ navWidth: 340 });
  expect(JSON.parse(localStorage.getItem(settingsKey)!)).toMatchObject({
    dictationAudioProfiles: ["profile:second"],
  });
});

it("preserves stable browser settings without reviving retired navigation when settings change", () => {
  expect(loadSettings()).toMatchObject({
    themeMode: "light",
    fontUi: "geist",
    navWidth: 320,
    locale: "de",
    pinnedAgentIds: ["research"],
    sessionKey: "agent:main:saved",
    sidebarEntries: DEFAULT_SIDEBAR_ENTRIES,
  });
  expect(loadSettings()).not.toHaveProperty("personalSessionGroups");
  patchSettings({ navWidth: 340 });
  expect(loadSettings()).toMatchObject({
    themeMode: "light",
    fontUi: "geist",
    navWidth: 340,
    locale: "de",
    pinnedAgentIds: ["research"],
    sessionKey: "agent:main:saved",
  });
  expect(JSON.parse(localStorage.getItem(settingsKey)!)).toMatchObject({
    sidebarEntries: ["session:agent:main:saved", "route:cron"],
    personalSessionGroups: [group],
  });
  expect(loadSettings().sidebarEntries).toEqual(DEFAULT_SIDEBAR_ENTRIES);
});

it.each(["stable", "personal-pins"])(
  "replays %s preferences without sending retired section edits",
  async (format) => {
    const syncedSections = [
      { id: "saved", label: "Saved on another device", sessionKeys: ["agent:main:server-only"] },
    ];
    const existingPins = ["route:usage", "session:agent:main:saved"];
    if (format === "personal-pins") {
      localStorage.setItem(
        settingsKey,
        JSON.stringify({
          ...stableSettings,
          railShortcuts: ["route:cron"],
          navigationByProfile: {
            a: { railShortcuts: existingPins.toReversed(), personalSessionGroups: [group] },
          },
        }),
      );
      localStorage.setItem(
        pendingKey,
        JSON.stringify({
          fontUi: "geist",
          railShortcuts: existingPins.toReversed(),
          railShortcutsBase: existingPins,
          railShortcutsOrder: true,
          personalSessionGroups: [group],
        }),
      );
    }
    const backend = createProfilePrefsServer(
      {
        a: {
          "ui.themeMode": "light",
          "ui.fontUi": "lora",
          "ui.personalSessionGroups": syncedSections,
          "ui.railShortcuts": existingPins,
        },
      },
      scope,
    );
    const lastSeenKey = "openclaw.control.serverPrefs.v1:" + scope + ":profile:a";
    if (format === "personal-pins") {
      localStorage.setItem(lastSeenKey, JSON.stringify({ personalSessionGroups: [] }));
    }
    const a = backend.connect("a");
    await a.refresh();
    expect(loadSettings()).not.toHaveProperty("personalSessionGroups");
    flushServerUiPrefs(a.writer, { profileId: "a", canWrite: true });
    await vi.dynamicImportSettled();
    expect(backend.profiles.a).toEqual({
      "ui.themeMode": "light",
      "ui.fontUi": "geist",
      "ui.personalSessionGroups": syncedSections,
      "ui.railShortcuts": format === "personal-pins" ? existingPins.toReversed() : existingPins,
    });
    expect(localStorage.getItem(pendingKey)).toBeNull();
    if (format === "personal-pins") {
      expect(JSON.parse(localStorage.getItem(lastSeenKey)!)).toHaveProperty(
        "personalSessionGroups",
        [],
      );
      expect(
        JSON.parse(localStorage.getItem(settingsKey)!).navigationByProfile.a.personalSessionGroups,
      ).toEqual([group]);
    }
    resetServerUiPrefsSync();
    await backend.connect("a").refresh();
    expect(loadSettings()).toMatchObject({
      fontUi: "geist",
      pinnedAgentIds: ["research"],
      navWidth: 320,
      sidebarEntries: format === "personal-pins" ? existingPins.toReversed() : existingPins,
    });
  },
);

it("defaults the Talk chime preferences on for stable settings and keeps explicit opt-outs", () => {
  expect(JSON.parse(localStorage.getItem(settingsKey) ?? "{}")).not.toHaveProperty(
    "talkChimeStart",
  );
  expect(loadSettings()).toMatchObject({
    talkChimeStart: true,
    talkChimeEnd: true,
    talkChimeReply: true,
  });
  patchSettings({ talkChimeEnd: false });
  expect(loadSettings()).toMatchObject({
    talkChimeStart: true,
    talkChimeEnd: false,
    talkChimeReply: true,
    themeMode: "light",
    locale: "de",
  });
  patchSettings({ navWidth: 340 });
  expect(loadSettings().talkChimeEnd).toBe(false);
});

const v20261108Settings =
  '{"gatewayUrl":"wss://gateway.example","theme":"claw","themeMode":"light","chatShowThinking":true,"chatShowToolCalls":true,"chatPersistCommentary":true,"navWidth":320,"sidebarAgentsMode":"chip","navigationByProfile":{},"sessionsByGateway":{"wss://gateway.example":{"sessionKey":"main","lastActiveSessionKey":"main"}},"locale":"de"}';

it("loads settings saved by v2026.11.8 with Talk chimes on, and keeps a later opt-out", () => {
  localStorage.removeItem(pendingKey);
  localStorage.setItem(settingsKey, v20261108Settings);
  expect(JSON.parse(v20261108Settings)).not.toHaveProperty("talkChimeStart");
  expect(loadSettings()).toMatchObject({
    themeMode: "light",
    locale: "de",
    navWidth: 320,
    talkChimeStart: true,
    talkChimeEnd: true,
    talkChimeReply: true,
  });
  patchSettings({ talkChimeReply: false });
  expect(loadSettings()).toMatchObject({
    themeMode: "light",
    locale: "de",
    navWidth: 320,
    talkChimeStart: true,
    talkChimeEnd: true,
    talkChimeReply: false,
  });
});
