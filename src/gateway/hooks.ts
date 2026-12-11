import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import type { Result } from "@openclaw/normalization-core/result";
import {
  normalizeBoundedOptionalString,
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { listAgentIds, tryResolveAgentOperationAgentId } from "../agents/agent-scope-config.js";
import { listChannelPlugins } from "../channels/plugins/index.js";
import {
  getAuthoredConfigSecretRef,
  getResolvedConfigEnvSecretRef,
  hasUnresolvedConfigPath,
} from "../config/resolution-facts.js";
import {
  type PersistedSessionStoreOwner,
  resolvePersistedSessionStoreOwnerForKey,
} from "../config/sessions/session-store-owner.js";
import type { HookSessionMode } from "../config/types.hooks.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { setGatewayCredentialEnvKeys } from "../infra/host-env-security.js";
import { DEFAULT_WEBHOOK_MAX_BODY_BYTES, readJsonBodyWithLimit } from "../infra/http-body.js";
import {
  normalizeAgentId,
  normalizeAgentIdStrict,
  parseAgentSessionKey,
} from "../routing/session-key.js";
import type { HookExternalContentSource } from "../security/external-content.js";
import { normalizeMessageChannel } from "../utils/message-channel-core.js";
import {
  hasHookTemplateExpressions,
  type HookMappingResolved,
  normalizeHookMatchPath,
  resolveHookMappings,
} from "./hooks-mapping.js";
import { resolveAllowedAgentIds } from "./hooks-policy.js";
import type { HookMessageChannel } from "./hooks.types.js";

const DEFAULT_HOOKS_PATH = "/hooks";
// Hook bodies are read only after token auth. 1 MiB also matches the Codex
// runtime's turn text cap (codex-rs MAX_USER_INPUT_TEXT_CHARS); a larger body
// templated into an agent message would be truncated before the model sees it.
const DEFAULT_HOOKS_MAX_BODY_BYTES = DEFAULT_WEBHOOK_MAX_BODY_BYTES;
const MAX_HOOK_IDEMPOTENCY_KEY_LENGTH = 256;

export type HooksConfigResolved = {
  basePath: string;
  token: string;
  /** Env name `hooks.token` was substituted from; host exec children must not inherit it. */
  tokenEnvKey?: string;
  maxBodyBytes: number;
  /** Producer-derived per-path body bounds (mapping-owned), keyed by normalized match path. */
  maxBodyBytesByPath: ReadonlyMap<string, number>;
  mappings: HookMappingResolved[];
  agentPolicy: HookAgentPolicyResolved;
  sessionPolicy: HookSessionPolicyResolved;
};

type HookAgentPolicyResolved = {
  defaultAgentId?: string;
  globalSessionStoreOwner: PersistedSessionStoreOwner;
  knownAgentIds: Set<string>;
  allowedAgentIds?: Set<string>;
};

type HookSessionPolicyResolved = {
  defaultSessionKey?: string;
  allowRequestSessionKey: boolean;
  allowedSessionKeyPrefixes?: string[];
};

export type HookSessionKeySource = "request" | "mapping-static" | "mapping-templated";

export class UnresolvedHooksTokenError extends Error {
  constructor() {
    super(
      "hooks.token has an unresolved environment reference; supply the configured secret or disable hooks",
    );
    this.name = "UnresolvedHooksTokenError";
  }
}

/** Keep the active hook token's env source out of host exec children. */
export function publishHooksTokenEnvKey(hooksConfig: HooksConfigResolved | null): void {
  setGatewayCredentialEnvKeys(
    "hooks.token",
    hooksConfig?.tokenEnvKey ? [hooksConfig.tokenEnvKey] : [],
  );
}

export function resolveHooksConfig(cfg: OpenClawConfig): HooksConfigResolved | null {
  if (cfg.hooks?.enabled !== true) {
    return null;
  }
  const token = normalizeOptionalString(cfg.hooks?.token);
  if (!token) {
    throw new Error("hooks.enabled requires hooks.token");
  }
  // Loaded literals may resemble references; only authored resolution facts can reject them.
  if (
    hasUnresolvedConfigPath(cfg, "hooks.token") ||
    getAuthoredConfigSecretRef(cfg, "hooks.token")
  ) {
    throw new UnresolvedHooksTokenError();
  }
  const rawPath = normalizeOptionalString(cfg.hooks?.path) || DEFAULT_HOOKS_PATH;
  const withSlash = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  const trimmed = withSlash.length > 1 ? withSlash.replace(/\/+$/, "") : withSlash;
  if (trimmed === "/") {
    throw new Error("hooks.path may not be '/'");
  }
  const mappings = resolveHookMappings(cfg.hooks);
  const defaultAgentId = tryResolveAgentOperationAgentId(cfg);
  // Global hook runs write a literal shared row, whose durable owner must win
  // over ambient hook defaults after migration sidecar state is gone.
  const globalSessionStoreOwner =
    cfg.session?.scope === "global"
      ? resolvePersistedSessionStoreOwnerForKey(cfg, "global")
      : { kind: "none" as const };
  const knownAgentIds = new Set(listAgentIds(cfg));
  if (defaultAgentId) {
    knownAgentIds.add(defaultAgentId);
  }
  const allowedAgentIds = resolveAllowedAgentIds(cfg.hooks?.allowedAgentIds);
  const defaultSessionKey = normalizeOptionalString(cfg.hooks?.defaultSessionKey);
  const allowedSessionKeyPrefixes = resolveAllowedSessionKeyPrefixes(
    cfg.hooks?.allowedSessionKeyPrefixes,
  );
  if (
    defaultSessionKey &&
    allowedSessionKeyPrefixes &&
    !isSessionKeyAllowedByPrefix(defaultSessionKey, allowedSessionKeyPrefixes)
  ) {
    throw new Error("hooks.defaultSessionKey must match hooks.allowedSessionKeyPrefixes");
  }
  if (
    !defaultSessionKey &&
    allowedSessionKeyPrefixes &&
    !isSessionKeyAllowedByPrefix("hook:example", allowedSessionKeyPrefixes)
  ) {
    throw new Error(
      "hooks.allowedSessionKeyPrefixes must include 'hook:' when hooks.defaultSessionKey is unset",
    );
  }
  if (hasEffectiveTemplatedHookSessionKeyMapping(mappings) && !allowedSessionKeyPrefixes) {
    throw new Error(
      "hooks.allowedSessionKeyPrefixes is required when a hook mapping sessionKey uses templates, even if hooks.allowRequestSessionKey=true",
    );
  }
  const tokenEnvKey = getResolvedConfigEnvSecretRef(cfg, "hooks.token")?.id;
  return {
    basePath: trimmed,
    token,
    ...(tokenEnvKey ? { tokenEnvKey } : {}),
    maxBodyBytes: DEFAULT_HOOKS_MAX_BODY_BYTES,
    maxBodyBytesByPath: resolveHookBodyLimitsByPath(mappings),
    mappings,
    agentPolicy: {
      defaultAgentId,
      globalSessionStoreOwner,
      knownAgentIds,
      allowedAgentIds,
    },
    sessionPolicy: {
      defaultSessionKey,
      allowRequestSessionKey: cfg.hooks?.allowRequestSessionKey === true,
      allowedSessionKeyPrefixes,
    },
  };
}

function resolveHookBodyLimitsByPath(mappings: HookMappingResolved[]): ReadonlyMap<string, number> {
  const byPath = new Map<string, number>();
  for (const mapping of mappings) {
    if (!mapping.matchPath || !mapping.maxBodyBytes) {
      continue;
    }
    const current = byPath.get(mapping.matchPath) ?? DEFAULT_HOOKS_MAX_BODY_BYTES;
    byPath.set(mapping.matchPath, Math.max(current, mapping.maxBodyBytes));
  }
  return byPath;
}

/** Resolve the body byte bound for one hook sub-path (mapping-derived, floored at the default). */
export function resolveHookPathBodyLimit(
  hooksConfig: Pick<HooksConfigResolved, "maxBodyBytes" | "maxBodyBytesByPath">,
  subPath: string,
): number {
  const normalized = normalizeHookMatchPath(subPath);
  if (!normalized) {
    return hooksConfig.maxBodyBytes;
  }
  return hooksConfig.maxBodyBytesByPath.get(normalized) ?? hooksConfig.maxBodyBytes;
}

function resolveAllowedSessionKeyPrefixes(raw: string[] | undefined): string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const prefixes = [
    ...new Set(raw.map(normalizeOptionalLowercaseString).filter((prefix) => prefix !== undefined)),
  ];
  return prefixes.length > 0 ? prefixes : undefined;
}

export function isSessionKeyAllowedByPrefix(sessionKey: string, prefixes: string[]): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(sessionKey);
  if (!normalized) {
    return false;
  }
  return prefixes.some((prefix) => normalized.startsWith(prefix));
}

/** Extract the hook bearer token from Authorization or x-openclaw-token headers. */
export function extractHookToken(req: IncomingMessage): string | undefined {
  const auth = normalizeOptionalString(req.headers.authorization) ?? "";
  if (normalizeLowercaseStringOrEmpty(auth).startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token) {
      return token;
    }
  }
  return normalizeOptionalString(req.headers["x-openclaw-token"]);
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs?: number,
): Promise<Result<unknown, string>> {
  const result = await readJsonBodyWithLimit(req, {
    maxBytes,
    timeoutMs,
    emptyObjectOnEmpty: true,
    destroyOnLimit: false,
  });
  if (result.ok) {
    return result;
  }
  if (result.code === "PAYLOAD_TOO_LARGE") {
    return { ok: false, error: "payload too large" };
  }
  if (result.code === "REQUEST_BODY_TIMEOUT") {
    return { ok: false, error: "request body timeout" };
  }
  return { ok: false, error: result.error };
}

export function normalizeHookHeaders(req: IncomingMessage) {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const normalizedKey = normalizeLowercaseStringOrEmpty(key);
    if (typeof value === "string") {
      headers[normalizedKey] = value;
    } else if (Array.isArray(value) && value.length > 0) {
      headers[normalizedKey] = value.join(", ");
    }
  }
  return headers;
}

function normalizeHookPayloadAgentId(raw: unknown): Result<string | undefined, string> {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  const agentId = normalizeOptionalString(raw);
  return agentId
    ? { ok: true, value: agentId }
    : { ok: false, error: "agentId must be a non-empty string" };
}

type HookWakeMode = "now" | "next-heartbeat";

// Omitted, null, and blank keep the default; spelling variants map; anything else is rejected
// so a typo never turns a deferred wake into an immediate one.
function normalizeHookWakeMode(raw: unknown, field: string): Result<HookWakeMode, string> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: "now" };
  }
  const mode = typeof raw === "string" ? raw.trim().toLowerCase().replaceAll("_", "-") : undefined;
  if (mode === "" || mode === "now") {
    return { ok: true, value: "now" };
  }
  if (mode === "next-heartbeat") {
    return { ok: true, value: "next-heartbeat" };
  }
  return { ok: false, error: `${field} must be now or next-heartbeat` };
}

export function normalizeWakePayload(
  payload: Record<string, unknown>,
): Result<{ text: string; mode: HookWakeMode; agentId?: string; sessionKey?: string }, string> {
  const normalizedText = normalizeOptionalString(payload.text) ?? "";
  if (!normalizedText) {
    return { ok: false, error: "text required" };
  }
  const wakeMode = normalizeHookWakeMode(payload.mode, "mode");
  if (!wakeMode.ok) {
    return wakeMode;
  }
  const mode = wakeMode.value;
  const agentId = normalizeHookPayloadAgentId(payload.agentId);
  if (!agentId.ok) {
    return agentId;
  }
  const sessionKey = normalizeOptionalString(payload.sessionKey);
  if (payload.sessionKey !== undefined && !sessionKey) {
    return { ok: false, error: "sessionKey must be a non-empty string" };
  }
  if (mode === "next-heartbeat" && sessionKey) {
    return { ok: false, error: "sessionKey requires mode=now" };
  }
  return {
    ok: true,
    value: {
      text: normalizedText,
      mode,
      ...(agentId.value ? { agentId: agentId.value } : {}),
      ...(sessionKey ? { sessionKey } : {}),
    },
  };
}

type HookAgentPayload = {
  message: string;
  name: string;
  agentId?: string;
  idempotencyKey?: string;
  wakeMode: HookWakeMode;
  sessionKey?: string;
  sessionMode: HookSessionMode;
  deliver: boolean;
  channel: HookMessageChannel;
  to?: string;
  accountId?: string;
  delivery:
    | { mode: "none" }
    | {
        mode: "announce";
        channel: HookMessageChannel;
        to?: string;
        accountId?: string;
      };
  model?: string;
  thinking?: string;
  timeoutSeconds?: number;
};

/** Normalized agent dispatch payload after hook policy/session resolution. */
export type HookAgentDispatchPayload = Omit<HookAgentPayload, "sessionKey"> & {
  effectiveAgentId: string;
  sessionKey: string;
  sourcePath: string;
  allowUnsafeExternalContent?: boolean;
  externalContentSource?: HookExternalContentSource;
  /** Configured ingress source attribution; never an authenticated principal. */
  mappingId?: string;
  /**
   * "background" admits without the start deadline: the run is never canceled
   * for admitting slowly, and its eventual result feeds the replay cache.
   * Fan-out items use it because their producer retries by redelivery — a
   * fixed admission deadline would cancel every item of a slow cold batch,
   * cache nothing, and turn each redelivery into the same cold burst forever.
   */
  admissionMode?: "bounded" | "background";
  runSourceKey?: string;
  /**
   * Replay identity from the HTTP handler. A failed admission leaves the item
   * retryable, so each producer redelivery runs again; the failure notice for
   * one identity announces once per dedupe window instead of once per retry.
   */
  replayKey?: string;
};

const listHookChannelValues = () => ["last", ...listChannelPlugins().map((plugin) => plugin.id)];

export const getHookChannelError = () => `channel must be ${listHookChannelValues().join("|")}`;

/** Resolve a raw hook channel value, defaulting omitted values to `last`. */
export function resolveHookChannel(raw: unknown): HookMessageChannel | null {
  if (raw === undefined) {
    return "last";
  }
  if (typeof raw !== "string") {
    return null;
  }
  const normalized = normalizeMessageChannel(raw);
  if (!normalized || !listHookChannelValues().includes(normalized)) {
    return null;
  }
  return normalized as HookMessageChannel;
}

export function resolveHookDeliver(raw: unknown): boolean {
  return raw !== false;
}

/** Normalize webhook delivery intent before any isolated cron work is scheduled. */
function normalizeHookAgentDelivery(params: {
  deliver: unknown;
  channel: unknown;
  to: unknown;
  accountId: unknown;
}): Result<
  Pick<HookAgentPayload, "deliver" | "channel" | "to" | "accountId" | "delivery">,
  string
> {
  const deliver = resolveHookDeliver(params.deliver);
  if (!deliver) {
    return {
      ok: true,
      value: {
        deliver,
        channel: "last",
        to: undefined,
        accountId: undefined,
        delivery: { mode: "none" },
      },
    };
  }
  const to = normalizeOptionalString(params.to);
  const accountId = normalizeOptionalString(params.accountId);
  const channel = resolveHookChannel(params.channel);
  if (!channel) {
    return { ok: false, error: getHookChannelError() };
  }
  const hasChannel = params.channel !== undefined;
  const hasTo = params.to !== undefined;
  const hasAccountId = params.accountId !== undefined;
  let delivery: HookAgentPayload["delivery"] = { mode: "none" };
  if (hasChannel || hasTo || hasAccountId) {
    if (hasTo && !to) {
      return {
        ok: false,
        error: "to must be a non-empty string for hook delivery",
      };
    }
    if (hasAccountId && !accountId) {
      return {
        ok: false,
        error: "accountId must be a non-empty string for hook delivery",
      };
    }
    if (hasAccountId && (!hasChannel || !to)) {
      return {
        ok: false,
        error: "accountId requires channel and to for hook delivery",
      };
    }
    if (!hasChannel || !to) {
      return {
        ok: false,
        error: "channel and to must be set together for hook delivery",
      };
    }
    if (channel === "last") {
      return {
        ok: false,
        error: "channel must name a concrete channel for hook delivery",
      };
    }
    delivery = {
      mode: "announce",
      channel,
      to,
      ...(accountId ? { accountId } : {}),
    };
  }
  return {
    ok: true,
    value: {
      deliver,
      channel,
      to,
      accountId,
      delivery,
    },
  };
}

export function resolveHookIdempotencyKey(params: {
  payload: Record<string, unknown>;
  headers?: Record<string, string>;
}): string | undefined {
  return (
    normalizeBoundedOptionalString(
      params.headers?.["idempotency-key"],
      MAX_HOOK_IDEMPOTENCY_KEY_LENGTH,
    ) ||
    normalizeBoundedOptionalString(
      params.headers?.["x-openclaw-idempotency-key"],
      MAX_HOOK_IDEMPOTENCY_KEY_LENGTH,
    ) ||
    normalizeBoundedOptionalString(params.payload.idempotencyKey, MAX_HOOK_IDEMPOTENCY_KEY_LENGTH)
  );
}

export type HookTargetAgentResolution =
  | { ok: true; selectedAgentId?: string; effectiveAgentId: string }
  | { ok: false; code: "unknown-agent"; agentId: string; error: string }
  | { ok: false; code: "agent-required"; error: string }
  | {
      ok: false;
      code: "owner-conflict";
      agentId: string;
      ownerAgentId: string;
      error: string;
    }
  | { ok: false; code: "owner-retired"; ownerAgentId: string; error: string };

/** Resolve request or config-mapped agent selection against durable session ownership. */
export function resolveEffectiveHookTargetAgentId(
  hooksConfig: HooksConfigResolved,
  agentId: string | undefined,
  source: "request" | "mapping",
): HookTargetAgentResolution {
  const raw = normalizeOptionalString(agentId);
  let selectedAgentId: string | undefined;
  if (source === "mapping" && raw) {
    const normalized = normalizeAgentId(raw);
    selectedAgentId = hooksConfig.agentPolicy.knownAgentIds.has(normalized)
      ? normalized
      : hooksConfig.agentPolicy.defaultAgentId;
  } else if (source === "request" && raw) {
    const normalized = normalizeAgentIdStrict(raw);
    const requestedAgentId = normalized.ok ? normalized.value : raw;
    if (!normalized.ok || !hooksConfig.agentPolicy.knownAgentIds.has(requestedAgentId)) {
      return {
        ok: false,
        code: "unknown-agent",
        agentId: requestedAgentId,
        error: `unknown agentId "${requestedAgentId}"`,
      };
    }
    selectedAgentId = requestedAgentId;
  }
  const resolvedAgentId = selectedAgentId ?? hooksConfig.agentPolicy.defaultAgentId;
  const persistedOwner = hooksConfig.agentPolicy.globalSessionStoreOwner;
  if (persistedOwner.kind === "retired") {
    return {
      ok: false,
      code: "owner-retired",
      ownerAgentId: persistedOwner.agentId,
      error: `global session-store owner "${persistedOwner.agentId}" is no longer configured; restore that agent or update agents.defaults.sessionStore.agentId`,
    };
  }
  if (
    persistedOwner.kind === "configured" &&
    selectedAgentId &&
    selectedAgentId !== persistedOwner.agentId
  ) {
    return {
      ok: false,
      code: "owner-conflict",
      agentId: selectedAgentId,
      ownerAgentId: persistedOwner.agentId,
      error: `agentId "${selectedAgentId}" conflicts with global session-store owner "${persistedOwner.agentId}"; use agentId "${persistedOwner.agentId}" or update agents.defaults.sessionStore.agentId`,
    };
  }
  const effectiveAgentId =
    persistedOwner.kind === "configured" ? persistedOwner.agentId : resolvedAgentId;
  if (!effectiveAgentId) {
    return { ok: false, code: "agent-required", error: getHookAgentSelectionError() };
  }
  return {
    ok: true,
    ...(selectedAgentId ? { selectedAgentId } : {}),
    effectiveAgentId,
  };
}

export function isHookAgentAllowed(
  hooksConfig: HooksConfigResolved,
  effectiveAgentId: string,
): boolean {
  const allowed = hooksConfig.agentPolicy.allowedAgentIds;
  if (allowed === undefined) {
    return true;
  }
  return allowed.has(effectiveAgentId);
}

export const getHookAgentPolicyError = () => "agentId is not allowed by hooks.allowedAgentIds";

const getHookAgentSelectionError = () => "agentId is required when multiple agents are configured";
const getHookSessionKeyRequestPolicyError = () =>
  "sessionKey is disabled for externally supplied hook payload values; set hooks.allowRequestSessionKey=true to enable";
export const getHookSessionKeyPrefixError = (prefixes: string[]) =>
  `sessionKey must start with one of: ${prefixes.join(", ")}`;

export function resolveHookSessionKey(params: {
  hooksConfig: HooksConfigResolved;
  source: HookSessionKeySource;
  sessionKey?: string;
  idFactory?: () => string;
}): Result<string, string> {
  const requested = normalizeOptionalString(params.sessionKey);
  if (requested) {
    if (
      (params.source === "request" || params.source === "mapping-templated") &&
      !params.hooksConfig.sessionPolicy.allowRequestSessionKey
    ) {
      return { ok: false, error: getHookSessionKeyRequestPolicyError() };
    }
  } else {
    const defaultSessionKey = params.hooksConfig.sessionPolicy.defaultSessionKey;
    if (defaultSessionKey) {
      return { ok: true, value: defaultSessionKey };
    }
  }

  const sessionKey = requested ?? `hook:${(params.idFactory ?? randomUUID)()}`;
  const allowedPrefixes = params.hooksConfig.sessionPolicy.allowedSessionKeyPrefixes;
  if (allowedPrefixes && !isSessionKeyAllowedByPrefix(sessionKey, allowedPrefixes)) {
    return { ok: false, error: getHookSessionKeyPrefixError(allowedPrefixes) };
  }
  return { ok: true, value: sessionKey };
}

function hasEffectiveTemplatedHookSessionKeyMapping(mappings: HookMappingResolved[]): boolean {
  const effectiveMappings: HookMappingResolved[] = [];
  for (const mapping of mappings) {
    if (
      effectiveMappings.some(
        (earlier) =>
          (!earlier.matchPath || earlier.matchPath === mapping.matchPath) &&
          (!earlier.matchSource || earlier.matchSource === mapping.matchSource),
      )
    ) {
      continue;
    }
    effectiveMappings.push(mapping);
    if (typeof mapping.sessionKey === "string" && hasHookTemplateExpressions(mapping.sessionKey)) {
      return true;
    }
  }
  return false;
}

/** Re-scope agent-prefixed hook session keys to the selected target agent. */
export function normalizeHookDispatchSessionKey(params: {
  sessionKey: string;
  targetAgentId: string | undefined;
}): string {
  const trimmed = normalizeOptionalString(params.sessionKey) ?? "";
  if (!trimmed || !params.targetAgentId) {
    return trimmed;
  }
  const parsed = parseAgentSessionKey(trimmed);
  if (!parsed) {
    return trimmed;
  }
  const targetAgentId = normalizeAgentId(params.targetAgentId);
  return `agent:${targetAgentId}:${parsed.rest}`;
}

export function normalizeAgentPayload(
  payload: Record<string, unknown>,
): Result<HookAgentPayload, string> {
  const message = normalizeOptionalString(payload.message) ?? "";
  if (!message) {
    return { ok: false, error: "message required" };
  }
  const name = normalizeOptionalString(payload.name) ?? "Hook";
  const agentId = normalizeHookPayloadAgentId(payload.agentId);
  if (!agentId.ok) {
    return agentId;
  }
  const idempotencyKey = normalizeBoundedOptionalString(
    payload.idempotencyKey,
    MAX_HOOK_IDEMPOTENCY_KEY_LENGTH,
  );
  const wakeMode = normalizeHookWakeMode(payload.wakeMode, "wakeMode");
  if (!wakeMode.ok) {
    return wakeMode;
  }
  const sessionKey = normalizeOptionalString(payload.sessionKey);
  if (payload.sessionKey !== undefined && !sessionKey) {
    return { ok: false, error: "sessionKey must be a non-empty string" };
  }
  const sessionModeRaw = payload.sessionMode;
  if (
    sessionModeRaw !== undefined &&
    sessionModeRaw !== "isolated" &&
    sessionModeRaw !== "persistent"
  ) {
    return { ok: false, error: "sessionMode must be isolated or persistent" };
  }
  const sessionMode = sessionModeRaw ?? "isolated";
  const delivery = normalizeHookAgentDelivery({
    deliver: payload.deliver,
    channel: payload.channel,
    to: payload.to,
    accountId: payload.accountId,
  });
  if (!delivery.ok) {
    return delivery;
  }
  const modelRaw = payload.model;
  const model = normalizeOptionalString(modelRaw);
  if (modelRaw !== undefined && !model) {
    return { ok: false, error: "model required" };
  }
  const thinking = normalizeOptionalString(payload.thinking);
  const timeoutRaw = payload.timeoutSeconds;
  const timeoutSeconds =
    typeof timeoutRaw === "number" && Number.isFinite(timeoutRaw) && timeoutRaw >= 1
      ? Math.floor(timeoutRaw)
      : undefined;
  return {
    ok: true,
    value: {
      message,
      name,
      agentId: agentId.value,
      idempotencyKey,
      wakeMode: wakeMode.value,
      sessionKey,
      sessionMode,
      ...delivery.value,
      model,
      thinking,
      timeoutSeconds,
    },
  };
}

export function buildHookRunSourceKey(
  ingress: "http" | "plugin",
  replayKey: string | undefined,
): string | undefined {
  return replayKey ? `hook:v1:${ingress}:${sha256Hex(replayKey)}` : undefined;
}
