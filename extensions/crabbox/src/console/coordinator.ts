import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { normalizeCoordinatorUrl, validateCoordinatorToken } from "./coordinator-auth.js";
import type { Plan } from "./plan.js";
import { parseData, redact, runCli, type CallResult } from "./process.js";
import type { ConsoleSettings } from "./settings.js";

const BROKERED_PROVIDERS = new Set(["aws", "azure", "daytona", "gcp", "hetzner", "serve"]);
const SHARED_BOOLEAN_FLAGS = new Set([
  "json",
  "jsonl",
  "all",
  "force",
  "keep",
  "follow",
  "dry-run",
  "yes",
]);
const ACTION_BOOLEAN_FLAGS: Record<string, ReadonlySet<string>> = {
  unshare: new Set(["org"]),
};
const MAX_ERROR_BYTES = 128 * 1024;
const COORDINATOR_CONFIG_MAX_BYTES = 256 * 1024;
const MAX_DURATION_SECONDS = 86400 * 365;
const YAML_REJECTED_SCALAR_PREFIX = /^[|>*&!]/u;
const SAFE_SSH_USER_RE = /^[a-z_][a-z0-9._-]{0,31}$/u;
const CLI_OVERRIDE_ENV_PREFIXES = [
  "CRABBOX_COORDINATOR",
  "CRABBOX_BROKER",
  "CRABBOX_CONFIG",
  "CF_ACCESS_",
];
const CLI_OVERRIDE_ENV_KEYS = new Set(["CRABBOX_PROVIDER"]);

export type CoordinatorAuth = {
  url: string;
  token: string;
  source: "config" | "cli-config";
  mode: "managed" | "registered";
  brokerProvider?: string;
  defaultProvider?: string;
};

export type CoordinatorRequest = {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  body?: Record<string, unknown>;
};

export type PinnedTransport =
  | {
      kind: "coordinator";
      url: string;
      method: CoordinatorRequest["method"];
      path: string;
      body?: Record<string, unknown>;
      source: CoordinatorAuth["source"];
      auth: CoordinatorAuth;
    }
  | {
      kind: "cli";
      binary: string;
      argv: string[];
    };

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed.startsWith('"')) {
    let escaped = false;
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        const quoted = trimmed.slice(0, i + 1);
        const tail = trimmed.slice(i + 1).trim();
        if (tail && !tail.startsWith("#")) {
          return "";
        }
        try {
          const parsed: unknown = JSON.parse(quoted);
          return typeof parsed === "string" ? parsed : "";
        } catch {
          return "";
        }
      }
    }
    return "";
  }
  if (trimmed.startsWith("'")) {
    let out = "";
    for (let i = 1; i < trimmed.length; i++) {
      if (trimmed[i] === "'") {
        if (trimmed[i + 1] === "'") {
          out += "'";
          i++;
          continue;
        }
        const tail = trimmed.slice(i + 1).trim();
        if (tail && !tail.startsWith("#")) {
          return "";
        }
        return out;
      }
      out += trimmed[i];
    }
    return "";
  }
  const stripped = trimmed.replace(/\s+#.*$/u, "").trim();
  if (!stripped || YAML_REJECTED_SCALAR_PREFIX.test(stripped)) {
    return "";
  }
  return stripped;
}

export function parseCrabboxYamlBroker(content: string): {
  url?: string;
  token?: string;
  mode?: string;
  brokerProvider?: string;
  defaultProvider?: string;
  hasAccess?: boolean;
} {
  const normalized = content.startsWith("\uFEFF") ? content.slice(1) : content;
  let inBroker = false;
  let brokerIndent = -1;
  let flatUrl: string | undefined;
  let flatToken: string | undefined;
  let brokerUrl: string | undefined;
  let brokerToken: string | undefined;
  const out: {
    url?: string;
    token?: string;
    mode?: string;
    brokerProvider?: string;
    defaultProvider?: string;
    hasAccess?: boolean;
  } = {};
  for (const rawLine of normalized.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent === 0) {
      inBroker = false;
      brokerIndent = -1;
      const top = /^([A-Za-z0-9_-]+)\s*:(.*)$/u.exec(trimmed);
      if (!top) {
        continue;
      }
      const key = top[1];
      const value = unquoteYaml(top[2] ?? "");
      if (key === "broker" && !value) {
        inBroker = true;
      } else if (key === "provider" && value) {
        out.defaultProvider = value;
      } else if (key === "coordinator" && value) {
        flatUrl = value;
      } else if (key === "coordinatorToken" && value) {
        flatToken = value;
      }
      continue;
    }
    if (!inBroker) {
      continue;
    }
    if (brokerIndent === -1) {
      brokerIndent = indent;
    }
    if (indent !== brokerIndent) {
      continue;
    }
    const entry = /^([A-Za-z0-9_-]+)\s*:(.*)$/u.exec(trimmed);
    if (!entry) {
      continue;
    }
    const key = entry[1];
    if (key === "access") {
      out.hasAccess = true;
      continue;
    }
    const value = unquoteYaml(entry[2] ?? "");
    if (!value) {
      continue;
    }
    if (key === "url") {
      brokerUrl = value;
    } else if (key === "token") {
      brokerToken = value;
    } else if (key === "mode") {
      out.mode = value;
    } else if (key === "provider") {
      out.brokerProvider = value;
    }
  }
  const url = brokerUrl ?? flatUrl;
  const token = brokerToken ?? flatToken;
  if (url !== undefined) {
    out.url = url;
  }
  if (token !== undefined) {
    out.token = token;
  }
  return out;
}

function hasCloudflareAccessEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    env.CF_ACCESS_CLIENT_ID?.trim() ||
    env.CF_ACCESS_CLIENT_SECRET?.trim() ||
    env.CRABBOX_COORDINATOR_ACCESS_CLIENT_ID?.trim() ||
    env.CRABBOX_COORDINATOR_ACCESS_CLIENT_SECRET?.trim(),
  );
}

function hasForwardedCliOverrideEnv(config: ConsoleSettings, env: NodeJS.ProcessEnv): boolean {
  for (const key of config.passEnv) {
    if (!env[key]?.trim()) {
      continue;
    }
    if (
      CLI_OVERRIDE_ENV_KEYS.has(key) ||
      CLI_OVERRIDE_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
    ) {
      return true;
    }
  }
  return false;
}

function cliConfigCandidates(
  workspace: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const home = env.HOME || env.USERPROFILE || homedir();
  const xdg = env.XDG_CONFIG_HOME || path.join(home, ".config");
  const candidates = [
    path.join(workspace, ".crabbox.yaml"),
    path.join(workspace, "crabbox.yaml"),
    path.join(xdg, "crabbox", "config.yaml"),
  ];
  if (platform === "darwin") {
    candidates.push(path.join(home, "Library", "Application Support", "crabbox", "config.yaml"));
  }
  return [...new Set(candidates)];
}

export function resolveCoordinatorAuth(
  config: ConsoleSettings,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): CoordinatorAuth | undefined {
  if (config.coordinator) {
    return {
      url: config.coordinator.url,
      token: config.coordinator.token,
      source: "config",
      mode: config.coordinator.mode,
      brokerProvider: config.provider,
      defaultProvider: config.provider,
    };
  }
  if (hasCloudflareAccessEnv(env) || hasForwardedCliOverrideEnv(config, env)) {
    return undefined;
  }
  const merged: {
    url?: string;
    token?: string;
    mode?: string;
    brokerProvider?: string;
    defaultProvider?: string;
    hasAccess?: boolean;
  } = {};
  for (const filePath of cliConfigCandidates(config.workspace, env, platform).toReversed()) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > COORDINATOR_CONFIG_MAX_BYTES) {
      continue;
    }
    let content: string;
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    const parsed = parseCrabboxYamlBroker(content);
    if (parsed.defaultProvider !== undefined) {
      merged.defaultProvider = parsed.defaultProvider;
    }
    if (parsed.brokerProvider !== undefined) {
      merged.brokerProvider = parsed.brokerProvider;
    }
    if (parsed.mode !== undefined) {
      merged.mode = parsed.mode;
    }
    if (parsed.hasAccess) {
      merged.hasAccess = true;
    }
    if (parsed.url !== undefined) {
      if (parsed.token !== undefined) {
        if (parsed.url !== merged.url) {
          merged.hasAccess = Boolean(parsed.hasAccess);
        }
        merged.url = parsed.url;
        merged.token = parsed.token;
      } else if (parsed.url !== merged.url) {
        merged.hasAccess = Boolean(parsed.hasAccess);
        merged.url = parsed.url;
        merged.token = undefined;
      }
    } else if (parsed.token !== undefined) {
      merged.token = parsed.token;
    }
  }
  if (merged.hasAccess || !merged.url || !merged.token) {
    return undefined;
  }
  let url: string;
  let token: string;
  try {
    url = normalizeCoordinatorUrl(merged.url);
    token = validateCoordinatorToken(merged.token);
  } catch {
    return undefined;
  }
  const mode = merged.mode === "registered" ? "registered" : "managed";
  return {
    url,
    token,
    source: "cli-config",
    mode,
    brokerProvider: merged.brokerProvider,
    defaultProvider: merged.defaultProvider,
  };
}

function parseDurationSeconds(value: string): number | undefined {
  const match = /^([1-9][0-9]*)(s|m|h|d)$/u.exec(value.trim());
  if (!match) {
    return undefined;
  }
  const amount = Number(match[1]);
  const unit = match[2];
  if (!Number.isSafeInteger(amount)) {
    return undefined;
  }
  const multiplier = unit === "s" ? 1 : unit === "m" ? 60 : unit === "h" ? 3600 : 86400;
  const seconds = amount * multiplier;
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > MAX_DURATION_SECONDS) {
    return undefined;
  }
  return seconds;
}

function safePathSegment(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  if (value === "." || value === ".." || value.includes("/") || value.includes("\\")) {
    return undefined;
  }
  return encodeURIComponent(value);
}

type ParsedFlags = {
  positionals: string[];
  flags: Map<string, string | boolean>;
};

function parsePlanArgv(
  argv: readonly string[],
  commandWords: number,
  action: string,
): ParsedFlags | undefined {
  const actionBooleans = ACTION_BOOLEAN_FLAGS[action];
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = commandWords; i < argv.length; i++) {
    const token = argv[i] ?? "";
    if (token === "--") {
      return undefined;
    }
    if (!token.startsWith("-")) {
      positionals.push(token);
      continue;
    }
    if (!token.startsWith("--")) {
      return undefined;
    }
    const eq = token.indexOf("=");
    if (eq !== -1) {
      const name = token.slice(2, eq);
      const val = token.slice(eq + 1);
      if (flags.has(name)) {
        return undefined;
      }
      flags.set(name, val);
      continue;
    }
    const name = token.slice(2);
    if (flags.has(name)) {
      return undefined;
    }
    if (SHARED_BOOLEAN_FLAGS.has(name) || actionBooleans?.has(name)) {
      flags.set(name, true);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("-")) {
      flags.set(name, next);
      i++;
    } else {
      flags.set(name, true);
    }
  }
  return { positionals, flags };
}

function onlyAllowedFlags(
  flags: Map<string, string | boolean>,
  allowed: readonly string[],
): boolean {
  const set = new Set(allowed);
  for (const key of flags.keys()) {
    if (!set.has(key)) {
      return false;
    }
  }
  return true;
}

function stringFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const val = flags.get(key);
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

function withQuery(basePath: string, params: Record<string, string | undefined>): string {
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") {
      query.set(k, v);
    }
  }
  const encoded = query.toString();
  return encoded ? `${basePath}?${encoded}` : basePath;
}

export function planCoordinatorRequest(
  spec: Plan,
  auth: CoordinatorAuth,
  options: { allowHealthDoctor?: boolean; allowDirectRelease?: boolean } = {},
): CoordinatorRequest | undefined {
  if (spec.cleanup) {
    return undefined;
  }
  const effectiveProvider = spec.provider || auth.defaultProvider || auth.brokerProvider;
  if (effectiveProvider && !BROKERED_PROVIDERS.has(effectiveProvider)) {
    return undefined;
  }
  if (auth.mode === "registered" && spec.access !== "read" && spec.action !== "unshare") {
    return undefined;
  }
  const words = spec.action.split(" ").length;
  const parsed = parsePlanArgv(spec.argv, words, spec.action);
  if (!parsed) {
    return undefined;
  }
  const { positionals, flags } = parsed;
  const rawLeaseId = stringFlag(flags, "id") ?? stringFlag(flags, "lease") ?? positionals[0];
  const leaseSegment = safePathSegment(rawLeaseId);

  if (spec.action === "whoami") {
    if (positionals.length > 0 || !onlyAllowedFlags(flags, ["json"])) {
      return undefined;
    }
    return { method: "GET", path: "/v1/whoami" };
  }
  if (spec.action === "capacity") {
    if (positionals.length > 0 || !onlyAllowedFlags(flags, ["json"])) {
      return undefined;
    }
    return { method: "GET", path: "/v1/capacity" };
  }
  if (spec.action === "status" || spec.action === "inspect") {
    if (
      !leaseSegment ||
      positionals.length > 1 ||
      !onlyAllowedFlags(flags, ["json", "id", "provider"])
    ) {
      return undefined;
    }
    return { method: "GET", path: `/v1/leases/${leaseSegment}` };
  }
  if (spec.action === "usage") {
    if (
      positionals.length > 0 ||
      !onlyAllowedFlags(flags, ["json", "scope", "owner", "org", "month"])
    ) {
      return undefined;
    }
    if (flags.get("org") === true) {
      return undefined;
    }
    return {
      method: "GET",
      path: withQuery("/v1/usage", {
        scope: stringFlag(flags, "scope"),
        owner: stringFlag(flags, "owner"),
        org: stringFlag(flags, "org"),
        month: stringFlag(flags, "month"),
      }),
    };
  }
  if (spec.action === "heartbeat") {
    if (
      !leaseSegment ||
      positionals.length > 1 ||
      !onlyAllowedFlags(flags, ["json", "id", "provider", "idle-timeout"])
    ) {
      return undefined;
    }
    const durationRaw = stringFlag(flags, "idle-timeout");
    const idleTimeoutSeconds = durationRaw ? parseDurationSeconds(durationRaw) : undefined;
    if (durationRaw && idleTimeoutSeconds === undefined) {
      return undefined;
    }
    const body: Record<string, unknown> = {};
    if (idleTimeoutSeconds !== undefined) {
      body.idleTimeoutSeconds = idleTimeoutSeconds;
    }
    if (effectiveProvider) {
      body.expectedProvider = effectiveProvider;
    }
    return {
      method: "POST",
      path: `/v1/leases/${leaseSegment}/heartbeat`,
      body,
    };
  }
  if (options.allowDirectRelease && (spec.action === "release" || spec.action === "stop")) {
    if (
      !leaseSegment ||
      positionals.length > 1 ||
      !onlyAllowedFlags(flags, ["json", "id", "provider"])
    ) {
      return undefined;
    }
    const body: Record<string, unknown> = { delete: true };
    if (effectiveProvider) {
      body.expectedProvider = effectiveProvider;
    }
    return {
      method: "POST",
      path: `/v1/leases/${leaseSegment}/release`,
      body,
    };
  }
  if (spec.action === "share") {
    if (!leaseSegment || positionals.length > 1 || !onlyAllowedFlags(flags, ["json", "id"])) {
      return undefined;
    }
    return {
      method: "GET",
      path: `/v1/leases/${leaseSegment}/share`,
    };
  }
  if (spec.action === "unshare") {
    if (
      !leaseSegment ||
      positionals.length > 1 ||
      !onlyAllowedFlags(flags, ["json", "id", "user", "org"])
    ) {
      return undefined;
    }
    const user = stringFlag(flags, "user");
    const org = flags.get("org") === true;
    if (!user && !org) {
      return undefined;
    }
    return {
      method: "DELETE",
      path: `/v1/leases/${leaseSegment}/share`,
      body: {
        ...(user ? { user } : {}),
        ...(org ? { org: true } : {}),
      },
    };
  }
  if (spec.action === "history") {
    if (
      positionals.length > 0 ||
      !onlyAllowedFlags(flags, ["json", "limit", "provider", "lease"])
    ) {
      return undefined;
    }
    return {
      method: "GET",
      path: withQuery("/v1/runs", {
        limit: stringFlag(flags, "limit"),
        provider: stringFlag(flags, "provider"),
        leaseID: stringFlag(flags, "lease"),
      }),
    };
  }
  if (spec.action === "logs" || spec.action === "events") {
    const rawRunId = stringFlag(flags, "run") ?? stringFlag(flags, "id") ?? positionals[0];
    const runSegment = safePathSegment(rawRunId);
    if (!runSegment || positionals.length > 1 || !onlyAllowedFlags(flags, ["json", "run", "id"])) {
      return undefined;
    }
    if (spec.action === "events" && rawRunId?.startsWith("cbx_")) {
      return {
        method: "GET",
        path: `/v1/leases/${runSegment}/events`,
      };
    }
    return {
      method: "GET",
      path: `/v1/runs/${runSegment}/${spec.action}`,
    };
  }
  if (
    options.allowHealthDoctor &&
    spec.action === "doctor" &&
    positionals.length === 0 &&
    onlyAllowedFlags(flags, ["json", "provider"])
  ) {
    return { method: "GET", path: "/v1/health" };
  }
  return undefined;
}

function scrubToken(text: string, token: string): string {
  const scrubbed = token ? text.replaceAll(token, "[redacted]") : text;
  return redact(scrubbed);
}

function redactLeaseCredentials(
  value: unknown,
  token: string,
  inheritedProvider?: string,
  parentKey?: string,
): unknown {
  if (typeof value === "string") {
    return scrubToken(value, token);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactLeaseCredentials(item, token, inheritedProvider));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const source = value as Record<string, unknown>;
  const provider =
    typeof source.provider === "string" ? source.provider.trim().toLowerCase() : inheritedProvider;
  const secretBacked =
    provider === "daytona" ||
    source.authSecret === true ||
    source.sshAuthSecret === true ||
    source.ssh_auth_secret === true;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(source)) {
    if (
      (key === "sshUser" || key === "ssh_user") &&
      typeof entry === "string" &&
      entry.length > 0
    ) {
      out[key] =
        secretBacked || !SAFE_SSH_USER_RE.test(entry) ? "<token>" : scrubToken(entry, token);
      continue;
    }
    if (
      key === "user" &&
      parentKey === "ssh" &&
      typeof entry === "string" &&
      entry.length > 0 &&
      (secretBacked || !SAFE_SSH_USER_RE.test(entry))
    ) {
      out[key] = "<token>";
      continue;
    }
    out[key] = redactLeaseCredentials(entry, token, provider, key);
  }
  return out;
}

function sanitizeCoordinatorPayload(raw: string, token: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    return JSON.stringify(redactLeaseCredentials(parsed, token));
  } catch {
    return scrubToken(raw, token).replace(
      /"(sshUser|ssh_user)"\s*:\s*"(?:\\.|[^"\\])*"/gu,
      '"$1":"<token>"',
    );
  }
}

async function readBoundedBody(
  response: Response,
  limitBytes: number,
): Promise<{ text: string; droppedBytes: number }> {
  if (!response.body) {
    return { text: "", droppedBytes: 0 };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let text = "";
  let kept = 0;
  let droppedBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      if (kept + value.byteLength <= limitBytes) {
        text += decoder.decode(value, { stream: true });
        kept += value.byteLength;
        continue;
      }
      const room = Math.max(0, limitBytes - kept);
      if (room > 0) {
        text += decoder.decode(value.subarray(0, room), { stream: true });
        kept += room;
      }
      droppedBytes += value.byteLength - room;
      await reader.cancel();
      break;
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  return { text, droppedBytes };
}

export async function runCoordinator(
  config: ConsoleSettings,
  spec: Plan,
  auth: CoordinatorAuth,
  req: CoordinatorRequest,
  signal: AbortSignal,
  onProgress?: (line: string) => void,
  fetchImpl: typeof fetch = fetch,
): Promise<CallResult> {
  const started = Date.now();
  const timeoutMs =
    Math.min(config.timeoutSeconds, spec.timeoutSeconds ?? config.timeoutSeconds) * 1000;
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([signal, timeout]);
  const fullUrl = `${auth.url}${req.path}`;
  onProgress?.(`${req.method} ${req.path}`);
  try {
    const response = await fetchImpl(fullUrl, {
      method: req.method,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${auth.token}`,
        ...(req.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}),
      redirect: "manual",
      signal: combined,
    });
    if (response.status >= 300 && response.status < 400) {
      return {
        ok: false,
        state: "failed",
        code: null,
        stdout: "",
        stderr: `Coordinator request refused redirect (HTTP ${response.status}).`,
        durationMs: Date.now() - started,
        droppedBytes: 0,
      };
    }
    const maxBytes = response.ok ? config.maxOutputKiB * 1024 : MAX_ERROR_BYTES;
    const { text: rawBody, droppedBytes } = await readBoundedBody(response, maxBytes);
    if (!response.ok) {
      const cleaned = scrubToken(rawBody, auth.token);
      return {
        ok: false,
        state: "failed",
        code: null,
        stdout: "",
        stderr: cleaned || `Coordinator HTTP ${response.status}.`,
        durationMs: Date.now() - started,
        droppedBytes,
      };
    }
    const sanitized = sanitizeCoordinatorPayload(rawBody, auth.token);
    if (spec.action === "doctor" && req.path === "/v1/health") {
      const parsed = parseData(sanitized);
      const okPayload =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? { ok: true, coordinator: parsed }
          : { ok: true, coordinator: sanitized };
      return {
        ok: true,
        state: "succeeded",
        code: 0,
        stdout: JSON.stringify(okPayload),
        stderr: "",
        durationMs: Date.now() - started,
        droppedBytes,
      };
    }
    return {
      ok: true,
      state: "succeeded",
      code: 0,
      stdout: sanitized,
      stderr: "",
      durationMs: Date.now() - started,
      droppedBytes,
    };
  } catch (error) {
    const timedOut = timeout.aborted && !signal.aborted;
    const cancelled = signal.aborted;
    const detail = timedOut
      ? "Crabbox coordinator request timed out."
      : cancelled
        ? "Crabbox coordinator request cancelled."
        : error instanceof Error && !error.message.includes("Bearer")
          ? scrubToken(error.message, auth.token)
          : "Crabbox coordinator request failed.";
    return {
      ok: false,
      state: timedOut ? "timed_out" : cancelled ? "cancelled" : "failed",
      code: null,
      stdout: "",
      stderr: detail,
      durationMs: Date.now() - started,
      droppedBytes: 0,
    };
  }
}

export function resolveCoordinatorPlan(
  config: ConsoleSettings,
  spec: Plan,
  resolveAuth: (cfg: ConsoleSettings) => CoordinatorAuth | undefined = resolveCoordinatorAuth,
): { auth: CoordinatorAuth; req: CoordinatorRequest } | undefined {
  if (config.transport === "cli") {
    return undefined;
  }
  const auth = resolveAuth(config);
  if (!auth) {
    return undefined;
  }
  const req = planCoordinatorRequest(spec, auth, {
    allowHealthDoctor: config.transport === "coordinator",
    allowDirectRelease: config.transport === "coordinator",
  });
  if (!req) {
    return undefined;
  }
  return { auth, req };
}

export function previewCoordinator(
  config: ConsoleSettings,
  spec: Plan,
  resolveAuth: (cfg: ConsoleSettings) => CoordinatorAuth | undefined = resolveCoordinatorAuth,
):
  | {
      transport: "coordinator";
      method: CoordinatorRequest["method"];
      url: string;
      body?: Record<string, unknown>;
      source: CoordinatorAuth["source"];
      auth: CoordinatorAuth;
      path: string;
    }
  | undefined {
  const resolved = resolveCoordinatorPlan(config, spec, resolveAuth);
  if (!resolved) {
    return undefined;
  }
  return {
    transport: "coordinator",
    method: resolved.req.method,
    url: `${resolved.auth.url}${resolved.req.path}`,
    ...(resolved.req.body !== undefined ? { body: resolved.req.body } : {}),
    source: resolved.auth.source,
    auth: resolved.auth,
    path: resolved.req.path,
  };
}

export function createConsoleRunner(
  deps: {
    cli?: typeof runCli;
    fetchImpl?: typeof fetch;
    resolveAuth?: (config: ConsoleSettings) => CoordinatorAuth | undefined;
  } = {},
): (
  config: ConsoleSettings,
  spec: Plan,
  signal: AbortSignal,
  onProgress?: (line: string) => void,
  pinned?: PinnedTransport,
) => Promise<CallResult> {
  const cli = deps.cli ?? runCli;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const getAuth = deps.resolveAuth ?? ((cfg: ConsoleSettings) => resolveCoordinatorAuth(cfg));
  return async (config, spec, signal, onProgress, pinned) => {
    if (pinned) {
      if (pinned.kind === "coordinator") {
        const current = resolveCoordinatorPlan(config, spec, getAuth);
        if (
          !current ||
          `${current.auth.url}${current.req.path}` !== pinned.url ||
          current.req.method !== pinned.method ||
          JSON.stringify(current.req.body ?? null) !== JSON.stringify(pinned.body ?? null)
        ) {
          return {
            ok: false,
            state: "failed",
            code: null,
            stdout: "",
            stderr:
              "Approved coordinator request no longer matches the active coordinator configuration.",
            durationMs: 0,
            droppedBytes: 0,
          };
        }
        return runCoordinator(
          config,
          spec,
          current.auth,
          current.req,
          signal,
          onProgress,
          fetchImpl,
        );
      }
      if (config.transport === "coordinator") {
        return {
          ok: false,
          state: "failed",
          code: null,
          stdout: "",
          stderr: `Crabbox action "${spec.action}" with the given flags cannot run over coordinator HTTPS.`,
          durationMs: 0,
          droppedBytes: 0,
        };
      }
      const currentCoord = resolveCoordinatorPlan(config, spec, getAuth);
      if (currentCoord) {
        return {
          ok: false,
          state: "failed",
          code: null,
          stdout: "",
          stderr: "Approved CLI command no longer matches the active transport configuration.",
          durationMs: 0,
          droppedBytes: 0,
        };
      }
      return cli(config, spec, signal, onProgress);
    }

    if (config.transport !== "cli") {
      const auth = getAuth(config);
      const req = auth
        ? planCoordinatorRequest(spec, auth, {
            allowHealthDoctor: config.transport === "coordinator",
            allowDirectRelease: config.transport === "coordinator",
          })
        : undefined;
      if (auth && req) {
        return runCoordinator(config, spec, auth, req, signal, onProgress, fetchImpl);
      }
      if (config.transport === "coordinator") {
        return {
          ok: false,
          state: "failed",
          code: null,
          stdout: "",
          stderr: auth
            ? `Crabbox action "${spec.action}" with the given flags cannot run over coordinator HTTPS.`
            : "Crabbox coordinator transport is enabled, but no valid coordinator URL and token were found in config or the CLI config file.",
          durationMs: 0,
          droppedBytes: 0,
        };
      }
    }
    return cli(config, spec, signal, onProgress);
  };
}
