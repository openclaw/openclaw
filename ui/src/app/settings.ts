import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { gatewayCredentialScope, gatewayOriginScope } from "@openclaw/gateway-client/browser";
import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { getSafeLocalStorage } from "../local-storage.ts";
import { resolveProfileAppearanceProfileId } from "./server-prefs-profile.ts";
import {
  loadSettings as readSettings,
  loadUiPreferences as readPreferences,
  readSettingsForGateway,
  settingsKeyForGateway,
  bindUiPreferences as bindPreferences,
  saveSettings as writeSettings,
  type UiSettings,
} from "./settings-storage.ts";
import { normalizeLocalUserIdentity, type LocalUserIdentity } from "./user-identity.ts";
export * from "./settings-storage.ts";

const LOCAL_USER_IDENTITY_KEY = "openclaw.control.user.v1";

export function loadLocalUserIdentity(): LocalUserIdentity {
  const storage = getSafeLocalStorage();
  try {
    const raw = storage?.getItem(LOCAL_USER_IDENTITY_KEY);
    if (!raw) {
      return normalizeLocalUserIdentity();
    }
    return normalizeLocalUserIdentity(asOptionalRecord(safeParseJson(raw)));
  } catch {
    return normalizeLocalUserIdentity();
  }
}

export function bindUiPreferences(owner: Parameters<typeof bindPreferences>[0]) {
  return bindPreferences(owner, revokeDictationConsent);
}

export function loadSettings(gatewayUrl?: string) {
  return readSettings(gatewayUrl, dictationPreference);
}

export function loadUiPreferences(gatewayUrl?: string) {
  return readPreferences(gatewayUrl, dictationPreference);
}

export function loadDictationPreference(gatewayUrl: string) {
  try {
    const source = readSettingsForGateway(getSafeLocalStorage(), gatewayUrl);
    return dictationPreference(
      gatewayUrl,
      source?.available ? source.parsed.dictationAudioProfiles : undefined,
    );
  } catch {
    return dictationPreference(gatewayUrl);
  }
}

type SettingsChangeListener = (previous: UiSettings, next: UiSettings) => void;
let settingsChangeListener: SettingsChangeListener | null = null;

export function setSettingsChangeListener(listener: SettingsChangeListener | null) {
  settingsChangeListener = listener;
}

const pendingDictationAudio = new Map<string, Map<string, boolean>>();
let dictationConsent: { scope: string; controller: AbortController } | undefined;

export function reconcileStoredDictationChoice(
  event: Pick<StorageEvent, "key" | "oldValue" | "newValue">,
) {
  if (!event.key || !pendingDictationAudio.size) {
    return;
  }
  const profiles = (value: string | null) =>
    new Set(
      normalizeUniqueTrimmedStringList(
        asOptionalRecord(safeParseJson(value ?? ""))?.dictationAudioProfiles,
      ),
    );
  let before: Set<string> | undefined;
  let after: Set<string> | undefined;
  for (const [scope, changes] of pendingDictationAudio) {
    if (settingsKeyForGateway(scope) !== event.key) {
      continue;
    }
    before ??= profiles(event.oldValue);
    after ??= profiles(event.newValue);
    for (const [profile, enabled] of changes) {
      const saved = after.has(profile);
      if (before.has(profile) !== saved && (enabled || !saved)) {
        changes.delete(profile);
      }
    }
    if (!changes.size) {
      pendingDictationAudio.delete(scope);
    }
  }
}

export function revokeDictationConsent() {
  dictationConsent?.controller.abort();
  dictationConsent = undefined;
}

function dictationConsentForScope(scope: string | undefined) {
  if (dictationConsent?.scope !== scope) {
    revokeDictationConsent();
    if (scope) {
      dictationConsent = { scope, controller: new AbortController() };
    }
  }
  return dictationConsent?.controller.signal;
}

function dictationAudioProfile(gatewayUrl: string): string {
  const id = resolveProfileAppearanceProfileId(gatewayUrl);
  const profile = id ? `profile:${id}` : "local";
  const logical = gatewayCredentialScope(gatewayUrl);
  return logical === gatewayOriginScope(gatewayUrl)
    ? profile
    : `${bytesToHex(sha256(new TextEncoder().encode(logical)))}:${profile}`;
}

function dictationPreference(gatewayUrl: string, profiles?: string[]) {
  const profile = dictationAudioProfile(gatewayUrl);
  const pending = pendingDictationAudio.size
    ? pendingDictationAudio.get(gatewayCredentialScope(gatewayUrl))?.get(profile)
    : undefined;
  const savedOn = normalizeUniqueTrimmedStringList(profiles).includes(profile);
  return {
    dictationAudioEnabled: pending === undefined && savedOn,
    dictationAudioSavedOn: savedOn,
    dictationAudioEnableFailed: pending === true,
    dictationAudioSavePending: pending !== undefined,
  };
}

export function dictationAudioConsent(): AbortSignal | undefined {
  const settings = loadSettings();
  const scope = settings.dictationAudioEnabled
    ? JSON.stringify([settings.gatewayUrl, dictationAudioProfile(settings.gatewayUrl)])
    : undefined;
  return dictationConsentForScope(scope);
}

export function setDictationAudioEnabled(enabled: boolean) {
  const settings = loadSettings();
  if (!enabled) {
    revokeDictationConsent();
  }
  const scope = gatewayCredentialScope(settings.gatewayUrl);
  const changes = pendingDictationAudio.get(scope) ?? new Map<string, boolean>();
  const profile = dictationAudioProfile(settings.gatewayUrl);
  changes.set(profile, enabled);
  pendingDictationAudio.set(scope, changes);
  saveSettings(settings, {
    writeShortcuts: false,
    enableDictationAudio: enabled,
  });
  return loadSettings();
}

export function saveSettings(
  next: UiSettings,
  options: {
    selectGateway?: boolean;
    writeShortcuts?: boolean;
    enableDictationAudio?: boolean;
  } = {},
) {
  const scope = gatewayCredentialScope(next.gatewayUrl);
  const changes = pendingDictationAudio.get(scope);
  if (!changes) {
    return writeSettings(next, options);
  }
  writeSettings(next, {
    ...options,
    prepareDictation(saved) {
      const profiles = new Set(normalizeUniqueTrimmedStringList(saved));
      const enableProfile = options.enableDictationAudio
        ? dictationAudioProfile(next.gatewayUrl)
        : undefined;
      for (const [profile, enabled] of changes) {
        if (enabled && profile === enableProfile) {
          profiles.add(profile);
        } else {
          profiles.delete(profile);
        }
      }
      return {
        profiles: [...profiles],
        saved() {
          for (const [profile, enabled] of changes) {
            if (profiles.has(profile) === enabled) {
              changes.delete(profile);
            }
          }
          if (!changes.size) {
            pendingDictationAudio.delete(scope);
          }
        },
      };
    },
  });
}

export function patchSettings(
  patch: Partial<UiSettings>,
  options: { selectGateway?: boolean } = {},
): UiSettings {
  const previous = loadSettings(patch.gatewayUrl);
  const next = { ...previous, ...patch };
  saveSettings(next, {
    selectGateway: options.selectGateway ?? patch.gatewayUrl !== undefined,
    writeShortcuts: Object.hasOwn(patch, "sidebarEntries"),
  });
  settingsChangeListener?.(previous, next);
  return next;
}
