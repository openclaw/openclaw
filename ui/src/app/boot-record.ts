import { gatewayOriginScope } from "@openclaw/gateway-client/browser";
import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import {
  CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
  type ControlUiBootstrapConfig,
} from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { fnv1aUtf16 } from "../../../src/shared/fnv1a.js";
import { notifyListeners, registerListener } from "../../../src/shared/listeners.js";
import type { AgentsListResult } from "../api/types.ts";
import { listen } from "../lib/reactive/listener.ts";
import type { SessionGroupSettings } from "../lib/sessions/custom-groups.ts";
import { getSafeLocalStorage } from "../local-storage.ts";

const BOOT_RECORD_PREFIX = "openclaw.control.bootRecord.v1:";
const BOOT_RECORD_MAX_BYTES = 64 * 1024;
const BOOT_RECORD_MAX_AGE = 30 * 24 * 60 * 60 * 1000;
type BootRecordChange = {
  scope?: string;
  external?: true;
  replacement?: BootRecordOwner;
  retiredOwner?: BootRecordOwner;
};
let tabUsesToken: boolean | undefined;

export function selectBootRecordSignIn(authMethod: string | undefined): void {
  tabUsesToken = authMethod === undefined ? undefined : authMethod === "token";
}

const bootRecordKey = (scope: string | undefined, token?: boolean) =>
  BOOT_RECORD_PREFIX + scope + (token ? "#token" : "");

const bootRecordKeys = (scope: string | undefined) => [
  bootRecordKey(scope),
  bootRecordKey(scope, true),
];

const retirementListeners = new Set<(change: BootRecordChange) => void>();
export function subscribeBootRecordChanges(
  listener: (change: BootRecordChange) => void,
): () => void {
  return registerListener(retirementListeners, listener);
}

export type BootRecord = {
  version: 2;
  confirmOnBoot?: boolean;
  recoveryScope?: string;
  authMethod: string;
  credential: string;
  savedAt: number;
  scope: string;
  profileId: string | null;
  /** Session cap from the hello that saved this record; restricted caps confirm Home before mounting it. */
  sessionCap?: string;
  agents: AgentsListResult;
  groups: SessionGroupSettings[];
  sectionOrder: string[];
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

export function requiresBootConfirmation(method: unknown, gatewayUrl?: string): boolean {
  return (
    method === "trusted-proxy" ||
    method === "password" ||
    method === "tailscale" ||
    (gatewayUrl !== undefined && Boolean(bootDocumentProfile(gatewayUrl)))
  );
}

const viewerEndpoint = (url: string) => gatewayOriginScope(url).replace(/^http/u, "ws");

export function bootDocumentProfile(gatewayUrl: string): string | undefined {
  const raw = globalThis.document?.documentElement?.getAttribute(
    CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
  );
  if (!raw) {
    return undefined;
  }
  try {
    const page: ControlUiBootstrapConfig = JSON.parse(raw);
    const profile = page.preferences?.profileId;
    return typeof profile === "string" &&
      viewerEndpoint(gatewayUrl) === viewerEndpoint(location.origin + page.basePath)
      ? profile.trim() || undefined
      : undefined;
  } catch {
    return undefined;
  }
}

export function resolveBootRecordAuth(
  auth: { method?: string; deviceToken?: string; recoveryScope?: string } | undefined,
  token?: string,
): Pick<BootRecord, "authMethod" | "credential"> | null {
  const method = auth?.method === "bootstrap-token" ? "device-token" : auth?.method;
  if (auth?.recoveryScope?.trim() && method && requiresBootConfirmation(method)) {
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
    (value.confirmOnBoot === undefined || typeof value.confirmOnBoot === "boolean") &&
    (["token", "device-token"].includes(String(value.authMethod)) ||
      (requiresBootConfirmation(value.authMethod) &&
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
    (value.sessionCap === undefined || typeof value.sessionCap === "string") &&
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

function fitsBootRecordBudget(raw: string): boolean {
  return (
    raw.length <= BOOT_RECORD_MAX_BYTES &&
    new TextEncoder().encode(raw).length <= BOOT_RECORD_MAX_BYTES
  );
}

function parseBootRecord(raw: string | null, scope: string | undefined): BootRecord | null {
  if (!raw || !fitsBootRecordBudget(raw)) {
    return null;
  }
  try {
    const record: unknown = JSON.parse(raw);
    if (!isBootRecord(record) || record.scope !== scope) {
      return null;
    }
    if ("confirm" in record) {
      const { confirm, ...data } = record;
      return typeof confirm === "boolean" && data.confirmOnBoot === undefined
        ? { ...data, confirmOnBoot: confirm }
        : null;
    }
    return record;
  } catch {
    return null;
  }
}

export function readBootRecord(
  scope: string,
  credentialForMethod: (method: string) => string | null | undefined,
): BootRecord | null {
  const storage = getSafeLocalStorage();
  let key = bootRecordKey(scope, true);
  try {
    let json = storage?.getItem(key);
    if (json == null || !credentialForMethod("token")) {
      key = bootRecordKey(scope);
      json = storage?.getItem(key);
    }
    if (json == null) {
      return null;
    }
    const record = parseBootRecord(json, scope);
    if (record && Date.now() - record.savedAt <= BOOT_RECORD_MAX_AGE) {
      try {
        const credential = credentialForMethod(record.authMethod);
        const matchesCredentialSelection = requiresBootConfirmation(record.authMethod)
          ? credential === ""
          : record.credential === credentialFingerprint(credential);
        return matchesCredentialSelection ? record : null;
      } catch {
        return null;
      }
    }
  } catch {}
  try {
    storage?.removeItem(key);
  } catch {}
  return null;
}

function findBootRecord(scope: string, matches: (record: BootRecord) => boolean) {
  try {
    const storage = getSafeLocalStorage();
    for (const key of bootRecordKeys(scope)) {
      const record = parseBootRecord(storage?.getItem(key) ?? null, scope);
      if (record && Date.now() - record.savedAt <= BOOT_RECORD_MAX_AGE && matches(record)) {
        return record;
      }
    }
  } catch {}
  return undefined;
}

export function readBootRecordProfileId(scope: string, recoveryScope: string): string | undefined {
  return (
    findBootRecord(scope, (entry) => entry.recoveryScope === recoveryScope)?.profileId ?? undefined
  );
}

export function readBootWriterScope(scope: string, writer: string): string | undefined {
  return findBootRecord(
    scope,
    (entry) => entry.profileId === writer && Boolean(entry.recoveryScope),
  )?.recoveryScope;
}

export function retirePendingBootRecord(scope: string | undefined, owner: BootRecordOwner): void {
  if (pending && pending.scope === scope && sameBootRecordOwner(bootRecordOwner(pending), owner)) {
    cancelPendingBootRecord();
  }
}

function removeOwnedBootRecord(scope: string | undefined, owner: BootRecordOwner): void {
  for (const key of bootRecordKeys(scope)) {
    try {
      const storage = getSafeLocalStorage();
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
      bootRecordKeys(scope).forEach((key) => storage.removeItem(key));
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
  const key = bootRecordKey(record.scope, record.authMethod === "token");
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
    const stored = { ...record, agents };
    let json = JSON.stringify(stored);
    if (!fitsBootRecordBudget(json)) {
      const { confirmOnBoot, ...data } = stored;
      if (confirmOnBoot === undefined || !fitsBootRecordBudget(JSON.stringify(data))) {
        removeOwnedBootRecord(record.scope, bootRecordOwner(record));
        return;
      }
      json = JSON.stringify({ ...data, confirm: confirmOnBoot });
      if (!fitsBootRecordBudget(json)) {
        return;
      }
    }
    if (storage) {
      storage.setItem(key, json);
      const ordinaryKey = bootRecordKey(record.scope);
      const earlier =
        key !== ordinaryKey && parseBootRecord(storage.getItem(ordinaryKey), record.scope);
      if (
        earlier &&
        earlier.authMethod === "token" &&
        !sameBootRecordOwner(bootRecordOwner(earlier), bootRecordOwner(record))
      ) {
        storage.removeItem(ordinaryKey);
      }
      notifyBootRecordChange({ scope: record.scope, replacement: bootRecordOwner(record) });
    }
  } catch {}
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
    const token = event.key?.endsWith("#token");
    const scope = event.key?.slice(BOOT_RECORD_PREFIX.length).replace(/#token$/, "");
    const previous = parseBootRecord(event.oldValue, scope);
    const ownRecordSaved =
      tabUsesToken && getSafeLocalStorage()?.getItem(bootRecordKey(scope, true));
    if (
      tabUsesToken !== undefined &&
      token !== tabUsesToken &&
      (event.newValue === null
        ? ownRecordSaved && previous && Date.now() - previous.savedAt > BOOT_RECORD_MAX_AGE
        : !previous || (tabUsesToken && (previous.authMethod !== "token" || ownRecordSaved)))
    ) {
      return;
    }
    const next = parseBootRecord(event.newValue, scope);
    const replacement =
      next && Date.now() - next.savedAt <= BOOT_RECORD_MAX_AGE ? bootRecordOwner(next) : undefined;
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
