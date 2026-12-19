import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Plan } from "./plan.js";
import { parseData, redact, runCli, type CallResult } from "./process.js";
import type { ConsoleSettings } from "./settings.js";

const BROKERED_PROVIDERS = new Set(["aws", "azure", "daytona", "gcp", "hetzner", "serve"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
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

function hasUnsafeTokenChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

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

export function validateCoordinatorToken(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new Error("Coordinator token must be a non-empty single-line string.");
  }
  const trimmed = raw.trim();
  if (!trimmed || hasUnsafeTokenChar(trimmed)) {
    throw new Error("Coordinator token must not contain whitespace or control characters.");
  }
  return trimmed;
}

export function normalizeCoordinatorUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim() || hasUnsafeTokenChar(raw.trim())) {
    throw new Error("Invalid coordinator URL.");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error("Invalid coordinator URL.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Coordinator URL must not include credentials, query strings, or fragments.");
  }
  const protocol = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  const loopback = LOOPBACK_HOSTS.has(host);
  if (protocol !== "https:" && !(protocol === "http:" && loopback)) {
    throw new Error("Coordinator URL must use https:// (or http:// on loopback).");
  }
  const pathname = parsed.pathname.replace(/\/+$/u, "");
  return `${parsed.origin}${pathname}`;
}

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
} {
  const normalized = content.startsWith("\uFEFF") ? content.slice(1) : content;
  let inBroker = false;
  let brokerIndent = -1;
  const out: {
    url?: string;
    token?: string;
    mode?: string;
    brokerProvider?: string;
    defaultProvider?: string;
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
    const value = unquoteYaml(entry[2] ?? "");
    if (!value) {
      continue;
    }
    if (key === "url") {
      out.url = value;
    } else if (key === "token") {
      out.token = value;
    } else if (key === "mode") {
      out.mode = value;
    } else if (key === "provider") {
      out.brokerProvider = value;
    }
  }
  return out;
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
  for (const filePath of cliConfigCandidates(config.workspace, env, platform)) {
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
    if (!parsed.url || !parsed.token) {
      continue;
    }
    let url: string;
    let token: string;
    try {
      url = normalizeCoordinatorUrl(parsed.url);
      token = validateCoordinatorToken(parsed.token);
    } catch {
      continue;
    }
    const mode = parsed.mode === "registered" ? "registered" : "managed";
    return {
      url,
      token,
      source: "cli-config",
      mode,
      brokerProvider: parsed.brokerProvider,
      defaultProvider: parsed.defaultProvider,
    };
  }
  return undefined;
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
  const effectiveProvider = spec.provider || auth.brokerProvider || auth.defaultProvider;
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
  if (spec.action === "list") {
    if (positionals.length > 0 || !onlyAllowedFlags(flags, ["json", "provider", "state", "view"])) {
      return undefined;
    }
    return {
      method: "GET",
      path: withQuery("/v1/leases", {
        provider: stringFlag(flags, "provider"),
        state: stringFlag(flags, "state"),
        view: stringFlag(flags, "view"),
      }),
    };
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
        lease: stringFlag(flags, "lease"),
      }),
    };
  }
  if (spec.action === "logs" || spec.action === "events") {
    const runSegment = safePathSegment(
      stringFlag(flags, "run") ?? stringFlag(flags, "id") ?? positionals[0],
    );
    if (!runSegment || positionals.length > 1 || !onlyAllowedFlags(flags, ["json", "run", "id"])) {
      return undefined;
    }
    return {
      method: "GET",
      path: `/v1/runs/${runSegment}/${spec.action}`,
    };
  }
  if (spec.action === "checkpoint list") {
    if (positionals.length > 0 || !onlyAllowedFlags(flags, ["json", "limit", "provider"])) {
      return undefined;
    }
    return {
      method: "GET",
      path: withQuery("/v1/checkpoints", {
        limit: stringFlag(flags, "limit"),
        provider: stringFlag(flags, "provider"),
      }),
    };
  }
  if (spec.action === "checkpoint inspect") {
    const checkpointSegment = safePathSegment(stringFlag(flags, "id") ?? positionals[0]);
    if (!checkpointSegment || positionals.length > 1 || !onlyAllowedFlags(flags, ["json", "id"])) {
      return undefined;
    }
    return {
      method: "GET",
      path: `/v1/checkpoints/${checkpointSegment}`,
    };
  }
  if (spec.action === "checkpoint delete") {
    const checkpointSegment = safePathSegment(stringFlag(flags, "id") ?? positionals[0]);
    if (!checkpointSegment || positionals.length > 1 || !onlyAllowedFlags(flags, ["json", "id"])) {
      return undefined;
    }
    return {
      method: "DELETE",
      path: `/v1/checkpoints/${checkpointSegment}`,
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
    const cleaned = scrubToken(rawBody, auth.token);
    if (!response.ok) {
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
    if (spec.action === "doctor" && req.path === "/v1/health") {
      const parsed = parseData(cleaned);
      const okPayload =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? { ok: true, coordinator: parsed }
          : { ok: true, coordinator: cleaned };
      return {
        ok: true,
        state: "completed",
        code: 0,
        stdout: JSON.stringify(okPayload),
        stderr: "",
        durationMs: Date.now() - started,
        droppedBytes,
      };
    }
    return {
      ok: true,
      state: "completed",
      code: 0,
      stdout: cleaned,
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
