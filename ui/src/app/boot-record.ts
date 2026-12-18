import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import { isThemeId, type ThemeId } from "../../../packages/gateway-protocol/src/theme-ids.ts";
import { fnv1aUtf16 } from "../../../src/shared/fnv1a.js";
import { notifyListeners, registerListener } from "../../../src/shared/listeners.js";
import type { AgentsListResult } from "../api/types.ts";
import { loadCurrentDeviceAuthToken } from "../lib/nodes/index.ts";
import { listen } from "../lib/reactive/listener.ts";
import type { SessionGroupSettings } from "../lib/sessions/custom-groups.ts";
import { getSafeLocalStorage } from "../local-storage.ts";
import { parseCustomThemePalette, type ImportedCustomTheme } from "./custom-theme.ts";
import type { ApplicationGatewayConnection } from "./gateway.ts";

const BOOT_RECORD_PREFIX = "openclaw.control.bootRecord.v1:";
const BOOT_RECORD_MAX_BYTES = 64 * 1024;
const BOOT_RECORD_MAX_AGE = 30 * 24 * 60 * 60 * 1000;
type BootRecordChange = {
  scope?: string;
  external?: true;
  replacement?: BootRecordOwner;
  retiredOwner?: BootRecordOwner;
};
const retirementListeners = new Set<(change: BootRecordChange) => void>();
export function subscribeBootRecordChanges(
  listener: (change: BootRecordChange) => void,
): () => void {
  return registerListener(retirementListeners, listener);
}

export type ThemePaletteSnapshot = {
  id: ThemeId;
  mode?: "light" | "dark";
  palette: Pick<ImportedCustomTheme, "light" | "dark">;
};

function parseThemePaletteSnapshot(value: unknown): ThemePaletteSnapshot | undefined {
  if (
    !isRecord(value) ||
    !isThemeId(value.id) ||
    !value.id.includes("/") ||
    (value.mode !== undefined && value.mode !== "light" && value.mode !== "dark")
  ) {
    return undefined;
  }
  const palette = parseCustomThemePalette(value.palette);
  return palette ? { id: value.id, mode: value.mode, palette } : undefined;
}

export function readCredentialBootRecord(
  connection: Pick<
    ApplicationGatewayConnection,
    "gatewayUrl" | "token" | "bootstrapToken" | "password"
  >,
) {
  return !connection.bootstrapToken && !connection.password
    ? readBootRecord(gatewayCredentialScope(connection.gatewayUrl), (method) =>
        method === "token"
          ? connection.token
          : connection.token.trim()
            ? null
            : method === "device-token"
              ? loadCurrentDeviceAuthToken(connection.gatewayUrl)
              : "",
      )
    : null;
}

export type BootThemeRecord = Pick<
  BootRecord,
  "scope" | "recoveryScope" | "profileId" | "authMethod" | "credential" | "theme"
>;

export function readCredentialBootTheme(
  connection: Parameters<typeof readCredentialBootRecord>[0],
): BootThemeRecord | null {
  let record = readCredentialBootRecord(connection);
  if (!record && !connection.bootstrapToken && !connection.password) {
    const stored = readStoredBootRecord(gatewayCredentialScope(connection.gatewayUrl));
    const token = connection.token.trim();
    const credential = credentialFingerprint(
      token || loadCurrentDeviceAuthToken(connection.gatewayUrl),
    );
    if (
      stored?.authMethod === (token ? "device-token" : "token") &&
      stored.recoveryScope &&
      credential &&
      stored.themeCredential === credential
    ) {
      record = stored;
    }
  }
  if (!record?.theme) {
    return null;
  }
  const { scope, recoveryScope, profileId, authMethod, credential, theme } = record;
  return { scope, recoveryScope, profileId, authMethod, credential, theme };
}

export type BootRecord = {
  version: 2;
  recoveryScope?: string;
  authMethod: string;
  credential: string;
  savedAt: number;
  scope: string;
  profileId: string | null;
  agents: AgentsListResult;
  groups: SessionGroupSettings[];
  sectionOrder: string[];
  theme?: ThemePaletteSnapshot;
  themeCredential?: string;
};

function notifyBootRecordChange(change: BootRecordChange): void {
  notifyListeners(retirementListeners, change, (error) =>
    console.error("[boot-record] observer failed", error),
  );
}

export type BootRecordOwner =
  | { recoveryScope: string }
  | { recoveryScope?: undefined; authMethod: string; credential: string };

export function bootRecordOwner(
  record: Pick<BootRecord, "recoveryScope" | "authMethod" | "credential">,
): BootRecordOwner {
  return record.recoveryScope
    ? { recoveryScope: record.recoveryScope }
    : { authMethod: record.authMethod, credential: record.credential };
}

export function sameBootRecordOwner(
  left: BootRecordOwner | undefined,
  right: BootRecordOwner | undefined,
): boolean {
  if (!left || !right) {
    return false;
  }
  return left.recoveryScope !== undefined
    ? left.recoveryScope === right.recoveryScope
    : right.recoveryScope === undefined &&
        left.authMethod === right.authMethod &&
        left.credential === right.credential;
}

function credentialFingerprint(credential: string | null | undefined): string | null {
  const value = credential?.trim();
  return value ? fnv1aUtf16(value).toString(16) : null;
}

export function resolveBootRecordAuth(
  auth: { method?: string; deviceToken?: string; recoveryScope?: string } | undefined,
  token?: string,
): Pick<BootRecord, "authMethod" | "credential"> | null {
  const method = auth?.method === "bootstrap-token" ? "device-token" : auth?.method;
  if (
    auth?.recoveryScope?.trim() &&
    method &&
    ["trusted-proxy", "tailscale", "password"].includes(method)
  ) {
    return { authMethod: method, credential: "" };
  }
  if (method !== "token" && method !== "device-token") {
    return null;
  }
  const credential = credentialFingerprint(method === "token" ? token : auth?.deviceToken);
  return credential ? { authMethod: method, credential } : null;
}

function isBootRecord(value: unknown): value is BootRecord {
  if (!isRecord(value) || !isRecord(value.agents)) {
    return false;
  }
  const agents = value.agents;
  return (
    value.version === 2 &&
    (["token", "device-token"].includes(String(value.authMethod)) ||
      (["trusted-proxy", "tailscale", "password"].includes(String(value.authMethod)) &&
        typeof value.recoveryScope === "string" &&
        value.recoveryScope.length > 0)) &&
    (value.recoveryScope === undefined ||
      (typeof value.recoveryScope === "string" && value.recoveryScope.length > 0)) &&
    typeof value.credential === "string" &&
    typeof value.savedAt === "number" &&
    Number.isFinite(value.savedAt) &&
    value.savedAt >= 0 &&
    typeof value.scope === "string" &&
    (value.profileId === null || typeof value.profileId === "string") &&
    typeof agents.defaultId === "string" &&
    agents.defaultId.trim().length > 0 &&
    typeof agents.mainKey === "string" &&
    agents.mainKey.trim().length > 0 &&
    (agents.scope === "per-sender" || agents.scope === "global") &&
    Array.isArray(agents.agents) &&
    agents.agents.every((agent: unknown) => isRecord(agent) && typeof agent.id === "string") &&
    Array.isArray(value.groups) &&
    value.groups.every(
      (group: unknown) =>
        isRecord(group) && typeof group.name === "string" && typeof group.position === "number",
    ) &&
    isStringArray(value.sectionOrder)
  );
}

function parseBootRecord(raw: string | null, scope: string | undefined): BootRecord | null {
  if (!raw || new TextEncoder().encode(raw).length > BOOT_RECORD_MAX_BYTES) {
    return null;
  }
  try {
    const record: unknown = JSON.parse(raw);
    return isBootRecord(record) && record.scope === scope
      ? {
          ...record,
          theme: parseThemePaletteSnapshot(record.theme),
          themeCredential:
            typeof record.themeCredential === "string" ? record.themeCredential : undefined,
        }
      : null;
  } catch {
    return null;
  }
}

export function readBootRecord(
  scope: string,
  credentialForMethod: (method: string) => string | null | undefined,
): BootRecord | null {
  const record = readStoredBootRecord(scope);
  if (record) {
    try {
      const credential = credentialForMethod(record.authMethod);
      const matchesCredentialSelection = ["trusted-proxy", "tailscale", "password"].includes(
        record.authMethod,
      )
        ? credential === ""
        : record.credential === credentialFingerprint(credential);
      return matchesCredentialSelection ? record : null;
    } catch {}
  }
  return null;
}

function readStoredBootRecord(scope: string): BootRecord | null {
  const storage = getSafeLocalStorage();
  const key = BOOT_RECORD_PREFIX + scope;
  try {
    const json = storage?.getItem(key);
    if (json == null) {
      return null;
    }
    const record = parseBootRecord(json, scope);
    if (record && Date.now() - record.savedAt <= BOOT_RECORD_MAX_AGE) {
      return record;
    }
  } catch {}
  try {
    storage?.removeItem(key);
  } catch {}
  return null;
}

export function readBootRecordProfileId(scope: string, recoveryScope: string): string | undefined {
  try {
    const record = parseBootRecord(
      getSafeLocalStorage()?.getItem(BOOT_RECORD_PREFIX + scope) ?? null,
      scope,
    );
    return record?.recoveryScope === recoveryScope &&
      Date.now() - record.savedAt <= BOOT_RECORD_MAX_AGE
      ? (record.profileId ?? undefined)
      : undefined;
  } catch {
    return undefined;
  }
}

export function retirePendingBootRecord(scope: string | undefined, owner: BootRecordOwner): void {
  if (pending && pending.scope === scope && sameBootRecordOwner(bootRecordOwner(pending), owner)) {
    cancelPendingBootRecord();
  }
}

function removeOwnedBootRecord(scope: string | undefined, owner: BootRecordOwner): void {
  try {
    const storage = getSafeLocalStorage();
    const key = BOOT_RECORD_PREFIX + scope;
    const raw = storage?.getItem(key);
    const record: unknown = raw ? JSON.parse(raw) : null;
    if (
      isBootRecord(record) &&
      record.scope === scope &&
      sameBootRecordOwner(bootRecordOwner(record), owner)
    ) {
      storage?.removeItem(key);
    }
  } catch {}
}

export function clearBootRecords(scope?: string, owner?: BootRecordOwner): void {
  if (owner) {
    retirePendingBootRecord(scope, owner);
    removeOwnedBootRecord(scope, owner);
    notifyBootRecordChange({ scope, retiredOwner: owner });
    return;
  }
  cancelPendingBootRecord();
  notifyBootRecordChange({ scope });
  try {
    const storage = getSafeLocalStorage();
    if (!storage) {
      return;
    }
    if (scope !== undefined) {
      storage.removeItem(BOOT_RECORD_PREFIX + scope);
      return;
    }
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const key = storage.key(index);
      if (key?.startsWith(BOOT_RECORD_PREFIX)) {
        storage.removeItem(key);
      }
    }
  } catch {}
}

export type OfflineStorageClient = {
  recoveryScope?: string;
  recoveryScopeReady?: boolean;
  offlineRecoveryScope?: string;
  offlineRecoveryRetired?: boolean;
};
const knownStorageScopes = new WeakMap<object, string>();
export function readOfflineStorageScope(host: {
  client?: OfflineStorageClient | null;
  connected?: boolean;
}): string | undefined {
  const client = host.client;
  if (!client || client.offlineRecoveryRetired || (host.connected && !client.recoveryScopeReady)) {
    return undefined;
  }
  if (client.recoveryScopeReady && client.recoveryScope) {
    knownStorageScopes.set(client, client.recoveryScope);
  }
  const remembered = knownStorageScopes.get(client);
  return (
    (client.recoveryScopeReady
      ? client.recoveryScope
      : (client.offlineRecoveryScope ??
        (remembered === client.recoveryScope ? remembered : undefined))
    )?.trim() || undefined
  );
}

let timer: ReturnType<typeof setTimeout> | undefined;
let pending: BootRecord | undefined;

function cancelPendingBootRecord(): void {
  pending = undefined;
  clearTimeout(timer);
  timer = undefined;
}

function flushBootRecord(): void {
  const record = pending;
  cancelPendingBootRecord();
  if (!record) {
    return;
  }
  const storage = getSafeLocalStorage();
  const key = BOOT_RECORD_PREFIX + record.scope;
  try {
    const agents = {
      ...record.agents,
      agents: record.agents.agents.map((agent) => {
        const identity = agent.identity ? { ...agent.identity } : undefined;
        if (identity) {
          delete identity.avatar;
          delete identity.avatarUrl;
        }
        return { ...agent, identity };
      }),
    };
    let themeCredential = record.themeCredential;
    if (record.theme && record.authMethod === "device-token" && record.recoveryScope) {
      const previous = readStoredBootRecord(record.scope);
      if (
        previous?.recoveryScope === record.recoveryScope &&
        (previous.authMethod === "token"
          ? previous.themeCredential === record.credential
          : previous.authMethod === "device-token" && previous.credential === record.credential)
      ) {
        themeCredential =
          previous.authMethod === "token" ? previous.credential : previous.themeCredential;
      }
    }
    let json = JSON.stringify({ ...record, agents, themeCredential });
    if (record.theme && new TextEncoder().encode(json).length > BOOT_RECORD_MAX_BYTES) {
      json = JSON.stringify({
        ...record,
        agents,
        theme: undefined,
        themeCredential: undefined,
      });
    }
    if (new TextEncoder().encode(json).length > BOOT_RECORD_MAX_BYTES) {
      removeOwnedBootRecord(record.scope, bootRecordOwner(record));
    } else if (storage) {
      storage.setItem(key, json);
      notifyBootRecordChange({ scope: record.scope, replacement: bootRecordOwner(record) });
    }
  } catch {
    removeOwnedBootRecord(record.scope, bootRecordOwner(record));
  }
}

export function persistBootRecord(record: BootRecord): void {
  clearTimeout(timer);
  pending = record;
  timer = setTimeout(flushBootRecord, 500);
}

if (
  typeof window !== "undefined" &&
  typeof window.addEventListener === "function" &&
  typeof document !== "undefined" &&
  typeof document.addEventListener === "function"
) {
  listen(window, "storage", (event) => {
    if (event.key !== null && !event.key.startsWith(BOOT_RECORD_PREFIX)) {
      return;
    }
    const scope = event.key?.slice(BOOT_RECORD_PREFIX.length);
    const next = parseBootRecord(event.newValue, scope);
    const replacement =
      next && Date.now() - next.savedAt <= BOOT_RECORD_MAX_AGE ? bootRecordOwner(next) : undefined;
    const previous = parseBootRecord(event.oldValue, scope);
    const retiredOwner = previous ? bootRecordOwner(previous) : undefined;
    if (
      (!scope || pending?.scope === scope) &&
      (!retiredOwner || (pending && sameBootRecordOwner(retiredOwner, bootRecordOwner(pending)))) &&
      !sameBootRecordOwner(replacement, pending ? bootRecordOwner(pending) : undefined)
    ) {
      cancelPendingBootRecord();
    }
    notifyBootRecordChange({ scope, external: true, replacement, retiredOwner });
  });
  listen(window, "pagehide", flushBootRecord);
  listen(document, "visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      flushBootRecord();
    }
  });
}
