import path from "node:path";
import { formatCliCommand } from "openclaw/plugin-sdk/cli-runtime";
import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/routing";
import {
  info,
  getChildLogger,
  defaultRuntime,
  type RuntimeEnv,
} from "openclaw/plugin-sdk/runtime-env";
import { resolveUserPath, safeParseJson } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  classifyWebCreds,
  clearWebAuthFiles,
  type WhatsAppLoginCleanupMode,
  type WhatsAppWebAuthClearResult,
} from "./auth-credentials.js";
import { resolveOAuthDir } from "./auth-store.runtime.js";
import {
  hasWebCredsSync,
  readWebCredsJsonRaw,
  readWebCredsJsonRawSync as readCredsJsonRaw,
  resolveWebCredsBackupPath,
  resolveWebCredsPath,
  statWebCredsFileSync,
} from "./creds-files.js";
import {
  runInCredsSaveQueue,
  waitForCredsSaveQueueWithTimeout,
  type CredsQueueWaitResult,
} from "./creds-persistence.js";
import { resolveComparableIdentity, type WhatsAppSelfIdentity } from "./identity.js";
import type { WebChannel } from "./targets-runtime.js";
export { classifyWebCreds, restoreCredsFromBackupIfNeeded } from "./auth-credentials.js";
export { hasWebCredsSync, readCredsJsonRaw, resolveWebCredsBackupPath, resolveWebCredsPath };

export const WHATSAPP_AUTH_UNSTABLE_CODE = "whatsapp-auth-unstable";

const authStoreLogger = getChildLogger({ module: "web-auth-store" });
const emptyWebSelfId = () => ({ e164: null, jid: null, lid: null }) as const;
export type WhatsAppWebAuthState = "linked" | "not-linked" | "unstable";
export type WhatsAppLoginAuthPreparationResult = WhatsAppWebAuthClearResult | "unstable";

export class WhatsAppAuthUnstableError extends Error {
  readonly code = WHATSAPP_AUTH_UNSTABLE_CODE;

  constructor(message = "WhatsApp auth state is still stabilizing; retry shortly.") {
    super(message);
    this.name = "WhatsAppAuthUnstableError";
  }
}

export function resolveDefaultWebAuthDir(): string {
  return path.join(resolveOAuthDir(), "whatsapp", DEFAULT_ACCOUNT_ID);
}

export const WA_WEB_AUTH_DIR = resolveDefaultWebAuthDir();

async function waitForWebAuthBarrier(
  authDir: string,
  context: string,
): Promise<CredsQueueWaitResult> {
  const result = await waitForCredsSaveQueueWithTimeout(authDir);
  if (result === "timed_out") {
    authStoreLogger.warn(
      { authDir, context },
      "timed out waiting for queued WhatsApp creds save before auth read",
    );
  }
  return result;
}

export async function webAuthExists(authDir: string = resolveDefaultWebAuthDir()) {
  const resolvedAuthDir = resolveUserPath(authDir);
  const credsPath = resolveWebCredsPath(resolvedAuthDir);
  const raw = await readWebCredsJsonRaw(credsPath);
  return raw !== null && classifyWebCreds(safeParseJson(raw)) === "linked";
}

async function readWebAuthStateCore(
  authDir: string,
  context: string,
): Promise<{ authDir: string; state: WhatsAppWebAuthState }> {
  const resolvedAuthDir = resolveUserPath(authDir);
  const barrierResult = await waitForWebAuthBarrier(resolvedAuthDir, context);
  const linked = await webAuthExists(resolvedAuthDir);
  return {
    authDir: resolvedAuthDir,
    state: barrierResult === "timed_out" ? "unstable" : linked ? "linked" : "not-linked",
  };
}

export function formatWhatsAppWebAuthStatusState(state: WhatsAppWebAuthState): string {
  switch (state) {
    case "linked":
      return "linked";
    case "not-linked":
      return "not linked";
    case "unstable":
      return "auth stabilizing";
  }
  const exhaustive: never = state;
  return exhaustive;
}

export async function readWebAuthState(
  authDir: string = resolveDefaultWebAuthDir(),
): Promise<WhatsAppWebAuthState> {
  return (await readWebAuthStateCore(authDir, "readWebAuthState")).state;
}

export async function readWebAuthSnapshot(authDir: string = resolveDefaultWebAuthDir()) {
  const auth = await readWebAuthStateCore(authDir, "readWebAuthSnapshot");
  return {
    state: auth.state,
    authAgeMs: auth.state === "linked" ? getWebAuthAgeMs(auth.authDir) : null,
    selfId: auth.state === "linked" ? readWebSelfId(auth.authDir) : emptyWebSelfId(),
  } as const;
}

export async function readWebAuthExistsBestEffort(authDir: string = resolveDefaultWebAuthDir()) {
  const state = await readWebAuthState(authDir);
  return {
    exists: state === "linked",
    timedOut: state === "unstable",
  } as const;
}

export async function readWebAuthExistsForDecision(
  authDir: string = resolveDefaultWebAuthDir(),
): Promise<{ outcome: "stable"; exists: boolean } | { outcome: "unstable" }> {
  const state = await readWebAuthState(authDir);
  if (state === "unstable") {
    return { outcome: "unstable" };
  }
  return {
    outcome: "stable",
    exists: state === "linked",
  };
}

export async function readWebAuthSnapshotBestEffort(authDir: string = resolveDefaultWebAuthDir()) {
  const snapshot = await readWebAuthSnapshot(authDir);
  return {
    linked: snapshot.state === "linked",
    timedOut: snapshot.state === "unstable",
    authAgeMs: snapshot.authAgeMs,
    selfId: snapshot.selfId,
  } as const;
}

export async function prepareWebAuthForLogin(params: {
  authDir: string;
  isLegacyAuthDir: boolean;
  mode: WhatsAppLoginCleanupMode;
  runtime?: RuntimeEnv;
  beforeCredentialPersistence?: () => Promise<void>;
}): Promise<WhatsAppLoginAuthPreparationResult> {
  const resolvedAuthDir = resolveUserPath(params.authDir);
  const barrierResult = await waitForWebAuthBarrier(resolvedAuthDir, "prepareWebAuthForLogin");
  if (barrierResult === "timed_out") {
    return "unstable";
  }
  return await runInCredsSaveQueue(resolvedAuthDir, () =>
    clearWebAuthFiles({
      authDir: resolvedAuthDir,
      mode: params.mode,
      isLegacyAuthDir: params.isLegacyAuthDir,
      runtime: params.runtime ?? defaultRuntime,
      beforeCredentialPersistence: params.beforeCredentialPersistence,
    }),
  );
}

export async function logoutWeb(params: {
  authDir?: string;
  isLegacyAuthDir?: boolean;
  runtime?: RuntimeEnv;
  beforeCredentialPersistence?: () => Promise<void>;
}) {
  const runtime = params.runtime ?? defaultRuntime;
  const resolvedAuthDir = resolveUserPath(params.authDir ?? resolveDefaultWebAuthDir());
  const barrierResult = await waitForWebAuthBarrier(resolvedAuthDir, "logoutWeb");
  if (barrierResult === "timed_out") {
    runtime.log(
      info("WhatsApp auth state is still stabilizing; clearing cached credentials anyway."),
    );
  }
  const result = await clearWebAuthFiles({
    authDir: resolvedAuthDir,
    mode: "logout",
    isLegacyAuthDir: Boolean(params.isLegacyAuthDir),
    runtime,
    beforeCredentialPersistence: params.beforeCredentialPersistence,
  });
  return result === "cleared";
}

function parseWebSelfIdentity(raw: string, authDir: string): WhatsAppSelfIdentity {
  const parsed = JSON.parse(raw) as { me?: { id?: string; lid?: string } } | undefined;
  return resolveComparableIdentity(
    { jid: parsed?.me?.id ?? null, lid: parsed?.me?.lid ?? null },
    authDir,
  );
}

export function readWebSelfId(authDir: string = resolveDefaultWebAuthDir()) {
  try {
    const credsPath = resolveWebCredsPath(resolveUserPath(authDir));
    const raw = readCredsJsonRaw(credsPath);
    if (!raw) {
      return emptyWebSelfId();
    }
    const identity = parseWebSelfIdentity(raw, authDir);
    return {
      e164: identity.e164 ?? null,
      jid: identity.jid ?? null,
      lid: identity.lid ?? null,
    } as const;
  } catch {
    return emptyWebSelfId();
  }
}

export async function readWebSelfIdentity(
  authDir: string = resolveDefaultWebAuthDir(),
  fallback?: { id?: string | null; lid?: string | null } | null,
): Promise<WhatsAppSelfIdentity> {
  const resolvedAuthDir = resolveUserPath(authDir);
  const raw = await readWebCredsJsonRaw(resolveWebCredsPath(resolvedAuthDir));
  if (raw) {
    try {
      return parseWebSelfIdentity(raw, resolvedAuthDir);
    } catch {
      // Fall through to the live message identity below when cached creds are corrupt.
    }
  }
  return resolveComparableIdentity(
    {
      jid: fallback?.id ?? null,
      lid: fallback?.lid ?? null,
    },
    resolvedAuthDir,
  );
}

export async function readWebSelfIdentityForDecision(
  authDir: string = resolveDefaultWebAuthDir(),
  fallback?: { id?: string | null; lid?: string | null } | null,
): Promise<{ outcome: "stable"; identity: WhatsAppSelfIdentity } | { outcome: "unstable" }> {
  const resolvedAuthDir = resolveUserPath(authDir);
  const result = await waitForWebAuthBarrier(resolvedAuthDir, "readWebSelfIdentityForDecision");
  if (result === "timed_out") {
    return { outcome: "unstable" };
  }
  return {
    outcome: "stable",
    identity: await readWebSelfIdentity(resolvedAuthDir, fallback),
  };
}

export function getWebAuthAgeMs(authDir: string = resolveDefaultWebAuthDir()): number | null {
  const stats = statWebCredsFileSync(resolveWebCredsPath(resolveUserPath(authDir)));
  return stats ? Math.max(0, Date.now() - stats.mtimeMs) : null;
}

export function logWebSelfId(
  authDir: string = resolveDefaultWebAuthDir(),
  runtime: RuntimeEnv = defaultRuntime,
  includeChannelPrefix = false,
) {
  const { e164, jid, lid } = readWebSelfId(authDir);
  const parts = [jid ? `jid ${jid}` : null, lid ? `lid ${lid}` : null].filter(
    (value): value is string => Boolean(value),
  );
  const details =
    e164 || parts.length > 0
      ? `${e164 ?? "unknown"}${parts.length > 0 ? ` (${parts.join(", ")})` : ""}`
      : "unknown";
  const prefix = includeChannelPrefix ? "Web Channel: " : "";
  runtime.log(info(`${prefix}${details}`));
}

export async function pickWebChannel(
  pref: WebChannel | "auto",
  authDir: string = resolveDefaultWebAuthDir(),
): Promise<WebChannel> {
  const choice: WebChannel = pref === "auto" ? "web" : pref;
  const auth = await readWebAuthExistsForDecision(authDir);
  if (auth.outcome === "unstable") {
    throw new WhatsAppAuthUnstableError();
  }
  if (!auth.exists) {
    throw new Error(
      `No WhatsApp Web session found. Run \`${formatCliCommand("openclaw channels login --channel whatsapp --verbose")}\` to link.`,
    );
  }
  return choice;
}
