import { stripVTControlCharacters } from "node:util";
import { runCrabboxProcess } from "../crabbox-process.js";
import { record, scalar } from "./lease.js";
import { unsafeText, type Plan } from "./plan.js";
import type { ConsoleSettings } from "./settings.js";

const sensitiveKey =
  /(?:password|passphrase|passwd|secret|token|cookie|privatekey|authorization|apikey|credential|signedurl|accesskey|vncpassword|^env$|^environment$|^userdata$)/i;
const MASK = "[redacted]";

export function redact(text: unknown) {
  return stripVTControlCharacters(scalar(text))
    .replace(new RegExp(unsafeText, "gu"), "")
    .replace(
      /-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g,
      MASK,
    )
    .replace(/((?:proxy-)?authorization|(?:set-)?cookie)\s*[:=][^\n]*/gi, "$1: " + MASK)
    .replace(/(?:Bearer|Basic)\s+[\w+=./~-]+/gi, MASK)
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[\w-]{10,}/g, MASK)
    .replace(/(\b[a-z][a-z0-9+.-]{0,25}:\/\/)[^/\s@]+@/gi, "$1" + MASK + "@")
    .replace(
      /([?&#](?:sig|key|token|auth|password|signature|x-amz-[\w-]+)=)[^&\s"]*/gi,
      "$1" + MASK,
    )
    .replace(
      /((?:^|[\s"'{,])(?:--?)?[\w.-]{0,80}(?:password|passwd|secret|passphrase|token|cookie|private[-_]?key|api[-_]?key|credentials?)["']?\s*(?:[:=]\s*|\s+))(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\n\s,}]+)/gi,
      "$1" + MASK,
    );
}
function clean(value: unknown, depth = 0): unknown {
  if (depth > 32) {
    return "[depth limit]";
  }
  if (typeof value === "string") {
    return redact(value);
  }
  if (Array.isArray(value)) {
    return value.map((x) => clean(x, depth + 1));
  }
  if (record(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => [
        redact(key),
        sensitiveKey.test(key.replace(/[^a-z]/gi, "")) ? MASK : clean(v, depth + 1),
      ]),
    );
  }
  return value;
}

function environment(cfg: ConsoleSettings, source = process.env) {
  const env: NodeJS.ProcessEnv = { NO_COLOR: "1", TERM: "dumb" };
  const allow = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "TZ",
    "TMPDIR",
    "SystemRoot",
    "USERPROFILE",
    "XDG_CONFIG_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    ...cfg.passEnv,
  ];
  for (const key of allow) {
    if (source[key] !== undefined) {
      env[key] = source[key];
    }
  }
  return env;
}

export type CallResult = {
  state: "succeeded" | "failed" | "cancelled" | "timed_out";
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  droppedBytes: number;
};
export function binaryFor(cfg: ConsoleSettings, plan: Plan) {
  if (plan.action === "run" && cfg.mode === "guarded") {
    if (!cfg.guardedRun) {
      throw new Error("Guarded launch unavailable.");
    }
    return cfg.guardedRun;
  }
  return cfg.binary;
}

export function parseData(stdout: string): unknown {
  if (!/^\s*[[{]/u.test(stdout)) {
    return undefined;
  }
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}
export function sessionResult(info: Record<string, unknown>, maxKiB: number): CallResult {
  const code = typeof info.exitCode === "number" ? info.exitCode : null;
  const ok = info.status === "completed" && code === 0;
  const output = Buffer.from(
    typeof info.aggregated === "string" ? info.aggregated : scalar(info.message),
  );
  const limit = maxKiB * 1024;
  const droppedBytes = Math.max(0, output.length - limit);
  const data = parseData(output.toString());
  const safe =
    data === undefined
      ? redact(output.subarray(0, limit).toString())
      : JSON.stringify(clean(data)).slice(0, limit);
  return {
    code,
    ok,
    state: ok ? "succeeded" : info.timedOut ? "timed_out" : "failed",
    durationMs: typeof info.durationMs === "number" ? info.durationMs : 0,
    droppedBytes,
    stdout: ok ? safe : "",
    stderr: ok ? "" : safe,
  };
}
export async function runCli(
  cfg: ConsoleSettings,
  plan: Plan,
  signal: AbortSignal,
  progress?: (line: string) => void,
): Promise<CallResult> {
  const start = Date.now();
  const baseEnv = environment(cfg);
  if (plan.provider) {
    baseEnv.CRABBOX_PROVIDER = plan.provider;
  }
  const command = [binaryFor(cfg, plan), ...plan.argv];
  const max = cfg.maxOutputKiB * 1024;
  const buffered = { stdout: "", stderr: "" };
  let last = 0;
  signal.throwIfAborted();
  const result = await runCrabboxProcess(command, {
    cwd: cfg.workspace,
    baseEnv,
    signal,
    killProcessTree: true,
    timeoutMs: Math.min(cfg.timeoutSeconds, plan.timeoutSeconds ?? cfg.timeoutSeconds) * 1000,
    maxOutputBytes: { stdout: max, stderr: Math.min(max, 128 * 1024) },
    terminateOnOutputLimit: false,
    onOutputChunk: (chunk, stream) => {
      if (
        !progress ||
        !["run", "exec", "watch", "job run", "attach", "bench run", "shard"].includes(plan.action)
      ) {
        return;
      }
      const value = buffered[stream] + chunk.toString("utf8");
      const end = value.lastIndexOf("\n");
      buffered[stream] = value.slice(end + 1).slice(0, 4096);
      if (
        end > 0 &&
        Date.now() - last >= 400 &&
        !/^\s*[[{]/u.test(value) &&
        !value.includes("PRIVATE KEY")
      ) {
        last = Date.now();
        progress(redact(value.slice(0, end)).slice(-1500));
      }
    },
  });
  const droppedBytes = (result.stdoutTruncatedBytes ?? 0) + (result.stderrTruncatedBytes ?? 0);
  const data = result.stdoutTruncatedBytes ? undefined : parseData(result.stdout);
  const state = signal.aborted
    ? "cancelled"
    : result.termination === "timeout"
      ? "timed_out"
      : result.termination === "exit" && result.code === 0
        ? "succeeded"
        : "failed";
  return {
    ok: state === "succeeded",
    state,
    code: result.code,
    droppedBytes,
    durationMs: Date.now() - start,
    stdout: data === undefined ? redact(result.stdout) : JSON.stringify(clean(data)),
    stderr: redact(result.stderr),
  };
}
